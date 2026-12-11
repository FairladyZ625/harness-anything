// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import type { CanonicalWriteBundle } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { withTempStoreAsync } from "../../storage/test/store/helpers.ts";
import { initRepo } from "./migration-import.fixtures.ts";
import { allowOwner, cloudRequest, seedCloudTask } from "./fixtures/cloud-writer-shard.fixture.ts";
import { createCloudWriterShard, type CloudWriterRepository } from "../src/writer-cell/cloud-writer-shard.ts";

test("a slow PostgreSQL commit on one repository does not block another repository", async () => {
  await withTempStoreAsync(async (root) => {
    const source = { kind: "node", nodeId: "cloud-writer-a" } as const;
    let releaseSlow: (() => void) | undefined;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowWaiting = false;
    let slowFinished = false;
    const repositories = new Map<string, CloudWriterRepository>();
    for (const repoId of ["repo-slow", "repo-fast"]) {
      const rootDir = path.join(root, repoId);
      initRepo(rootDir);
      mkdirSync(rootDir, { recursive: true });
      const store = makeTaskEventStore({ repoId, rootDir });
      const taskId = `task_${repoId}`;
      seedCloudTask(store, rootDir, taskId, "Cloud task");
      const projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.rebuild();
      const repository: CloudWriterRepository = {
        store,
        projection,
        withAppendFence: (operation) => operation(),
        native: {
          withFence: (operation) => operation(),
          commit: async (bundle: CanonicalWriteBundle) => {
            if (repoId === "repo-slow") {
              slowWaiting = true;
              await slowGate;
              slowFinished = true;
            }
            store.append(bundle);
          },
        },
      };
      repositories.set(repoId, repository);
    }
    const shard = createCloudWriterShard({
      repositories,
      authorizer: allowOwner,
      source,
      maxInFlight: 2,
    });
    const slow = shard.handle(
      cloudRequest(
        "repo-slow",
        { kind: "task-amend", taskId: "task_repo-slow", patches: [{ field: "title", value: "Slow" }] },
        {
          idempotencyKey: "slow-1",
        },
      ),
    );
    const fast = await shard.handle(
      cloudRequest(
        "repo-fast",
        { kind: "task-amend", taskId: "task_repo-fast", patches: [{ field: "title", value: "Fast" }] },
        {
          idempotencyKey: "fast-1",
        },
      ),
    );
    assert.equal(fast.status, 200, await fast.clone().text());
    assert.equal(slowWaiting, true);
    assert.equal(slowFinished, false);
    releaseSlow?.();
    const slowResponse = await slow;
    assert.equal(slowResponse.status, 200, await slowResponse.clone().text());
    assert.equal(slowFinished, true);
    for (const repository of repositories.values()) {
      repository.projection.close();
      await repository.store.drain?.();
    }
  });
});

test("a failed slow native commit does not clobber concurrent accepted fingerprints or leak its own", async () => {
  await withTempStoreAsync(async (root) => {
    const source = { kind: "node", nodeId: "cloud-writer-a" } as const;
    let failSlow: ((reason: Error) => void) | undefined;
    const slowGate = new Promise<void>((_, reject) => {
      failSlow = reject;
    });
    let slowWaiting = false;
    let shouldFailSlow = true;
    const repositories = new Map<string, CloudWriterRepository>();
    for (const repoId of ["repo-a", "repo-b"]) {
      const rootDir = path.join(root, repoId);
      initRepo(rootDir);
      mkdirSync(rootDir, { recursive: true });
      const store = makeTaskEventStore({ repoId, rootDir });
      const taskId = `task_${repoId}`;
      seedCloudTask(store, rootDir, taskId, "Cloud task");
      const projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.rebuild();
      const repository: CloudWriterRepository = {
        store,
        projection,
        withAppendFence: (operation) => operation(),
        native: {
          withFence: (operation) => operation(),
          commit: async (bundle: CanonicalWriteBundle) => {
            if (repoId === "repo-a" && shouldFailSlow) {
              slowWaiting = true;
              await slowGate;
            }
            store.append(bundle);
          },
        },
      };
      repositories.set(repoId, repository);
    }
    const shard = createCloudWriterShard({
      repositories,
      authorizer: allowOwner,
      source,
      maxInFlight: 2,
    });

    const slowA = shard.handle(
      cloudRequest(
        "repo-a",
        { kind: "task-amend", taskId: "task_repo-a", patches: [{ field: "title", value: "Slow A" }] },
        { idempotencyKey: "op-a" },
      ),
    );
    const fastB = await shard.handle(
      cloudRequest(
        "repo-b",
        { kind: "task-amend", taskId: "task_repo-b", patches: [{ field: "title", value: "Fast B" }] },
        { idempotencyKey: "op-b" },
      ),
    );
    assert.equal(fastB.status, 200, await fastB.clone().text());
    assert.equal(slowWaiting, true);

    failSlow?.(new Error("simulated SyncRep commit failure"));
    const failedA = await slowA;
    assert.equal(failedA.status, 500, await failedA.clone().text());

    // Exact replay of op-b must still return the cached idempotent receipt.
    const replayB = await shard.handle(
      cloudRequest(
        "repo-b",
        { kind: "task-amend", taskId: "task_repo-b", patches: [{ field: "title", value: "Fast B" }] },
        { idempotencyKey: "op-b" },
      ),
    );
    assert.equal(replayB.status, 200, await replayB.clone().text());
    assert.equal(replayB.headers.get("idempotent-replay"), "true");

    // A whitespace-padded variant of op-b only fails when acceptedFingerprints still holds op-b.
    const alteredReplayB = await shard.handle(
      cloudRequest(
        "repo-b",
        { kind: "task-amend", taskId: "task_repo-b", patches: [{ field: "title", value: " Fast B " }] },
        { idempotencyKey: "op-b" },
      ),
    );
    assert.equal(alteredReplayB.status, 409, await alteredReplayB.clone().text());
    assert.equal(
      ((await alteredReplayB.json()) as { readonly error: { readonly code: string } }).error.code,
      "idempotency_key_reused",
    );

    // Retrying op-a with a new payload succeeds cleanly because the failed attempt never leaked its fingerprint.
    shouldFailSlow = false;
    const retryA = await shard.handle(
      cloudRequest(
        "repo-a",
        { kind: "task-amend", taskId: "task_repo-a", patches: [{ field: "title", value: "Recovered A" }] },
        { idempotencyKey: "op-a" },
      ),
    );
    assert.equal(retryA.status, 200, await retryA.clone().text());
    assert.equal(retryA.headers.get("idempotent-replay"), null);

    // And the newly committed op-a fingerprint is now active.
    const alteredReplayA = await shard.handle(
      cloudRequest(
        "repo-a",
        { kind: "task-amend", taskId: "task_repo-a", patches: [{ field: "title", value: " Recovered A " }] },
        { idempotencyKey: "op-a" },
      ),
    );
    assert.equal(alteredReplayA.status, 409, await alteredReplayA.clone().text());

    for (const repository of repositories.values()) {
      repository.projection.close();
      await repository.store.drain?.();
    }
  });
});
