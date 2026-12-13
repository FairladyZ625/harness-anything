// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { TaskProjectionReader } from "@harness-anything/kernel";
import { makeRepoReadRuntime } from "../src/daemon-host/repo-read-runtime.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";

function binding(personId: string, nodeId: string): RepoCellBinding {
  return {
    actor: { principal: { personId }, executor: null },
    source: { kind: "node", nodeId },
    sourceNodeId: nodeId,
  } as RepoCellBinding;
}

function assignedEdge(taskId: string, revision: number) {
  return {
    relationId: `rel_${taskId}_${revision}`,
    sourceRef: `task/${taskId}`,
    targetRef: "node/node-a",
    relationType: "assigned-to" as const,
    direction: "directed" as const,
    strength: "strong" as const,
    origin: "declared" as const,
    state: "active" as const,
    targetObservedVersion: null,
    currentTargetVersion: null,
    freshness: "current" as const,
    rationale: JSON.stringify({ expiresAt: "2027-01-01T00:00:00.000Z" }),
    ownerRef: `task/${taskId}`,
    sourcePath: `tasks/${taskId}/INDEX.md`,
    recordIndex: 0,
    workspaceRevision: revision,
  };
}

test("readNodeAutoClaimAssignments caches by sourceRevision + binding/scope, reuses bounded immutable witness actors, and clears on recycle/close", async () => {
  let status: "ready" | "loading" = "ready";
  let sourceRevision = 10;
  let watermark = 10;
  let relationQueries = 0;
  const witnessCalls: number[] = [];
  let edges = [assignedEdge("task_1", 4), assignedEdge("task_2", 7), assignedEdge("task_3", 9)];
  let poisonNext = false;

  const openProjectionReader = (): TaskProjectionReader => {
    const projection = {
      readCut: () => ({ status, sourceRevision, watermark }),
      readRelationQuery: () => {
        relationQueries += 1;
        return { status, sourceRevision, watermark, rows: edges, page: { limit: 500, cursor: null, nextCursor: null } };
      },
      readEventWitness: (rev: number) => {
        witnessCalls.push(rev);
        return { actor: { principal: { personId: `person_${rev}` }, executor: null } };
      },
    };
    return {
      path: "memory:assignments",
      withSession: <A>(read: (queries: never) => A) => {
        if (poisonNext) {
          poisonNext = false;
          throw Object.assign(new Error("PostgreSQL task query worker timed out"), { code: "pg_query_worker_timeout" });
        }
        return read(projection as never);
      },
      close: () => undefined,
    };
  };

  const bindingA = binding("person_alice", "node-a");
  const bindingB = binding("person_bob", "node-b");
  const runtime = makeRepoReadRuntime({
    repoId: "repo-cache" as never,
    rootDir: process.cwd() as never,
    mode: "local",
    storage: { backend: "sqlite", scope: { tenantId: "t1", projectId: "p1", policyEpoch: 1, readers: ["r1"] } },
    openProjectionReader,
  });

  try {
    // 1. Cold read populates assignments + witness caches.
    const first = runtime.readNodeAutoClaimAssignments(bindingA);
    assert.equal(first.length, 3);
    assert.deepEqual(
      first.map((row) => row.assignedByPersonId),
      ["person_4", "person_7", "person_9"],
    );
    assert.equal(relationQueries, 1);
    assert.deepEqual(witnessCalls, [4, 7, 9]);

    // 2. Repeated poll at same sourceRevision + binding is a full cache hit (0 DB queries).
    const second = runtime.readNodeAutoClaimAssignments(bindingA);
    assert.deepEqual(second, first);
    assert.equal(relationQueries, 1);
    assert.deepEqual(witnessCalls, [4, 7, 9]);

    // 3. Distinct binding at same sourceRevision isolates assignments cache, while reusing immutable witness actors.
    const otherBinding = runtime.readNodeAutoClaimAssignments(bindingB);
    assert.equal(otherBinding.length, 3);
    assert.equal(relationQueries, 2);
    assert.deepEqual(witnessCalls, [4, 7, 9]);

    // 4. Advancing sourceRevision invalidates assignments cache, but previously seen edge revisions incur 0 readEventWitness queries.
    sourceRevision = 11;
    watermark = 11;
    edges = [...edges, assignedEdge("task_4", 11)];
    const advanced = runtime.readNodeAutoClaimAssignments(bindingA);
    assert.equal(advanced.length, 4);
    assert.equal(advanced[3]!.assignedByPersonId, "person_11");
    assert.equal(relationQueries, 3);
    assert.deepEqual(witnessCalls, [4, 7, 9, 11]);

    // 5. Non-ready cut bypasses both caches completely.
    status = "loading";
    const loadingRead = runtime.readNodeAutoClaimAssignments(bindingA);
    assert.equal(loadingRead.length, 4);
    assert.equal(relationQueries, 4);
    assert.deepEqual(witnessCalls, [4, 7, 9, 11, 4, 7, 9, 11]);

    // 6. Reader recycle clears caches so next ready read re-queries both relationGraph and witnesses.
    status = "ready";
    poisonNext = true;
    assert.throws(() => runtime.readNodeAutoClaimAssignments(bindingA), { code: "pg_query_worker_timeout" });
    witnessCalls.length = 0;
    const afterRecycle = runtime.readNodeAutoClaimAssignments(bindingA);
    assert.equal(afterRecycle.length, 4);
    assert.equal(relationQueries, 5);
    assert.deepEqual(witnessCalls, [4, 7, 9, 11]);

    // 7. Witness cache is bounded to 512 entries: inserting 520 fresh revisions evicts the oldest revision.
    witnessCalls.length = 0;
    sourceRevision = 1000;
    watermark = 1000;
    edges = Array.from({ length: 520 }, (_, i) => assignedEdge(`task_cap_${i + 100}`, i + 100));
    runtime.readNodeAutoClaimAssignments(bindingA);
    assert.equal(witnessCalls.length, 520);
    // Advance revision and query rev 100 (evicted) + rev 619 (retained): only rev 100 should re-query readEventWitness.
    witnessCalls.length = 0;
    sourceRevision = 1001;
    watermark = 1001;
    edges = [assignedEdge("task_cap_100", 100), assignedEdge("task_cap_619", 619)];
    runtime.readNodeAutoClaimAssignments(bindingA);
    assert.deepEqual(witnessCalls, [100]);
  } finally {
    await runtime.close();
  }
});

test("readNodeAutoClaimTaskBasis caches by sourceRevision + nodeId + candidateTaskIds and bypasses on deviceSpendLimit, non-ready cut, or lease expiry", async () => {
  let status: "ready" | "loading" = "ready";
  let sourceRevision = 20;
  let watermark = 20;
  let currentNow = "2026-12-13T00:00:00.000Z";
  let listCalls = 0;

  const projection = {
    readCut: () => ({ status, sourceRevision, watermark }),
    list: (query: { readonly taskIds?: readonly string[]; readonly leaseOnly?: boolean }) => {
      listCalls += 1;
      if (query.leaseOnly) {
        return { status, sourceRevision, watermark, rows: [], warnings: [], page: { nextCursor: null } };
      }
      return {
        status,
        sourceRevision,
        watermark,
        warnings: [],
        rows: (query.taskIds ?? []).map((taskId) => ({
          taskId,
          snapshot: {
            task: { taskId, status: "active", iteration: 0 },
            executions: [],
            lease:
              taskId === "task_expiring"
                ? { phase: "held", expiresAt: "2026-12-13T00:05:00.000Z", source: { kind: "node", nodeId: "node-a" } }
                : null,
          },
        })),
      };
    },
    readRuntimeDispatchPage: () => ({ rows: [], done: true, nextCursor: null }),
    readRuntimeSessionEventsByType: () => [],
  };

  const reader: TaskProjectionReader = {
    path: "memory:basis",
    withSession: <A>(read: (queries: never) => A) => read(projection as never),
    close: () => undefined,
  };

  const runtime = makeRepoReadRuntime({
    repoId: "repo-basis" as never,
    rootDir: process.cwd() as never,
    mode: "local",
    now: () => currentNow,
    openProjectionReader: () => reader,
  });

  try {
    // 1. Cold read calls projection.list twice (candidate point-set + leaseOnly).
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_1"] });
    assert.equal(listCalls, 2);

    // 2. Identical query at same sourceRevision is a cache hit (0 projection.list calls).
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_1"] });
    assert.equal(listCalls, 2);

    // 3. Different nodeId misses cache.
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-b", candidateTaskIds: ["task_1"] });
    assert.equal(listCalls, 4);

    // 4. Different candidateTaskIds misses cache.
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_2"] });
    assert.equal(listCalls, 6);

    // 5. Advancing sourceRevision invalidates cache.
    sourceRevision = 21;
    watermark = 21;
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_1"] });
    assert.equal(listCalls, 8);

    // 6. Active deviceSpendLimit ALWAYS bypasses cache even at identical sourceRevision.
    runtime.readNodeAutoClaimTaskBasis({
      repoId: "repo-basis",
      nodeId: "node-a",
      candidateTaskIds: ["task_1"],
      deviceSpendLimit: { maxTokens: null, maxCostUsd: 25 },
    });
    assert.equal(listCalls, 10);
    runtime.readNodeAutoClaimTaskBasis({
      repoId: "repo-basis",
      nodeId: "node-a",
      candidateTaskIds: ["task_1"],
      deviceSpendLimit: { maxTokens: null, maxCostUsd: 25 },
    });
    assert.equal(listCalls, 12);

    // 7. Non-ready cut bypasses cache.
    status = "loading";
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_1"] });
    assert.equal(listCalls, 13);
    status = "ready";

    // 8. Candidate lease expiry invalidates cached basis once now reaches expiresAt.
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_expiring"] });
    assert.equal(listCalls, 15);
    currentNow = "2026-12-13T00:04:59.000Z";
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_expiring"] });
    assert.equal(listCalls, 15);
    currentNow = "2026-12-13T00:05:00.000Z";
    runtime.readNodeAutoClaimTaskBasis({ repoId: "repo-basis", nodeId: "node-a", candidateTaskIds: ["task_expiring"] });
    assert.equal(listCalls, 17);
  } finally {
    await runtime.close();
  }
});

test("readNodeAutoDispatchCandidates caches by sourceRevision + queryKey with 10s wall-clock TTL and non-ready bypass", async () => {
  let status: "ready" | "loading" = "ready";
  let sourceRevision = 30;
  let watermark = 30;
  let currentNowMs = Date.parse("2026-12-13T00:00:00.000Z");
  let listCalls = 0;

  const projection = {
    readCut: () => ({ status, sourceRevision, watermark }),
    list: () => {
      listCalls += 1;
      return { status, sourceRevision, watermark, rows: [], warnings: [], page: { nextCursor: null } };
    },
  };
  const reader: TaskProjectionReader = {
    path: "memory:dispatch",
    withSession: <A>(read: (queries: never) => A) => read(projection as never),
    close: () => undefined,
  };

  const runtime = makeRepoReadRuntime({
    repoId: "repo-dispatch" as never,
    rootDir: process.cwd() as never,
    mode: "local",
    now: () => new Date(currentNowMs).toISOString(),
    openProjectionReader: () => reader,
  });

  try {
    // 1. Cold read for node-a scans in_review + active (2 list calls).
    assert.deepEqual(runtime.readNodeAutoDispatchCandidates({ kind: "node", nodeId: "node-a" }), []);
    assert.equal(listCalls, 2);

    // 2. Poll within 10s window (+5s) at same sourceRevision is a cache hit (0 list calls).
    currentNowMs += 5_000;
    assert.deepEqual(runtime.readNodeAutoDispatchCandidates({ kind: "node", nodeId: "node-a" }), []);
    assert.equal(listCalls, 2);

    // 3. Distinct nodeId isolates cache.
    assert.deepEqual(runtime.readNodeAutoDispatchCandidates({ kind: "node", nodeId: "node-b" }), []);
    assert.equal(listCalls, 4);

    // 4. center-review-fallback isolates cache from node queries (1 list call for in_review).
    assert.deepEqual(runtime.readNodeAutoDispatchCandidates({ kind: "center-review-fallback" }), []);
    assert.equal(listCalls, 5);

    // 5. Wall-clock TTL expiry at +10,000ms invalidates entry even when sourceRevision is unchanged.
    currentNowMs += 5_000;
    assert.deepEqual(runtime.readNodeAutoDispatchCandidates({ kind: "node", nodeId: "node-a" }), []);
    assert.equal(listCalls, 7);

    // 6. Advancing sourceRevision immediately invalidates within the TTL window.
    currentNowMs += 1_000;
    sourceRevision = 31;
    watermark = 31;
    assert.deepEqual(runtime.readNodeAutoDispatchCandidates({ kind: "node", nodeId: "node-a" }), []);
    assert.equal(listCalls, 9);

    // 7. Non-ready cut bypasses cache.
    status = "loading";
    assert.deepEqual(runtime.readNodeAutoDispatchCandidates({ kind: "node", nodeId: "node-a" }), []);
    assert.equal(listCalls, 11);
  } finally {
    await runtime.close();
  }
});
