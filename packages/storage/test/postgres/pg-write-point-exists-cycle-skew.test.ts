// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import {
  findRelationCycleWitnesses,
  type RelationCycleEdge,
} from "@harness-anything/kernel/internal/domain/relation-cycle.ts";
import type { TaskEventV1 } from "@harness-anything/kernel/internal/domain/task-lifecycle-event.ts";
import { lifecycleFixture } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import {
  admitPgRelationEdge,
  cycleDomainLockKeys,
  type PgCycleAdmissionLockMode,
} from "../../src/pg/pg-relation-cycle-admission.ts";
import { materializePgProjectionEvent, type PgProjectionScope } from "../../src/pg/pg-task-event-materialize.ts";
import { pgCoreReadQueries } from "../../src/pg/pg-core-reads.ts";
import {
  latestSubmissionCommitShaFromExecutions,
  mergeTaskSnapshotExecutionsAndReviews,
} from "../../src/pg/pg-task-snapshot-hydration.ts";
import { createInMemoryPgHarness } from "../fixtures/in-memory-pg-projection.fixture.ts";
import { createSeededPrng } from "../../../../tools/fixtures/deterministic-pbt.ts";

const SCOPE: PgProjectionScope & { readonly readers: readonly string[] } = {
  tenantId: "tenant-w1",
  projectId: "project-w1",
  policyEpoch: 1,
  readers: [],
};

interface ConcurrentRelationRow {
  readonly relationId: string;
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relationType: RelationCycleEdge["relationType"];
  readonly direction: "directed";
  readonly state: "active";
  readonly workspaceRevision: number;
}

/**
 * Faithful multi-session PostgreSQL READ COMMITTED coordinator with blocking `pg_advisory_xact_lock`
 * wait queues and isolated per-session uncommitted writes. Committing publishes the session's
 * buffered edges and releases all transaction-scoped advisory locks in FIFO waiter order.
 */
class ConcurrentPgReadCommittedCoordinator {
  readonly committed = new Map<string, ConcurrentRelationRow>();
  private readonly locks = new Map<string, { owner: number; waiters: Array<() => void> }>();
  private nextSessionId = 1;

  async runTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const sessionId = this.nextSessionId++,
      heldLocks = new Set<string>(),
      staged = new Map<string, ConcurrentRelationRow>();
    const releaseLocks = () => {
      for (const lockKey of heldLocks) {
        const entry = this.locks.get(lockKey);
        if (!entry || entry.owner !== sessionId) continue;
        const nextWaiter = entry.waiters.shift();
        if (nextWaiter) {
          entry.owner = -1;
          nextWaiter();
        } else {
          this.locks.delete(lockKey);
        }
      }
      heldLocks.clear();
    };
    const acquireLock = async (lockKey: string): Promise<void> => {
      if (heldLocks.has(lockKey)) return;
      for (;;) {
        const entry = this.locks.get(lockKey);
        if (!entry) {
          this.locks.set(lockKey, { owner: sessionId, waiters: [] });
          heldLocks.add(lockKey);
          return;
        }
        if (entry.owner === -1) {
          entry.owner = sessionId;
          heldLocks.add(lockKey);
          return;
        }
        await new Promise<void>((resolve) => {
          entry.waiters.push(resolve);
        });
        const recheck = this.locks.get(lockKey);
        if (recheck && recheck.owner === -1) {
          recheck.owner = sessionId;
          heldLocks.add(lockKey);
          return;
        }
      }
    };
    const visibleEdges = (): Map<string, ConcurrentRelationRow> => {
      // READ COMMITTED: each statement takes a fresh snapshot of all committed rows + own staged rows.
      const snapshot = new Map(this.committed);
      for (const [id, row] of staged) snapshot.set(id, row);
      return snapshot;
    };
    const client = {
      query: async (sqlText: string, params: unknown[] = []) => {
        const sql = sqlText.replace(/\s+/gu, " ").trim();
        if (sql.startsWith("SELECT pg_advisory_xact_lock(")) {
          const lockKey = `${String(params[0])}:${String(params[1])}`;
          await acquireLock(lockKey);
          return { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
        }
        if (sql.startsWith("WITH RECURSIVE reach(node_ref, path_nodes, path_ids, depth) AS")) {
          const [, , , relationType, relationId, sourceRef, targetRef] = params as [
            string,
            string,
            number,
            RelationCycleEdge["relationType"],
            string,
            string,
            string,
          ];
          const snapshot = visibleEdges();
          const bySource = new Map<string, ConcurrentRelationRow[]>();
          for (const row of snapshot.values()) {
            if (row.relationType !== relationType || row.relationId === relationId) continue;
            const list = bySource.get(row.sourceRef) ?? [];
            list.push(row);
            bySource.set(row.sourceRef, list);
          }
          const queue: Array<{ node: string; nodes: string[]; ids: string[] }> = [
            { node: targetRef, nodes: [sourceRef, targetRef], ids: [relationId] },
          ];
          while (queue.length > 0) {
            const current = queue.shift()!;
            for (const edge of bySource.get(current.node) ?? []) {
              const nextNodes = [...current.nodes, edge.targetRef],
                nextIds = [...current.ids, edge.relationId];
              if (edge.targetRef === sourceRef) {
                return { rows: [{ path_nodes: nextNodes, path_ids: nextIds }], rowCount: 1 };
              }
              if (!current.nodes.includes(edge.targetRef)) {
                queue.push({ node: edge.targetRef, nodes: nextNodes, ids: nextIds });
              }
            }
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith("INSERT INTO ha_relations")) {
          const [, , , , relationId, sourceRef, targetRef, relationType, , workspaceRevision] = params as [
            string,
            string,
            number,
            string[],
            string,
            string,
            string,
            RelationCycleEdge["relationType"],
            string,
            number,
          ];
          staged.set(relationId, {
            relationId,
            sourceRef,
            targetRef,
            relationType,
            direction: "directed",
            state: "active",
            workspaceRevision,
          });
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL in concurrent PG coordinator: ${sql}`);
      },
    } as unknown as PoolClient;

    try {
      const value = await fn(client);
      for (const [id, row] of staged) this.committed.set(id, row);
      return value;
    } finally {
      releaseLocks();
    }
  }

  committedEdges(): readonly RelationCycleEdge[] {
    return [...this.committed.values()];
  }
}

function createBarrier(parties: number): () => Promise<void> {
  let arrived = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= parties) release();
    await gate;
  };
}

test("dual-session concurrent barrier: sharded xact lock closes A->B || B->A Write Skew while unlocked reproduces it", async () => {
  // 1. Positive control (unlocked): both sessions pass WITH RECURSIVE pre-check at the barrier and commit a cycle.
  const unlockedCoordinator = new ConcurrentPgReadCommittedCoordinator(),
    unlockedBarrier = createBarrier(2);
  const runPair = (
    coordinator: ConcurrentPgReadCommittedCoordinator,
    lockMode: PgCycleAdmissionLockMode,
    afterCheckBarrier?: () => Promise<void>,
  ) =>
    Promise.allSettled([
      coordinator.runTransaction((client) =>
        admitPgRelationEdge(
          client,
          SCOPE,
          {
            relationId: "rel_a_to_b",
            sourceRef: "task/A",
            targetRef: "task/B",
            relationType: "depends-on",
            direction: "directed",
            state: "active",
            workspaceRevision: 1,
            occurredAt: "2026-12-09T12:00:00.000Z",
          },
          { lockMode, afterCheckBeforeInsert: afterCheckBarrier },
        ),
      ),
      coordinator.runTransaction((client) =>
        admitPgRelationEdge(
          client,
          SCOPE,
          {
            relationId: "rel_b_to_a",
            sourceRef: "task/B",
            targetRef: "task/A",
            relationType: "depends-on",
            direction: "directed",
            state: "active",
            workspaceRevision: 2,
            occurredAt: "2026-12-09T12:00:01.000Z",
          },
          { lockMode, afterCheckBeforeInsert: afterCheckBarrier },
        ),
      ),
    ]);

  const unlockedResults = await runPair(unlockedCoordinator, "unlocked", unlockedBarrier);
  assert.equal(unlockedResults.filter((r) => r.status === "fulfilled").length, 2, "unlocked control writes both edges");
  const unlockedCycles = findRelationCycleWitnesses(unlockedCoordinator.committedEdges());
  assert.equal(unlockedCycles.length, 1, "unlocked concurrent A->B || B->A MUST create a directed cycle");

  // 2. Production sharded advisory xact lock: both sessions start simultaneously before locking;
  //    exactly 1 commits and the other is serialized, re-reads fresh committed state, and rejects with relation_cycle.
  const lockedCoordinator = new ConcurrentPgReadCommittedCoordinator(),
    startBarrier = createBarrier(2);
  const lockedResults = await Promise.allSettled([
    (async () => {
      await startBarrier();
      return lockedCoordinator.runTransaction((client) =>
        admitPgRelationEdge(client, SCOPE, {
          relationId: "rel_a_to_b",
          sourceRef: "task/A",
          targetRef: "task/B",
          relationType: "depends-on",
          direction: "directed",
          state: "active",
          workspaceRevision: 1,
          occurredAt: "2026-12-09T12:00:00.000Z",
        }),
      );
    })(),
    (async () => {
      await startBarrier();
      return lockedCoordinator.runTransaction((client) =>
        admitPgRelationEdge(client, SCOPE, {
          relationId: "rel_b_to_a",
          sourceRef: "task/B",
          targetRef: "task/A",
          relationType: "depends-on",
          direction: "directed",
          state: "active",
          workspaceRevision: 2,
          occurredAt: "2026-12-09T12:00:01.000Z",
        }),
      );
    })(),
  ]);

  const fulfilled = lockedResults.filter((r) => r.status === "fulfilled");
  const rejected = lockedResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "exactly one concurrent reverse writer commits");
  assert.equal(rejected.length, 1, "the serialized reverse writer is rejected");
  assert.equal((rejected[0]!.reason as { readonly code?: string }).code, "relation_cycle");
  assert.deepEqual(
    findRelationCycleWitnesses(lockedCoordinator.committedEdges()),
    [],
    "committed graph has zero cycles",
  );

  // 3. Cross-domain independence: distinct cycle domains hash to independent sharded lock keys.
  assert.notDeepEqual(
    cycleDomainLockKeys({ ...SCOPE, cycleDomain: "depends-on" }),
    cycleDomainLockKeys({ ...SCOPE, cycleDomain: "supersedes" }),
  );
  assert.notDeepEqual(
    cycleDomainLockKeys({ tenantId: "t1", projectId: "p1", policyEpoch: 1, cycleDomain: "depends-on" }),
    cycleDomainLockKeys({ tenantId: "t2", projectId: "p1", policyEpoch: 1, cycleDomain: "depends-on" }),
  );
});

test("PG ha_task_snapshots strips executions/reviews arrays (O(1) JSONB bytes over 500 executions) and preserves legacy reads", async () => {
  const harness = createInMemoryPgHarness();
  const taskId = "task_long_lived_500";
  const baseLifecycle = lifecycleFixture({
    taskId,
    executionId: "exec_0001",
    reviewId: "rev_0001",
    complete: false,
  }).events;
  const createdEvent = baseLifecycle[0]! as Extract<TaskEventV1, { readonly type: "task_created" }>;
  const startedTemplate = baseLifecycle[1]! as Extract<TaskEventV1, { readonly type: "execution_started" }>;
  const submittedTemplate = baseLifecycle[2]! as Extract<TaskEventV1, { readonly type: "execution_submitted" }>;

  let revision = 1;
  await materializePgProjectionEvent(harness.client, SCOPE, {
    event: { ...createdEvent, workspaceRevision: revision, eventId: `evt-${revision}`, opId: `op-${revision}` },
    sourceRevision: revision,
    sourceHeadRevision: revision,
  });

  const snapshotBytesAt: Record<number, number> = {};
  let unstrippedEquivalentBytesAt500 = 0;
  let cumulativeStrippedBytes = 0;
  let cumulativeUnstrippedBytes = 0;

  for (let i = 1; i <= 500; i += 1) {
    const execId = `exec_${String(i).padStart(4, "0")}`;
    const occurredAt = `2026-12-09T12:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;

    revision += 1;
    const startEvent: Extract<TaskEventV1, { readonly type: "execution_started" }> = {
      ...startedTemplate,
      workspaceRevision: revision,
      eventId: `evt-${revision}`,
      opId: `op-${revision}`,
      occurredAt,
      payload: {
        ...startedTemplate.payload,
        task: { ...startedTemplate.payload.task, status: "active", iteration: i },
        execution: {
          ...startedTemplate.payload.execution,
          executionId: execId,
          iteration: i,
          claimedAt: occurredAt,
        },
        lease: {
          ...startedTemplate.payload.lease,
          executionId: execId,
          version: i,
          acquiredAt: occurredAt,
        },
      },
    };
    const receipt = await materializePgProjectionEvent(harness.client, SCOPE, {
      event: startEvent,
      sourceRevision: revision,
      sourceHeadRevision: revision,
    });

    const storedRow = harness.state.taskSnapshots.get(
      `${SCOPE.tenantId}\0${SCOPE.projectId}\0${SCOPE.policyEpoch}\0${taskId}`,
    )!;
    const strippedBytes = Buffer.byteLength(JSON.stringify(storedRow.snapshot), "utf8");
    const unstrippedBytes = Buffer.byteLength(JSON.stringify(receipt.snapshot), "utf8");
    cumulativeStrippedBytes += strippedBytes;
    cumulativeUnstrippedBytes += unstrippedBytes;

    if (i === 1 || i === 50 || i === 250 || i === 500) {
      snapshotBytesAt[i] = strippedBytes;
      if (i === 500) {
        unstrippedEquivalentBytesAt500 = unstrippedBytes;
      }
    }
  }

  // Submit the 500th execution (without redundant edge history) to verify latest_submission_commit_sha tracking.
  revision += 1;
  const lastCommitSha = `${"500".padStart(40, "a")}`;
  const finalSubmitEvent: Extract<TaskEventV1, { readonly type: "execution_submitted" }> = {
    ...submittedTemplate,
    workspaceRevision: revision,
    eventId: `evt-${revision}`,
    opId: `op-${revision}`,
    occurredAt: "2026-12-09T12:59:59.000Z",
    payload: {
      ...submittedTemplate.payload,
      task: { ...submittedTemplate.payload.task, status: "in_review", iteration: 500 },
      execution: {
        ...submittedTemplate.payload.execution,
        executionId: "exec_0500",
        iteration: 500,
        claimedAt: "2026-12-09T12:08:20.000Z",
        submittedAt: "2026-12-09T12:59:59.000Z",
        submission: {
          ...submittedTemplate.payload.execution.submission!,
          commitSha: lastCommitSha,
        },
      },
    },
  };
  await materializePgProjectionEvent(harness.client, SCOPE, {
    event: finalSubmitEvent,
    sourceRevision: revision,
    sourceHeadRevision: revision,
  });

  const finalRow = harness.state.taskSnapshots.get(
    `${SCOPE.tenantId}\0${SCOPE.projectId}\0${SCOPE.policyEpoch}\0${taskId}`,
  )!;
  assert.deepEqual(finalRow.snapshot.executions, [], "stored ha_task_snapshots.snapshot.executions must be empty");
  assert.deepEqual(finalRow.snapshot.reviews, [], "stored ha_task_snapshots.snapshot.reviews must be empty");
  assert.equal(
    finalRow.latest_submission_commit_sha,
    lastCommitSha,
    "latest_submission_commit_sha tracks the latest cut",
  );

  // Stripped JSONB stays O(1) constant across 1 -> 500 executions, whereas unstripped grows O(N) per write / O(N^2) cumulative.
  assert.ok(
    snapshotBytesAt[500]! - snapshotBytesAt[1]! < 64,
    `Expected O(1) stripped snapshot size, got exec#1=${snapshotBytesAt[1]}B vs exec#500=${snapshotBytesAt[500]}B`,
  );
  assert.ok(
    unstrippedEquivalentBytesAt500 > snapshotBytesAt[500]! * 50,
    `Expected massive bloat elimination: stripped=${snapshotBytesAt[500]}B vs unstripped=${unstrippedEquivalentBytesAt500}B`,
  );
  assert.ok(
    cumulativeUnstrippedBytes > cumulativeStrippedBytes * 40,
    `Expected quadratic cumulative WAL write amplification elimination: stripped=${cumulativeStrippedBytes}B vs unstripped=${cumulativeUnstrippedBytes}B`,
  );
  console.log(
    `[METRIC pg-jsonb-500] exec#1=${snapshotBytesAt[1]}B exec#500_stripped=${snapshotBytesAt[500]}B exec#500_unstripped=${unstrippedEquivalentBytesAt500}B cumulative_stripped=${cumulativeStrippedBytes}B cumulative_unstripped=${cumulativeUnstrippedBytes}B`,
  );

  // Verify authoritative ha_projection_values holds all 500 executions and hydrates identically.
  const projectedExecRows = [...harness.state.projectionValues.values()].filter(
    (r) => r.model === "entity:execution" && r.owner_id === taskId,
  );
  assert.equal(projectedExecRows.length, 500);

  // Legacy Expand-Only compatibility: a pre-upgrade row with embedded executions/reviews and empty subtable reads identically.
  const submittedExecRow = projectedExecRows.find((r) => r.entity_id === "exec_0500")!;
  const legacyExecution = JSON.parse(submittedExecRow.value).value;
  const legacySnapshot = {
    ...(finalRow.snapshot as unknown as Parameters<typeof mergeTaskSnapshotExecutionsAndReviews>[0]),
    executions: [legacyExecution],
    reviews: [],
  };
  const hydratedLegacy = mergeTaskSnapshotExecutionsAndReviews(legacySnapshot, [], []);
  const hydratedStripped = mergeTaskSnapshotExecutionsAndReviews(
    finalRow.snapshot as unknown as Parameters<typeof mergeTaskSnapshotExecutionsAndReviews>[0],
    [legacyExecution],
    [],
  );
  assert.deepEqual(
    hydratedLegacy,
    hydratedStripped,
    "legacy embedded row and new stripped+subtable row must read identically",
  );
  assert.equal(
    latestSubmissionCommitShaFromExecutions(hydratedStripped.executions),
    legacyExecution.submission.commitSha,
  );

  // Verify pgCoreReadQueries.readSnapshot hydrates all 500 executions from ha_projection_values.
  const readPool = {
    connect: async () => ({
      on: () => {},
      removeListener: () => {},
      release: () => {},
      query: async (sqlText: string, params: unknown[] = []) => {
        const sql = sqlText.replace(/\s+/gu, " ").trim();
        if (sql.startsWith("SELECT snapshot FROM ha_task_snapshots")) {
          return { rows: [{ snapshot: finalRow.snapshot }], rowCount: 1 };
        }
        if (sql.includes("FROM ha_relations")) return { rows: [], rowCount: 0 };
        return harness.client.query(sqlText, params);
      },
    }),
  } as unknown as Pool;
  const coreReads = pgCoreReadQueries({ pool: readPool, scope: SCOPE, repoId: "repo-w1" });
  const hydratedFromPg = await coreReads.readSnapshot(taskId);
  assert.ok(hydratedFromPg !== null);
  assert.equal(hydratedFromPg.executions.length, 500);
  assert.equal(hydratedFromPg.executions[0]!.executionId, "exec_0001");
  assert.equal(hydratedFromPg.executions[499]!.executionId, "exec_0500");
});

test("DST (fixed-seed deterministic simulation · dec_DD7DA3AA02A0E81DC41183154E CH3): concurrent write-skew + writer-epoch faults & TLA+ state-space check", async () => {
  const seed = Number(process.env.HARNESS_DST_SEED ?? 0x5711_c4c1);

  async function runSeededDst(runSeed: number) {
    const prng = createSeededPrng(runSeed),
      coordinator = new ConcurrentPgReadCommittedCoordinator(),
      nodes = ["task/n0", "task/n1", "task/n2", "task/n3", "task/n4", "task/n5"] as const,
      domains = ["depends-on", "refines", "supersedes"] as const;
    let currentEpoch = 1,
      revision = 0,
      committedCount = 0,
      cycleRejectedCount = 0,
      staleEpochRejectedCount = 0;
    const digestTrace: string[] = [];

    for (let step = 0; step < 60; step += 1) {
      // Randomly trigger a writer-epoch takeover fault.
      if (prng.bool(0.2)) currentEpoch += 1;
      const domain = domains[prng.int(0, domains.length - 1)]!,
        a = nodes[prng.int(0, nodes.length - 1)]!,
        b = nodes[prng.int(0, nodes.length - 1)]!;
      const waveEpoch = currentEpoch;
      const staleWriter = prng.bool(0.25);
      const w1Epoch = staleWriter ? Math.max(0, waveEpoch - 1) : waveEpoch;
      const w2Epoch = waveEpoch;

      // Launch concurrent reverse pair (a -> b || b -> a) on the same domain.
      const barrier = createBarrier(2);
      const attempt = async (src: string, tgt: string, writerEpoch: number, suffix: string) => {
        await barrier();
        if (writerEpoch < currentEpoch) {
          throw Object.assign(new Error("writer_epoch_stale"), { code: "writer_epoch_stale" });
        }
        const rev = ++revision;
        await coordinator.runTransaction(async (client) => {
          if (writerEpoch < currentEpoch) {
            throw Object.assign(new Error("writer_epoch_stale"), { code: "writer_epoch_stale" });
          }
          await admitPgRelationEdge(client, SCOPE, {
            relationId: `dst_${step}_${suffix}_${src}_${tgt}`,
            sourceRef: src,
            targetRef: tgt,
            relationType: domain,
            direction: "directed",
            state: "active",
            workspaceRevision: rev,
            occurredAt: "2026-12-09T12:00:00.000Z",
          });
        });
      };

      const settled = await Promise.allSettled([attempt(a, b, w1Epoch, "fwd"), attempt(b, a, w2Epoch, "rev")]);
      for (const result of settled) {
        if (result.status === "fulfilled") {
          committedCount += 1;
          digestTrace.push(`ok:${step}`);
        } else {
          const code = (result.reason as { readonly code?: string }).code;
          if (code === "relation_cycle") {
            cycleRejectedCount += 1;
            digestTrace.push(`cyc:${step}`);
          } else if (code === "writer_epoch_stale") {
            staleEpochRejectedCount += 1;
            digestTrace.push(`ep:${step}`);
          } else {
            throw result.reason;
          }
        }
      }
      assert.deepEqual(
        findRelationCycleWitnesses(coordinator.committedEdges()),
        [],
        `DST seed=0x${runSeed.toString(16)} step=${step} introduced a directed cycle`,
      );
    }
    return {
      committedCount,
      cycleRejectedCount,
      staleEpochRejectedCount,
      edgeCount: coordinator.committedEdges().length,
      digestTrace,
    };
  }

  const run1 = await runSeededDst(seed);
  const run2 = await runSeededDst(seed);
  assert.ok(run1.committedCount > 0, "DST must commit valid acyclic edges");
  assert.ok(run1.cycleRejectedCount > 0, "DST must intercept write-skew / cycle attempts");
  assert.ok(run1.staleEpochRejectedCount > 0, "DST must intercept stale writer epochs");
  assert.deepEqual(run1, run2, `DST seed=0x${seed.toString(16)} must be 100% deterministic`);

  // Exact BFS model check mirroring packages/storage/formal/RelationCycleAdmission.tla:
  //   UseShardedLock=true  -> 0 invariant violations across every reachable state
  //   UseShardedLock=false -> minimal Write-Skew counterexample (A->B || B->A)
  type Pc = "idle" | "locked" | "checked" | "committed" | "rejected";
  type ModelState = {
    readonly edges: readonly string[];
    readonly lockOwner: string;
    readonly pc: readonly [Pc, Pc];
  };
  const writerEdges: readonly [readonly [string, string], readonly [string, string]] = [
    ["A", "B"],
    ["B", "A"],
  ];
  const hasCycle = (edges: readonly string[]): boolean => {
    const adj = new Map<string, string[]>();
    for (const e of edges) {
      const [s, t] = e.split("->") as [string, string];
      adj.set(s, [...(adj.get(s) ?? []), t]);
    }
    for (const start of ["A", "B"]) {
      const seen = new Set<string>(),
        stack = [...(adj.get(start) ?? [])];
      while (stack.length > 0) {
        const node = stack.pop()!;
        if (node === start) return true;
        if (seen.has(node)) continue;
        seen.add(node);
        for (const next of adj.get(node) ?? []) stack.push(next);
      }
    }
    return false;
  };
  const canReach = (edges: readonly string[], from: string, to: string): boolean => {
    const adj = new Map<string, string[]>();
    for (const e of edges) {
      const [s, t] = e.split("->") as [string, string];
      adj.set(s, [...(adj.get(s) ?? []), t]);
    }
    const seen = new Set<string>(),
      stack = [from];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node === to) return true;
      if (seen.has(node)) continue;
      seen.add(node);
      for (const next of adj.get(node) ?? []) stack.push(next);
    }
    return false;
  };
  const exploreTlaModel = (useShardedLock: boolean) => {
    const init: ModelState = { edges: [], lockOwner: "none", pc: ["idle", "idle"] };
    const visited = new Set<string>([JSON.stringify(init)]);
    const queue: Array<{ state: ModelState; trace: readonly string[] }> = [{ state: init, trace: [] }];
    while (queue.length > 0) {
      const { state, trace } = queue.shift()!;
      if (hasCycle(state.edges)) return { violated: true, statesExplored: visited.size, counterexample: trace };
      for (const w of [0, 1] as const) {
        const [src, tgt] = writerEdges[w]!;
        const wPc = state.pc[w]!;
        let next: ModelState | null = null,
          action = "";
        if (wPc === "idle") {
          if (!useShardedLock || state.lockOwner === "none") {
            const pc: [Pc, Pc] = [...state.pc];
            pc[w] = "locked";
            next = { edges: state.edges, lockOwner: useShardedLock ? `w${w + 1}` : "none", pc };
            action = `AcquireLock(w${w + 1})`;
          }
        } else if (wPc === "locked") {
          const pc: [Pc, Pc] = [...state.pc];
          const cyclic = src === tgt || canReach(state.edges, tgt, src);
          pc[w] = cyclic ? "rejected" : "checked";
          next = {
            edges: state.edges,
            lockOwner: cyclic && useShardedLock && state.lockOwner === `w${w + 1}` ? "none" : state.lockOwner,
            pc,
          };
          action = `CheckAcyclic(w${w + 1})->${pc[w]}`;
        } else if (wPc === "checked") {
          const pc: [Pc, Pc] = [...state.pc];
          pc[w] = "committed";
          const nextEdges = [...new Set([...state.edges, `${src}->${tgt}`])].sort();
          next = {
            edges: nextEdges,
            lockOwner: useShardedLock && state.lockOwner === `w${w + 1}` ? "none" : state.lockOwner,
            pc,
          };
          action = `CommitEdge(w${w + 1}:${src}->${tgt})`;
        }
        if (next) {
          const key = JSON.stringify(next);
          if (!visited.has(key)) {
            visited.add(key);
            queue.push({ state: next, trace: [...trace, action] });
          }
        }
      }
    }
    return { violated: false, statesExplored: visited.size, counterexample: [] as readonly string[] };
  };

  const lockedModel = exploreTlaModel(true);
  assert.equal(lockedModel.violated, false, "RelationCycleAdmission.cfg must satisfy NoDirectedCycle");
  assert.ok(lockedModel.statesExplored >= 10);

  const unlockedModel = exploreTlaModel(false);
  assert.equal(unlockedModel.violated, true, "RelationCycleAdmission_Counterexample.cfg must trigger Write-Skew cycle");
  assert.ok(unlockedModel.counterexample.some((step) => step.includes("CommitEdge(w1:A->B)")));
  assert.ok(unlockedModel.counterexample.some((step) => step.includes("CommitEdge(w2:B->A)")));
});
