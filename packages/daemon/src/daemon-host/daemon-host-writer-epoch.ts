/** @daemon-transport-authority The daemon's writer-epoch lifecycle: leases, fences, and binding decoration. */
import path from "node:path";
import { readDaemonRegistry } from "@harness-anything/kernel";
import { localSystemBinding, withDaemonWriterEpochFence } from "./daemon-host-binding.ts";
import {
  openPersistentWriterEpoch,
  readLedgerWriterEpoch,
  throwIfCenterMigrating,
  throwIfCenterRelocated,
  type PersistentWriterEpoch,
  type WriterEpochFenceDescriptor,
  type WriterEpochLease,
} from "@harness-anything/storage";

export interface DaemonWriterEpochs {
  readonly writerEpochLease: (repoId: string, rootDir?: string) => WriterEpochLease;
  readonly writerEpochFence: (repoId: string, rootDir?: string) => WriterEpochFenceDescriptor;
  readonly writerEpochHighWatermark: (repoId: string) => number;
  readonly retireWriterEpoch: (repoId: string) => void;
  readonly resetWriterEpochHandle: (repoId: string) => void;
  readonly closeDaemonWriterEpoch: () => void;
  readonly daemonWriterBinding: (
    repoId: string,
    base: ReturnType<typeof localSystemBinding>,
  ) => ReturnType<typeof localSystemBinding>;
}

export function openDaemonWriterEpochs(input: {
  readonly userRoot: string;
  readonly daemonId: string;
  readonly now: () => string;
  readonly storage?: Readonly<Record<string, import("@harness-anything/storage").DaemonStorageConfig>>;
}): DaemonWriterEpochs {
  const stateRoot = path.join(input.userRoot, "fleet");
  const daemonWriterEpochs = new Map<string, PersistentWriterEpoch | undefined>();
  const daemonWriterLeases = new Map<string, WriterEpochLease | undefined>(),
    epoch = (repoId: string): PersistentWriterEpoch => {
      let authority = daemonWriterEpochs.get(repoId);
      if (!authority) {
        authority = openPersistentWriterEpoch({
          stateRoot,
          holderId: `local-daemon:${input.daemonId}:${process.pid}`,
          now: input.now,
          storage: input.storage?.[repoId],
        });
        daemonWriterEpochs.set(repoId, authority);
      }
      return authority;
    },
    writerEpochLease = (repoId: string, rootDir?: string): WriterEpochLease => {
      if (typeof input.userRoot === "string" && input.userRoot.length > 0) {
        throwIfCenterRelocated(input.userRoot, repoId);
        throwIfCenterMigrating(input.userRoot, repoId);
      }
      epoch(repoId);
      const existing = daemonWriterLeases.get(repoId);
      if (existing) return existing;
      const repo = readDaemonRegistry({ userRoot: input.userRoot }).repos.find((entry) => entry.repoId === repoId);
      // The lease database allocates epochs above the accepting ledger's enforced fence floor. Init
      // takes its lease before the registry row exists, so the caller passes the root it will write.
      // An edge's local ledger is a center-owned mirror; it cannot establish that edge's epoch floor.
      const observedLedgerEpoch =
        repo?.mode === "remote-edge"
          ? 0
          : readLedgerWriterEpoch(repoId, repo?.canonicalRoot ?? rootDir, input.storage?.[repoId]);
      const lease = epoch(repoId).acquire(repoId, observedLedgerEpoch);
      daemonWriterLeases.set(repoId, lease);
      return lease;
    },
    writerEpochFence = (repoId: string, rootDir?: string): WriterEpochFenceDescriptor => {
      const lease = writerEpochLease(repoId, rootDir);
      return {
        schema: "harness-writer-epoch-fence/v1" as const,
        stateRoot,
        repoId,
        epoch: lease.epoch,
        holderId: lease.holderId,
        ...(lease.continuityFloorEpoch === undefined ? {} : { continuityFloorEpoch: lease.continuityFloorEpoch }),
      };
    },
    writerEpochHighWatermark = (repoId: string): number => epoch(repoId).highWatermark(repoId),
    retireWriterEpoch = (repoId: string): void => {
      epoch(repoId).retireCurrent(repoId);
      daemonWriterLeases.delete(repoId);
    },
    resetWriterEpochHandle = (repoId: string): void => {
      const existing = daemonWriterEpochs.get(repoId);
      if (existing) {
        existing.close();
        daemonWriterEpochs.set(repoId, undefined);
      }
      daemonWriterLeases.set(repoId, undefined);
    },
    closeDaemonWriterEpoch = (): void => {
      for (const authority of daemonWriterEpochs.values()) authority?.close();
      daemonWriterEpochs.clear();
      daemonWriterLeases.clear();
    },
    daemonWriterBinding = (
      repoId: string,
      base: ReturnType<typeof localSystemBinding>,
    ): ReturnType<typeof localSystemBinding> => {
      if (base.writerEpochFence) return base;
      const repo = readDaemonRegistry({ userRoot: input.userRoot }).repos.find((entry) => entry.repoId === repoId);
      if (repo?.mode === "remote-edge") {
        throwIfCenterRelocated(input.userRoot, repoId, { repoMode: repo.mode });
        return base;
      }
      return withDaemonWriterEpochFence(base, writerEpochFence(repoId));
    };
  return {
    writerEpochLease,
    writerEpochFence,
    writerEpochHighWatermark,
    retireWriterEpoch,
    resetWriterEpochHandle,
    closeDaemonWriterEpoch,
    daemonWriterBinding,
  };
}
