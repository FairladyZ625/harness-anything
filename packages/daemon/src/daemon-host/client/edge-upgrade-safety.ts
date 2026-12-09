import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import {
  createPreUpgradeLedgerSnapshot,
  pruneOldUpgradeSnapshots,
  restorePreUpgradeLedgerSnapshot,
  sqliteLedgerPath,
  UpgradeSnapshotError,
  verifyPostUpgradeLedgerContinuity,
  type UpgradeSnapshotCloneMethod,
} from "@harness-anything/storage";
import { isDaemonUnreachable } from "./daemon-autostart.ts";
import {
  captureAsync,
  DEFAULT_RPC_CONNECT_TIMEOUT_MS,
  DEFAULT_RPC_RESPONSE_TIMEOUT_MS,
  delay,
  EdgeUpgradeError,
  isRecord,
  type EdgeUpgradeOptions,
  type EdgeUpgradeRepoSafetySnapshot,
  type EdgeUpgradeSafetyGateResult,
} from "./edge-upgrade-support.ts";

export const DEFAULT_DRAIN_TIMEOUT_MS = daemonRuntimePolicy.defaultValue.daemon.edgeUpgradeDrainTimeoutMs;

export interface SafetyGateRepoTarget {
  readonly repoId: string;
  readonly canonicalRoot: string;
}

export interface EdgeUpgradeSafetyGateOptions {
  readonly repos: readonly SafetyGateRepoTarget[];
  readonly socketPath: string;
  readonly fromCommit: string | null;
  readonly targetCommit: string | null;
  readonly drainTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly requestRpc: NonNullable<EdgeUpgradeOptions["requestDaemonRpc"]>;
  readonly availableDiskBytes?: (dirPath: string) => number;
  readonly minimumDiskReserveBytes?: number;
  readonly attemptCowClone?: (sourcePath: string, destinationPath: string) => Promise<"refs-cow" | "ficlone" | null>;
  readonly onStageBeforePublish?: (stagingDir: string) => void;
}

function repoStillBusyInStatus(
  status: Record<string, unknown>,
  targetRepoIds: ReadonlySet<string>,
): { readonly repoId: string; readonly queueDepth: number; readonly state: string } | null {
  const repos = Array.isArray(status.repos) ? status.repos : [];
  for (const entry of repos) {
    if (!isRecord(entry) || typeof entry.repoId !== "string") continue;
    if (targetRepoIds.size > 0 && !targetRepoIds.has(entry.repoId)) continue;
    const queueDepth = typeof entry.queueDepth === "number" ? entry.queueDepth : 0;
    const state = typeof entry.state === "string" ? entry.state : "";
    if (queueDepth > 0 || state === "warming") {
      return { repoId: entry.repoId, queueDepth, state };
    }
  }
  return null;
}

/**
 * Poll `daemon.status` until all targeted repositories report `queueDepth === 0` and none are
 * `warming`. Fails closed with `edge_upgrade_drain_timeout` if writes do not drain before the
 * deadline; succeeds immediately when no live daemon is reachable (offline upgrade).
 */
export async function drainEdgeUpgradeWriteQueues(input: {
  readonly repos: readonly SafetyGateRepoTarget[];
  readonly socketPath: string;
  readonly drainTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly requestRpc: NonNullable<EdgeUpgradeOptions["requestDaemonRpc"]>;
}): Promise<{ readonly drained: boolean; readonly daemonReachable: boolean }> {
  const targetRepoIds = new Set(input.repos.map((repo) => repo.repoId));
  const deadline = Date.now() + input.drainTimeoutMs;
  for (;;) {
    const statusResult = await captureAsync(() =>
      input.requestRpc(
        input.socketPath,
        "daemon.status",
        {},
        DEFAULT_RPC_CONNECT_TIMEOUT_MS,
        DEFAULT_RPC_RESPONSE_TIMEOUT_MS,
        true,
      ),
    );
    if (!statusResult.ok) {
      if (isDaemonUnreachable(statusResult.error)) return { drained: true, daemonReachable: false };
      throw new EdgeUpgradeError(
        "edge_upgrade_drain_failed",
        `Failed to query daemon write queue depth before upgrade: ${
          statusResult.error instanceof Error ? statusResult.error.message : String(statusResult.error)
        }`,
      );
    }
    const busy = repoStillBusyInStatus(statusResult.value, targetRepoIds);
    if (busy === null) return { drained: true, daemonReachable: true };
    if (Date.now() >= deadline) {
      throw new EdgeUpgradeError(
        "edge_upgrade_drain_timeout",
        `Timed out after ${input.drainTimeoutMs}ms waiting for local write queue to drain ` +
          `(repo=${busy.repoId}, queueDepth=${busy.queueDepth}, state=${busy.state || "unknown"}).`,
      );
    }
    await delay(Math.min(input.pollIntervalMs, Math.max(5, deadline - Date.now())));
  }
}

/**
 * Execute the full pre-upgrade safety gate before switching runtime binaries:
 * 1. Drain local daemon write queues to 0;
 * 2. For every repository with a local Gen-3 ledger, close in-process handles, run
 *    `PRAGMA wal_checkpoint(TRUNCATE)`, verify `.activation.json` + `canonicalLedgerCut` SHA-256,
 *    and atomically publish a read-only CoW-or-streaming pre-upgrade snapshot inside `.harness/upgrade-snapshots/`
 *    (strictly never touching `harness/**`, `.worktrees/*`, or doc-sync conflict staging).
 */
export async function prepareEdgeUpgradeSafetyGate(
  input: EdgeUpgradeSafetyGateOptions,
): Promise<EdgeUpgradeSafetyGateResult> {
  await drainEdgeUpgradeWriteQueues({
    repos: input.repos,
    socketPath: input.socketPath,
    drainTimeoutMs: input.drainTimeoutMs,
    pollIntervalMs: input.pollIntervalMs,
    requestRpc: input.requestRpc,
  });

  const seenRoots = new Set<string>();
  const snapshots: EdgeUpgradeRepoSafetySnapshot[] = [];
  const timestampStamp = new Date().toISOString().replace(/[:.]/gu, "-");

  for (const repo of input.repos) {
    const resolvedRoot = path.resolve(repo.canonicalRoot);
    if (seenRoots.has(resolvedRoot)) continue;
    seenRoots.add(resolvedRoot);
    const ledgerPath = sqliteLedgerPath(resolvedRoot, 3);
    if (!existsSync(ledgerPath)) {
      snapshots.push({
        repoId: repo.repoId,
        rootDir: resolvedRoot,
        ledgerPresent: false,
        snapshotDir: null,
        cloneMethod: null,
        revision: null,
        headDigest: null,
        eventCount: null,
        checkpoint: null,
      });
      continue;
    }
    const layout = resolveHarnessLayout(resolvedRoot);
    const snapshotRoot = path.join(layout.localRoot, "upgrade-snapshots");
    const snapshotId = `upgrade-snapshot-${timestampStamp}-${randomUUID().slice(0, 8)}`;
    const snapshotDir = path.join(snapshotRoot, snapshotId);
    try {
      const manifest = await createPreUpgradeLedgerSnapshot({
        rootInput: resolvedRoot,
        repoId: repo.repoId,
        snapshotDir,
        fromCommit: input.fromCommit,
        targetCommit: input.targetCommit,
        availableDiskBytes: input.availableDiskBytes,
        minimumDiskReserveBytes: input.minimumDiskReserveBytes,
        attemptCowClone: input.attemptCowClone,
        onStageBeforePublish: input.onStageBeforePublish,
      });
      pruneOldUpgradeSnapshots(snapshotRoot, daemonRuntimePolicy.defaultValue.daemon.edgeUpgradeSnapshotRetentionCount);
      snapshots.push({
        repoId: manifest.repoId,
        rootDir: resolvedRoot,
        ledgerPresent: true,
        snapshotDir,
        cloneMethod: manifest.cloneMethod satisfies UpgradeSnapshotCloneMethod,
        revision: manifest.ledgerCut.revision,
        headDigest: manifest.ledgerCut.headDigest,
        eventCount: manifest.eventCount,
        checkpoint: manifest.checkpoint,
      });
    } catch (error) {
      if (error instanceof UpgradeSnapshotError) {
        throw new EdgeUpgradeError(error.code, error.message);
      }
      throw new EdgeUpgradeError(
        "edge_upgrade_snapshot_failed",
        `Pre-upgrade snapshot failed for ${repo.repoId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    drainedWriteQueue: true,
    snapshots,
  };
}

/**
 * Verify post-upgrade L1 append-only continuity across all snapshotted repositories.
 * Throws `EdgeUpgradeError("edge_upgrade_post_check_failed", ...)` on any regression or digest drift.
 */
export function verifyPostUpgradeSafetyGate(snapshots: readonly EdgeUpgradeRepoSafetySnapshot[]): void {
  for (const snapshot of snapshots) {
    if (!snapshot.ledgerPresent || snapshot.revision === null || snapshot.headDigest === null) continue;
    const verdict = verifyPostUpgradeLedgerContinuity({
      rootInput: snapshot.rootDir,
      repoId: snapshot.repoId,
      preUpgradeCut: {
        revision: snapshot.revision,
        headDigest: snapshot.headDigest,
      },
    });
    if (!verdict.ok) {
      throw new EdgeUpgradeError(
        "edge_upgrade_post_check_failed",
        `Post-upgrade L1 integrity check failed for ${snapshot.repoId}: ${verdict.reason}`,
      );
    }
  }
}

/**
 * During automatic rollback after a failed upgrade, restore any repository whose L1 ledger was
 * damaged or diverged from its pre-upgrade snapshot. Intact append-only ledgers keep all accepted
 * events, and workspace `harness/**` drafts and `.worktrees/*` are never touched.
 */
export async function restoreDamagedLedgersFromSnapshots(
  snapshots: readonly EdgeUpgradeRepoSafetySnapshot[],
): Promise<readonly string[]> {
  const restoredRepos: string[] = [];
  for (const snapshot of snapshots) {
    if (!snapshot.ledgerPresent || !snapshot.snapshotDir || snapshot.revision === null || snapshot.headDigest === null)
      continue;
    const verdict = verifyPostUpgradeLedgerContinuity({
      rootInput: snapshot.rootDir,
      repoId: snapshot.repoId,
      preUpgradeCut: {
        revision: snapshot.revision,
        headDigest: snapshot.headDigest,
      },
    });
    if (verdict.ok) continue;
    await restorePreUpgradeLedgerSnapshot({
      snapshotDir: snapshot.snapshotDir,
      rootInput: snapshot.rootDir,
    });
    restoredRepos.push(snapshot.repoId);
  }
  return restoredRepos;
}
