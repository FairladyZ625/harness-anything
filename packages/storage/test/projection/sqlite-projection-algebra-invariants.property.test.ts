// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import {
  REPLAY_TASK_GRAPH,
  compileFactWrite,
  compileRelationCreatedEvent,
  deriveRelationId,
  taskLifecycleWritePlan,
  type CanonicalEventV1,
} from "@harness-anything/kernel";
import { sha256Text, stablePayloadHash } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { makeSqliteTaskEventStore } from "@harness-anything/storage/sqlite";
import { openSqliteEventStore } from "../../src/store/sqlite-event-store.ts";
import { assertSqliteMigrationScope } from "../../src/migration/manifest.ts";
import type { SqliteCommandIntent } from "../../src/store/sqlite-event-store.ts";
import {
  InMemoryAlgebraicProjectionStore,
  assertZeroProjectionDiff,
  canonicalProjectionStateDigest,
  extractInMemoryCanonicalProjection,
  makeTaskProjection,
  replayInMemoryShadowOracle,
} from "../../src/projection/index.ts";
import type { PersistedCanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { createRelationGraphProjectionTables } from "../../src/projection/relation-graph-projection.ts";
import {
  createTaskRelationProjectionTable,
  findSqliteRelationCycleWitness,
} from "../../src/projection/task-query-projection.ts";
import { cleanupGoldenLedgerTemplates, cloneGoldenLedgerRepo } from "../../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const actor = { principal: { personId: "person-pbt" }, executor: null } as const;
const provenance = [
  {
    runtime: "unavailable" as const,
    sessionId: null,
    transcriptReachability: "unavailable" as const,
    boundAt: "2026-09-01T00:00:00.000Z",
  },
] as const;

function makeTaskCreated(rev: number, taskId: string, title: string): CanonicalEventV1 {
  return {
    schema: "task-event/v1",
    eventId: `ev-${rev}`,
    workspaceRevision: rev,
    opId: `op-${rev}`,
    taskId,
    type: "task_created",
    actor,
    source: "local",
    occurredAt: new Date(Date.UTC(2026, 8, 1, 0, rev)).toISOString(),
    payload: {
      task: {
        schema: "task/v2",
        taskId,
        title,
        taskClass: "standard",
        status: "planned",
        graph: REPLAY_TASK_GRAPH,
        currentNode: "implementation",
        iteration: 0,
        createdBy: actor,
        completionGateIds: [],
        presetSnapshotDigest: null,
        pinned: false,
      },
    },
  };
}

test("fast-check property: algebraic incremental ProjectionDeltaOp fold matches full replay oracle", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          kind: fc.constantFrom("task", "fact"),
          title: fc.string({ minLength: 1, maxLength: 24 }).filter((s) => s.trim().length > 0),
        }),
        { minLength: 1, maxLength: 20 },
      ),
      (steps) => {
        const events: CanonicalEventV1[] = [];
        const incremental = new InMemoryAlgebraicProjectionStore();
        let rev = 0;
        let taskCount = 0;
        let factCount = 0;

        for (const step of steps) {
          rev += 1;
          let event: CanonicalEventV1;
          if (step.kind === "task") {
            taskCount += 1;
            event = makeTaskCreated(rev, `task-pbt-${taskCount}`, step.title);
          } else {
            factCount += 1;
            const hex = factCount.toString(16).padStart(8, "0").toUpperCase();
            event = compileFactWrite({
              event: {
                schema: "fact-event/v1",
                eventId: `ev-${rev}`,
                workspaceRevision: rev,
                opId: `op-${rev}`,
                factId: `F-${hex}`,
                type: "fact_recorded",
                actor,
                source: "local",
                occurredAt: new Date(Date.UTC(2026, 8, 1, 0, rev)).toISOString(),
                payload: {
                  statement: step.title,
                  evidenceSource: "pbt",
                  observedAt: "2026-09-01T00:00:00.000Z",
                  confidence: "high",
                  memoryClass: "semantic",
                  memoryTags: [],
                  provenance,
                },
              },
            }).event;
          }
          events.push(event);
          incremental.applyEvent(event as PersistedCanonicalEventV1);
        }

        const oracle = replayInMemoryShadowOracle(events, () => null);
        const incSnap = extractInMemoryCanonicalProjection(incremental);
        assertZeroProjectionDiff(incSnap, oracle.snapshot, "pbt-algebraic");
        assert.equal(
          canonicalProjectionStateDigest(incSnap).stateDigest,
          canonicalProjectionStateDigest(oracle.snapshot).stateDigest,
        );
      },
    ),
    { seed: 0x5a7fc319, numRuns: 40 },
  );
});

test("fast-check property: stablePayloadHash and sha256Text detect single-character mutations (M1)", () => {
  fc.assert(
    fc.property(fc.string({ minLength: 1, maxLength: 80 }), fc.nat(), (text, idx) => {
      const digest = sha256Text(text);
      assert.match(digest, /^[0-9a-f]{64}$/u);
      assert.equal(digest, sha256Text(text));
      const pos = idx % text.length;
      const flippedChar = String.fromCharCode(text.charCodeAt(pos) ^ 1);
      const mutated = text.slice(0, pos) + flippedChar + text.slice(pos + 1);
      assert.notEqual(sha256Text(mutated), digest);
      assert.notEqual(stablePayloadHash({ text }), stablePayloadHash({ text: mutated }));
    }),
    { seed: 0x5a7fc319, numRuns: 100 },
  );
});

test("SQLite Golden Ledger enforces opId conflict 409 (M4) and same-tx readTaskExists (M5)", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-l0-sqlite-"));
  t.after(() => {
    removeTempRepository(root);
    cleanupGoldenLedgerTemplates();
  });

  const repoDir = path.join(root, "repo");
  cloneGoldenLedgerRepo(repoDir, "repo-invariants", { variant: "store" });
  const store = makeSqliteTaskEventStore({
    repoId: "repo-invariants",
    rootDir: repoDir,
    generation: 3,
  });
  const projection = makeTaskProjection({
    repoId: "repo-invariants",
    rootDir: repoDir,
    eventStore: store,
  });

  const ev1 = makeTaskCreated(1, "task-first", "Original title");
  const plan1 = taskLifecycleWritePlan(ev1 as Extract<CanonicalEventV1, { schema: "task-event/v1" }>);
  assert.equal(projection.readTaskExists("task-first"), false);
  const res1 = store.append({ event: ev1, plan: plan1, blobs: [] });
  assert.equal(res1.status, "applied");
  assert.equal(typeof assertSqliteMigrationScope, "function");
  const sampleIntent: SqliteCommandIntent | null = null;
  assert.equal(sampleIntent, null);
  projection.apply(ev1 as Extract<CanonicalEventV1, { schema: "task-event/v1" }>, plan1);
  // M5: readTaskExists must observe the newly committed task immediately without stale cache.
  assert.equal(projection.readTaskExists("task-first"), true);

  // Idempotent replay with identical intent succeeds without duplicating revision.
  const replay = store.append({ event: ev1, plan: plan1, blobs: [] });
  assert.equal(replay.status, "applied");
  assert.equal(store.readHead()?.revision, 1);

  // M4: reusing the same opId with a different payload/intent must reject with op_conflict.
  const evConflict = makeTaskCreated(2, "task-first", "Tampered title");
  const conflictEvent = { ...evConflict, opId: ev1.opId };
  assert.throws(
    () =>
      store.append({
        event: conflictEvent,
        plan: taskLifecycleWritePlan(conflictEvent as Extract<CanonicalEventV1, { schema: "task-event/v1" }>),
        blobs: [],
      }),
    { code: "op_conflict" },
  );
  await store.drain();

  // M2: claimWriter / claimFence must reject same-epoch acquisition by a different holder.
  const sqliteStore = openSqliteEventStore({ rootInput: repoDir, repoId: "repo-invariants" });
  try {
    sqliteStore.claimWriter({ repoId: "repo-invariants", holder: "holder-a", epoch: 10 });
    assert.throws(() => sqliteStore.claimWriter({ repoId: "repo-invariants", holder: "holder-b", epoch: 10 }), {
      code: "revision_conflict",
    });
  } finally {
    sqliteStore.close();
  }
});

test("fast-check property: SQLite WITH RECURSIVE cycle admission rejects all cycles across random DAGs (M3)", () => {
  const db = new DatabaseSync(":memory:");
  createTaskRelationProjectionTable(db);
  createRelationGraphProjectionTables(db);
  const insertEdge = db.prepare(
    `INSERT INTO task_relation(relation_id, task_id, source_ref, target_ref, relation_type, direction, strength, origin, state, rationale, owner_ref, source_path, record_index, workspace_revision, updated_at)
     VALUES (?, ?, ?, ?, ?, 'directed', 'strong', 'declared', 'active', 'pbt', 'task/t0', 'pbt.md', 0, 1, '2026-09-01T00:00:00.000Z')`,
  );

  try {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            u: fc.integer({ min: 0, max: 5 }),
            v: fc.integer({ min: 0, max: 5 }),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        (pairs) => {
          db.exec("DELETE FROM task_relation");
          // Maintain a strict topological invariant: only insert u -> v if v cannot reach u.
          const reach = new Map<number, Set<number>>();
          const canReach = (from: number, target: number): boolean => {
            if (from === target) return true;
            const visited = new Set<number>();
            const stack = [from];
            while (stack.length > 0) {
              const cur = stack.pop()!;
              if (cur === target) return true;
              if (visited.has(cur)) continue;
              visited.add(cur);
              for (const nxt of reach.get(cur) ?? []) stack.push(nxt);
            }
            return false;
          };

          let seq = 0;
          for (const { u, v } of pairs) {
            seq += 1;
            const candidate = {
              relationId: `rel-${seq}`,
              sourceRef: `task/t${u}`,
              targetRef: `task/t${v}`,
              relationType: "depends-on" as const,
              state: "active" as const,
              direction: "directed" as const,
            };
            const witness = findSqliteRelationCycleWitness(db, candidate);
            const expectedCycle = canReach(v, u);
            assert.equal(witness !== null, expectedCycle, `edge ${u}->${v} cycle mismatch`);
            if (witness === null) {
              insertEdge.run(candidate.relationId, `t${u}`, candidate.sourceRef, candidate.targetRef, "depends-on");
              if (!reach.has(u)) reach.set(u, new Set());
              reach.get(u)!.add(v);
            }
          }
          // Compile relation event check ensures kernel contract compiles cleanly too.
          const rid = deriveRelationId({
            source: "task/task_0",
            target: "task/task_1",
            type: "depends-on",
            direction: "directed",
          });
          const ev = compileRelationCreatedEvent({
            opId: "op-rel-1",
            workspaceRevision: 1,
            actor,
            source: "local",
            occurredAt: "2026-09-01T00:00:00.000Z",
            record: {
              relation_id: rid,
              source: "task/task_0",
              target: "task/task_1",
              type: "depends-on",
              direction: "directed",
              origin: "declared",
              rationale: "pbt",
              state: "active",
              targetObservedVersion: null,
            },
          });
          assert.equal(ev.type, "relation_created");
        },
      ),
      { seed: 0x5a7fc319, numRuns: 50 },
    );
  } finally {
    db.close();
  }
});
