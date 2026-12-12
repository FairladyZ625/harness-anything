import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  acquireBaseBackupForRepo,
  createBaseBackupQueue,
  type BaseBackupQueueStatus,
} from "../../../src/fleet-sync/fleet/basebackup-queue.ts";
import { fleetReplicationFixture, replicationRepoId } from "../../fleet-replication.fixture.ts";
import { fleetHostWriterOptions } from "../../fleet-store.fixture.ts";
import { cutProbe, type Entry } from "./probe.ts";

export type Lifecycle = "queued-abort" | "before-pinned-failure" | "after-pinned-failure" | "after-pinned-abort";

export async function runLifecycle(t: TestContext, schedule: Lifecycle): Promise<void> {
  const fault = schedule.endsWith("failure")
    ? schedule === "before-pinned-failure"
      ? "before-pinned"
      : "after-pinned"
    : undefined;
  const { config, entries, wait, record, release } = cutProbe(t, schedule, fault);
  const f = await fleetReplicationFixture(t);
  const writer = fleetHostWriterOptions(f.userRoot, [replicationRepoId]);
  const lease = writer.writerEpochLease(replicationRepoId);
  const queue = createBaseBackupQueue(1);
  const queueDepth = () => f.host.writeQueues().find((row) => row.repoId === replicationRepoId)?.queueDepth;
  const backup = async (
    name: string,
    signal = new AbortController().signal,
    onQueued: (status: BaseBackupQueueStatus) => void = () => undefined,
  ) => {
    const releaseBuild = await acquireBaseBackupForRepo(queue, replicationRepoId, signal, onQueued);
    try {
      return await f.host.replica(replicationRepoId).backup(
        {
          directory: path.join(f.root, name),
          writerEpochFence: {
            schema: "harness-writer-epoch-fence/v1",
            stateRoot: writer.writerEpochStateRoot,
            repoId: replicationRepoId,
            epoch: lease.epoch,
            holderId: lease.holderId,
          },
        },
        signal,
      );
    } finally {
      releaseBuild();
    }
  };
  const controller = new AbortController();
  // Observe rejection immediately, including while the test waits at another discrete boundary.
  const first = backup("first", controller.signal).then(
    (archive) => ({ archive, error: null }),
    (error: Error) => ({ archive: null, error }),
  );
  const worker = await wait("backup-created");
  const fromWorker = (entry: Entry) => entry.targetThreadId === worker.targetThreadId;
  const firstExit = () => wait("backup-exit", fromWorker);
  assert.equal(worker.parentThreadId, 0, "backup worker starts outside the repo writer");
  await wait("ledger-select", (entry) => entry.threadId === worker.targetThreadId);
  assert.equal(queueDepth(), 0, "backup leaves the business write queue free");
  if (schedule === "queued-abort") {
    const queuedController = new AbortController();
    const admitted = Promise.withResolvers<BaseBackupQueueStatus>();
    const queued = backup("cancelled-before-start", queuedController.signal, admitted.resolve).then(
      () => null,
      (error: Error) => error,
    );
    const { queuePosition } = await Promise.race([
      admitted.promise,
      queued.then(() => assert.fail("the second snapshot settled before queueing")),
    ]);
    assert.equal(queuePosition, 1);
    assert.equal(queueDepth(), 0, "the queued snapshot leaves the business write queue free");
    const abortedAt = performance.now();
    queuedController.abort();
    const rejected = await queued,
      elapsedMs = performance.now() - abortedAt;
    assert.equal(rejected?.name, "AbortError");
    assert.equal(rejected, queuedController.signal.reason);
    assert.ok(elapsedMs < 100, `queued cancellation took ${elapsedMs}ms`);
    assert.equal(queueDepth(), 0);
    record("queued-backup-cancelled", { elapsedMs, queuePosition, queueDepth: queueDepth() });
    release();
    assert.equal((await first).error, null);
    assert.equal((await firstExit()).code, 0);
    assert.equal(
      entries.filter((e) => e.event === "backup-created").length,
      1,
      "cancelled waiter never starts a worker",
    );
    assert.equal(existsSync(path.join(f.root, "cancelled-before-start")), false);
  } else {
    release();
    if (schedule.startsWith("after-pinned")) {
      await wait("pinned");
      await wait("archive-held");
      assert.equal(queueDepth(), 0, "a pinned archive leaves the business write queue free");
      if (schedule === "after-pinned-abort") {
        controller.abort();
      } else release(2);
    }
    const result = await first;
    const exit = await firstExit();
    assert.equal(result.archive, null);
    assert.notEqual(exit.code, 0);
    if (fault) {
      const failed = await wait("backup-error", fromWorker);
      assert.equal(result.error?.message, failed.message, "the backup call preserves the original worker failure");
      assert.equal(
        result.error?.message,
        `injected backup failure ${fault === "before-pinned" ? "before" : "after"} pinning`,
      );
    } else {
      assert.equal(result.error?.message, `base backup worker exited before completion (${exit.code})`);
      assert.equal(
        entries.some((e) => e.event === "archive-barrier-released"),
        false,
      );
    }
    assert.equal(
      entries.some((e) => e.event === "pinned"),
      schedule !== "before-pinned-failure",
    );
    assert.equal(
      entries.some((e) => e.event === "archive-complete"),
      false,
    );
    release(2);
  }
  const receipt = await f.centerRun({
    kind: "task-create",
    taskId: config.taskId,
    title: "write after backup settlement",
  });
  assert.equal(receipt.outcome, "applied");
  const written = await wait("writer-receipt");
  assert.equal(written.queueHead, null, "settled snapshot leaves no stale queue owner");
  assert.equal(queueDepth(), 0);
  const archive = await backup("subsequent");
  const subsequent = await wait("backup-created", (e) => e.targetThreadId !== worker.targetThreadId);
  const exit = await wait("backup-exit", (e) => e.targetThreadId === subsequent.targetThreadId);
  assert.equal(exit.code, 0);
  assert.equal(entries.filter((e) => e.event === "backup-created").length, 2);
  assert.ok(existsSync(archive.file));
  assert.equal(archive.metadata.position.revision, f.host.replica(replicationRepoId).ledgerCut()!.revision);
  assert.ok(f.host.status().repos.some((r) => r.repoId === replicationRepoId && r.state === "attached"));
  record("lifecycle-recovered", { revision: archive.metadata.position.revision, outcome: receipt.outcome });
}
