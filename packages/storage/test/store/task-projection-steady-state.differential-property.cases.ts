// Consolidated test case bodies from packages/storage/test/projection-differential-property.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import {
  compileDecisionWrite,
  reduceDecisionDocument,
} from "@harness-anything/kernel/internal/domain/decision-event-document.ts";
import type { CanonicalEventV1 } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { compileFactWrite, compileFactArchiveWrite } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import {
  compileRelationCreatedEvent,
  compileRelationRetiredEvent,
} from "@harness-anything/kernel/internal/domain/relation-event.ts";
import { checkProperty } from "../../../kernel/test/property-runner.ts";
import { materializePgProjectionEvent, rebuildPgProjection } from "../../src/pg/pg-task-event-materialize.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { makeTaskProjection, type TaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { pgRuntimeFixture } from "../postgres/pg-runtime.fixture.ts";
import { seedScopeLedger, snapshotAuditTables } from "../postgres/pg-rebuild-optimization-parity.fixture.ts";
import { withTempStore } from "./helpers.ts";
import { actor, accepted, fact, proposal, relation } from "./relation-graph-projection.fixtures.ts";
import { memoryEventStore, reviewEvents } from "./task-owned-entity-projection.fixtures.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createProjectionDifferentialPropertyCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  let case2!: Wave15CaseFn;

  const file = "packages/storage/test/projection-differential-property.test.ts";
  const streams = ["a", "a", "b", "b", "fact", "decision", "relation"] as const;
  const scenario = fc.record({
    order: fc.shuffledSubarray([...streams, ...streams], { minLength: 8 }),
    batch: fc.integer({ min: 1, max: 5 }),
    reviewId: fc.constantFrom("review-second", "review-shared"),
  });
  type Scenario = typeof scenario extends fc.Arbitrary<infer Value> ? Value : never;

  // Each stream advances in causal order. Only the two endpoints must precede the shuffle.
  function ledger({ order, reviewId }: Scenario) {
    const tasks = reviewEvents(reviewId),
      queues = { a: tasks.slice(1, 5), b: tasks.slice(6) };
    const events: CanonicalEventV1[] = [],
      blobs = new Map<string, Uint8Array>();
    function append(bundle: { event: CanonicalEventV1; blobs?: readonly { sha256: string; body: string }[] }) {
      events.push(bundle.event);
      for (const blob of bundle.blobs ?? []) blobs.set(blob.sha256, Buffer.from(blob.body));
    }
    function task(raw: CanonicalEventV1) {
      const revision = events.length + 1;
      append({ event: { ...raw, workspaceRevision: revision, eventId: `event-${revision}`, opId: `op-${revision}` } });
    }
    task(tasks[0]!);
    task(tasks[5]!);
    let observation: ReturnType<typeof compileFactWrite> | undefined;
    let decision: ReturnType<typeof compileDecisionWrite> | undefined;
    let edge: ReturnType<typeof compileRelationCreatedEvent> | undefined;
    for (const stream of order) {
      const revision = events.length + 1;
      if (stream === "a" || stream === "b") task(queues[stream].shift()!);
      else if (stream === "fact") {
        const draft = { ...fact(revision), taskId: "task-first" };
        if (!observation) {
          observation = compileFactWrite({ event: draft });
          append(observation);
        } else
          append(
            compileFactArchiveWrite({
              event: {
                ...draft,
                type: "fact_archived",
                payload: { ...draft.payload, archiveReason: "Observation closed" },
              },
              retiredDocumentSha256: observation.event.payload.factsDocumentClaim!.sha256,
            }),
          );
      } else if (stream === "decision") {
        const id = "dec_DIFFERENTIAL";
        const draft = decision ? accepted(revision, id) : proposal(revision, id);
        const write: ReturnType<typeof compileDecisionWrite> = compileDecisionWrite({
          event:
            draft.type === "decision_proposed"
              ? { ...draft, payload: { ...draft.payload, provenance: fact(revision).payload.provenance } }
              : draft,
          currentDecision: decision ? reduceDecisionDocument(null, decision.event) : null,
          currentDocument: decision
            ? { blobSha256: decision.event.payload.decisionDocumentClaim.sha256, body: decision.body }
            : null,
          currentRelations: [],
          decisionReviewRequirement: "off",
        });
        decision = write;
        append(write);
      } else {
        const stamp = {
          workspaceRevision: revision,
          actor,
          source: "local" as const,
          occurredAt: "2026-08-14T00:00:00.000Z",
          opId: `op-${revision}`,
        };
        if (!edge) {
          const { strength: _, ...record } = relation({
            source: "task/task-first",
            target: "task/task-second",
            type: "relates",
          });
          edge = compileRelationCreatedEvent({ ...stamp, record: { ...record, targetObservedVersion: 2 } });
          append({ event: edge });
        } else
          append({ event: compileRelationRetiredEvent({ ...stamp, relationId: edge.relationId, reason: "Closed" }) });
      }
    }
    return { events, blobs };
  }

  function compareSqlite(
    { events, blobs }: ReturnType<typeof ledger>,
    { batch, probe }: { batch?: number; probe?: typeof checkCorruption },
  ) {
    return withTempStore((rootDir) => {
      // catchUp honors the small online batch size. rebuild discards the database
      // and uses the bulk loader with deferred indexes and triggers.
      const projection = makeTaskProjection({
        rootDir,
        eventStore: memoryEventStore(events, blobs),
        ...(batch === undefined ? {} : { catchUpLimit: batch }),
        ephemeral: true,
      });
      try {
        const incremental = projection.catchUp();
        assert.equal(incremental.watermark, events.length);
        if (batch !== undefined) assert.ok(incremental.metrics.maxBatchItems <= batch);
        const snapshots = () => ["task-first", "task-second"].map((id) => projection.read(id).snapshot);
        const live = snapshots();
        const digest = projection.readStateDigest();
        assert.ok(digest);
        const receipt = projection.rebuild();
        assert.equal(receipt.watermark, events.length);
        assert.equal(receipt.metrics.reducedItems, events.length);
        assert.equal(receipt.stateDigest, digest, "SQLite incremental projection drift");
        assert.equal(projection.readStateDigest(), digest);
        assert.deepEqual(snapshots(), live);
        probe?.(projection, digest);
        return live;
      } finally {
        projection.close();
      }
    });
  }

  // Reuse the verified cold database. Each shrink writes an absolute offset from
  // the same original row, so the previous failing attempt cannot bias the next.
  function checkCorruption(projection: TaskProjection, digest: string) {
    const db = new DatabaseSync(projection.path);
    try {
      const row = db.prepare("SELECT workspace_revision FROM task_snapshot WHERE task_id = 'task-first'").get();
      const revision = Number(row!.workspace_revision);
      const update = db.prepare("UPDATE task_snapshot SET workspace_revision = ? WHERE task_id = 'task-first'");
      const result = fc.check(
        fc.property(fc.integer({ min: 1, max: 20 }), (offset) => {
          assert.equal(update.run(revision + offset).changes, 1);
          assert.equal(projection.readStateDigest(), digest, "SQLite incremental projection drift");
        }),
        { seed: 20261212, examples: [[2]] },
      );
      assert.equal(result.failed, true);
      assert.match(result.error!, /SQLite incremental projection drift/u);
      assert.ok(result.numShrinks > 0);
      assert.deepEqual(result.counterexample, [1]);
    } finally {
      db.close();
    }
  }

  case0 = () => {
    const [first, second] = compareSqlite(
      { events: reviewEvents("review-second"), blobs: new Map() },
      { probe: checkCorruption },
    );
    assert.deepEqual(
      first!.reviews.map((row) => row.reviewId),
      ["review-shared"],
    );
    assert.deepEqual(
      second!.reviews.map((row) => row.reviewId),
      ["review-second"],
    );
  };

  case1 = async () => {
    await checkProperty(
      file,
      2,
      fc.property(scenario, (input) => {
        compareSqlite(ledger(input), { batch: input.batch });
      }),
    );
  };

  case2 = async () => {
    const fixture = await pgRuntimeFixture();
    let sample = 0;
    try {
      await checkProperty(
        file,
        2,
        fc.asyncProperty(scenario, async (input) => {
          const { events, blobs } = ledger(input),
            head = events.length,
            readContentBlob = (sha: string) => blobs.get(sha) ?? null;
          const snapshot = async (mode: "live" | "cold") => {
            const scope = { tenantId: `property-${++sample}`, projectId: "test", policyEpoch: 0, readers: [] };
            return withPostgresTransaction(
              fixture.adminPool,
              async (client) => {
                await seedScopeLedger(client, scope, "property", events, blobs);
                if (mode === "live") {
                  for (const event of events)
                    await materializePgProjectionEvent(client, scope, {
                      event,
                      sourceRevision: event.workspaceRevision,
                      sourceHeadRevision: head,
                      readContentBlob,
                    });
                } else await rebuildPgProjection(client, scope, { events, sourceRevision: head, readContentBlob });
                return snapshotAuditTables(client, scope);
              },
              scope,
            );
          };
          const live = await snapshot("live");
          assert.equal(live.tables.ha_task_snapshots!.length, 2);
          assert.deepEqual(await snapshot("cold"), live);
        }),
      );
    } finally {
      await fixture.pool.end();
      await fixture.close();
    }
  };

  return { case0, case1, case2 };
}
