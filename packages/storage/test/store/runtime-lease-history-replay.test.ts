// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { makeTaskEventStore, makeTaskProjection } from "../../src/index.ts";
import {
  applyTransition,
  type CanonicalEventV1,
  compileTaskProgress,
  normalizeTaskLifecycleCommand,
  parseCanonicalEvent,
  REPLAY_TASK_GRAPH,
  type TaskBootstrapBlob,
  type TaskBootstrapEventV1,
  taskBootstrapWritePlan,
  type TaskEventV1,
  taskLifecycleWritePlan,
} from "@harness-anything/kernel";
import { sha256Text, stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { emptyTaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { canonicalEventWritePlan, type CanonicalWriteBundle } from "../../src/store/task-event-store.ts";
import { withDatabase } from "../../src/projection/rebuildable-task-projection-database.ts";
import {
  EVENT_INDEX_INSERT_SQL,
  eventIndexInsertParams,
  extractEventIndexRow,
  hydrateDocumentRow,
} from "../../src/projection/rebuildable-task-projection-sql.ts";
import { projectProgress } from "../../src/projection/rebuildable-task-projection-write-model.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { DatabaseSync } from "node:sqlite";
import { twoRoundLifecycleEvents } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { withTempStore, withTempStoreAsync } from "./helpers.ts";
import { applyDecision, projectionFixture, proposal } from "./relation-graph-projection.fixtures.ts";
import {
  assertRuntimeDispatchKeyIndexReady,
  ensureRuntimeMemberIndex,
} from "../../src/projection/runtime-member-index.ts";
import { REPOSITORY_READ_TABLES_SQL } from "../../src/projection/projection-tables.ts";
import { initRepo } from "./task-event-store.fixtures.ts";
import { isRetiredPeopleEvent } from "@harness-anything/kernel/internal/domain/people-event.ts";
import {
  normalizePersistedCanonicalEvent,
  type PersistedCanonicalEventV1,
  serializeCanonicalEvent,
  serializeCanonicalEventUnchecked,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import type { EventStreamPort } from "@harness-anything/kernel/internal/ports/task-projection-source.ts";

const actor = {
    principal: { personId: "person-progress" },
    executor: { kind: "agent", id: "codex" },
  } as const,
  source = "local" as const,
  packagePath = "tasks/task-progress-progress";

test("historically accepted delegated progress remains replayable", async () => {
  const rootDir = workspace(),
    { store, projection, start } = bootstrapAndStart(rootDir);
  try {
    const runtimeActor = {
      principal: actor.principal,
      executor: { kind: "agent", id: "runtime-session:runtime-progress" },
    } as const;
    const runtimeBinding = {
      runtimeSessionId: "runtime-progress",
      taskId: start.taskId,
      executionId: start.payload.lease.executionId,
    };
    // Construct the already-accepted event shape. The persisted lease remains coordinator-held,
    // as accepted before command admission required the runtime to hold the lease itself.
    const compiled = compileTaskProgress({
      ...domainFixture(),
      actor: runtimeActor,
      activeLease: { ...start.payload.lease, actor: runtimeActor },
      runtimeBinding,
    });
    withDatabase(
      projection.path,
      () => store.readHead(),
      (db) => {
        db.prepare("INSERT INTO runtime_session(runtime_session_id,workspace_revision,value_json) VALUES (?,?,?)").run(
          runtimeBinding.runtimeSessionId,
          2,
          JSON.stringify({ runtimeSessionId: runtimeBinding.runtimeSessionId, taskBindings: [runtimeBinding] }),
        );
        const readBlob = (sha: string) => {
          const blob = compiled.blobs.find((entry) => entry.sha256 === sha);
          return blob ? new TextEncoder().encode(blob.body) : null;
        };
        const replay = (event: typeof compiled.event) => projectProgress(db, event, JSON.stringify(event), readBlob);
        assert.deepEqual(parseCanonicalEvent(`${stableStringify(compiled.event)}\n`), compiled.event);
        assert.throws(
          () =>
            parseCanonicalEvent(
              JSON.stringify({
                ...compiled.event,
                actor,
              }),
            ),
          /invalid/u,
          "runtime actor must still match the event runtime identity",
        );
        for (const payload of [
          { ...compiled.event.payload, executionId: "missing-execution" },
          { ...compiled.event.payload, taskId: "missing-task" },
          { ...compiled.event.payload, runtimeSessionId: "missing-runtime" },
          {
            ...compiled.event.payload,
            resultDocumentClaim: {
              ...compiled.event.payload.resultDocumentClaim,
              path: "tasks/task-progress-other/progress.md",
            },
          },
        ])
          assert.throws(() => replay({ ...compiled.event, payload }), /mismatch/u);
        assert.throws(
          () =>
            replay({
              ...compiled.event,
              payload: {
                ...compiled.event.payload,
                baseDocumentSha256: "a".repeat(64),
              },
            }),
          /base or blob mismatch/u,
        );
        assert.throws(
          () => projectProgress(db, compiled.event, JSON.stringify(compiled.event), () => null),
          /base or blob mismatch/u,
        );
        assert.throws(
          () => projectProgress(db, compiled.event, JSON.stringify(compiled.event), () => new Uint8Array(1)),
          /base or blob mismatch/u,
        );
        assert.doesNotThrow(() => replay(compiled.event));
        const document = db.prepare("SELECT value_json FROM document WHERE path = ?").get(compiled.path);
        const projected = JSON.parse(String(document?.value_json)) as Record<string, unknown>;
        assert.equal(projected.body, undefined);
        assert.equal(projected.blobSha256, compiled.event.payload.resultDocumentClaim.sha256);
        assert.equal(hydrateDocumentRow(String(document?.value_json), readBlob).body, compiled.body);
        assert.equal(db.prepare("SELECT COUNT(*) AS count FROM task_progress").get()?.count, 1);
      },
    );
  } finally {
    projection.close();
    await store.drain();
    removeTempRepository(rootDir);
  }
});
function bootstrapAndStart(rootDir: string) {
  const store = makeTaskEventStore({ repoId: "progress", rootDir }),
    projection = makeTaskProjection({ rootDir, eventStore: store }),
    { event, blobs } = bootstrap();
  store.append({ event, plan: taskBootstrapWritePlan(event), blobs });
  projection.apply(event, taskBootstrapWritePlan(event));
  const snapshot = {
      ...emptyTaskLifecycleSnapshot(1),
      task: event.payload.task,
    },
    command = {
      ...normalizeTaskLifecycleCommand(
        { workspaceId: "progress", actor, source, expectedRevision: 1 },
        {
          type: "StartExecution",
          taskId: event.taskId,
          executionId: "execution-progress",
        },
      ),
      eventId: "event-start",
      workspaceRevision: 2,
      occurredAt: "2026-08-13T00:01:00.000Z",
    },
    start = applyTransition(snapshot, command, {
      actorBinding: actor,
      deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
      reservation: {
        taskId: event.taskId,
        executionId: "execution-progress",
        expiresAt: "2026-08-13T01:00:00.000Z",
        ttlMs: 1_800_000,
        previousHolder: null,
        reason: "initial_claim",
        version: 0,
      },
    }).event;
  store.append(taskBundle(start));
  projection.apply(start);
  return {
    store,
    projection,
    start: start as Extract<TaskEventV1, { readonly type: "execution_started" }>,
  };
}
function bootstrap(): {
  readonly event: TaskBootstrapEventV1;
  readonly blobs: readonly TaskBootstrapBlob[];
} {
  const snapshot = { schema: "preset-snapshot/v1", id: "progress" },
    digest = `sha256:${sha256Text(stableStringify(snapshot))}` as const,
    snapshotBody = `${stableStringify({ ...snapshot, digest })}\n`,
    snapshotSha = sha256Text(snapshotBody),
    planBody = "# Plan\n",
    planSha = sha256Text(planBody),
    event: TaskBootstrapEventV1 = {
      schema: "task-bootstrap-event/v1",
      eventId: "event-bootstrap",
      workspaceRevision: 1,
      opId: "op-bootstrap",
      taskId: "task-progress",
      type: "task_bootstrapped",
      actor,
      source,
      occurredAt: "2026-08-13T00:00:00.000Z",
      payload: {
        task: {
          schema: "task/v2",
          taskId: "task-progress",
          title: "Progress",
          taskClass: "standard",
          status: "planned",
          graph: REPLAY_TASK_GRAPH,
          currentNode: "implementation",
          iteration: 0,
          createdBy: actor,
          completionGateIds: [],
          presetSnapshotDigest: digest,
          pinned: false,
        },
        presetSnapshotClaim: {
          digest,
          sha256: snapshotSha,
          size: Buffer.byteLength(snapshotBody),
          mediaType: "application/json",
        },
        initialDocumentClaims: [
          {
            path: `${packagePath}/task_plan.md`,
            sha256: planSha,
            size: Buffer.byteLength(planBody),
            mediaType: "text/markdown",
            owner: "doc-sync",
            policyId: "markdown-body-replaceable/v1",
          },
        ],
      },
    };
  return {
    event,
    blobs: [
      { ...event.payload.presetSnapshotClaim, body: snapshotBody },
      { ...event.payload.initialDocumentClaims[0]!, body: planBody },
    ],
  };
}
function domainFixture() {
  return {
    taskId: "task-progress",
    executionId: "execution-progress",
    packagePath,
    text: "Exact progress text.",
    evidence: [{ type: "commit", path: "reports/result.txt", summary: "verified" }],
    expectedBaseSha256: null,
    currentDocument: null,
    activeLease: {
      schema: "lease/v1",
      taskId: "task-progress",
      executionId: "execution-progress",
      actor,
      source,
      phase: "held",
      expiresAt: "2026-08-13T01:00:00.000Z",
      ttlMs: 1_800_000,
      version: 0,
    } as const,
    startRecoveryAvailable: true,
    actor,
    source,
    eventId: "event-progress",
    opId: "op-progress",
    workspaceRevision: 3,
    occurredAt: "2026-08-13T00:02:00.000Z",
  };
}
function taskBundle(event: TaskEventV1): CanonicalWriteBundle {
  return { event, plan: taskLifecycleWritePlan(event), blobs: [] };
}
function workspace(): string {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-progress-"));
  git(rootDir, "init", "-q");
  git(rootDir, "config", "user.name", "Progress Test");
  git(rootDir, "config", "user.email", "progress@example.invalid");
  git(rootDir, "commit", "--allow-empty", "-qm", "base");
  return rootDir;
}
function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
  }).trim();
}

describe("lease-latest-interval", () => {
  // Consolidated from packages/storage/test/store/lease-latest-interval.integration.test.ts

  const taskId = "task-two-round";

  /** Marker publication and execution-read checks ask only for the current acquisition. A second
   * round must not make that read walk the first round's interval, and the answer must stay the
   * newest row. */
  test("latest acquisition seeks one indexed row after the task is re-entered", async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" }),
        { events } = twoRoundLifecycleEvents();
      for (const event of events) {
        eventStore.append(taskBundle(event));
        projection.apply(event);
      }
      try {
        const history = projection.readLeaseIntervals(taskId);
        assert.equal(history.length, 2, "the fixture must accumulate two acquisitions");
        const latest = projection.readLatestLeaseInterval(taskId);
        assert.equal(latest?.executionId, "execution-round-two");
        assert.deepEqual(latest, history.at(-1));
        const submittedExecutionLatest = projection.readLatestLeaseIntervalForExecution(taskId, "execution-round-one");
        assert.equal(submittedExecutionLatest?.executionId, "execution-round-one");
        assert.deepEqual(
          submittedExecutionLatest,
          history.find((interval) => interval.executionId === "execution-round-one"),
          "a later task round must not change the submitted execution's placement lease",
        );
        assert.equal(projection.readLatestLeaseIntervalForExecution(taskId, "execution-missing"), null);
        assert.equal(projection.readLatestLeaseInterval("task-missing"), null);

        const db = new DatabaseSync(projection.path);
        try {
          const plan = db
            .prepare(
              "EXPLAIN QUERY PLAN SELECT * FROM lease_interval WHERE task_id = ? ORDER BY acquired_revision DESC LIMIT 1",
            )
            .all(taskId)
            .map((row) => String((row as { readonly detail: string }).detail))
            .join("\n");
          assert.match(plan, /lease_interval_task_acquisition/u, plan);
          assert.doesNotMatch(plan, /TEMP B-TREE/u, plan);
          const executionPlan = db
            .prepare(
              "EXPLAIN QUERY PLAN SELECT * FROM lease_interval WHERE task_id = ? AND execution_id = ? ORDER BY acquired_revision DESC LIMIT 1",
            )
            .all(taskId, "execution-round-one")
            .map((row) => String((row as { readonly detail: string }).detail))
            .join("\n");
          assert.match(executionPlan, /sqlite_autoindex_lease_interval_1/u, executionPlan);
          assert.doesNotMatch(executionPlan, /TEMP B-TREE/u, executionPlan);
        } finally {
          db.close();
        }
      } finally {
        projection.close();
      }
    });
  });

  function taskBundle(event: TaskEventV1): CanonicalWriteBundle {
    return { event, plan: taskLifecycleWritePlan(event), blobs: [] };
  }
  function initRepo(rootDir: string): void {
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "Projection Test");
    git(rootDir, "config", "user.email", "projection-test@example.invalid");
    git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "fixture base");
  }
  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
});

describe("runtime-member-index", () => {
  // Consolidated from packages/storage/test/store/runtime-member-index.integration.test.ts

  test("SQLite task point reads remain indexed through the member expansion", (t) => {
    const db = new DatabaseSync(":memory:"),
      plans: Record<string, unknown> = {},
      explain = () => db.prepare("EXPLAIN QUERY PLAN SELECT task_id FROM event_index WHERE task_id=?").all("task");
    try {
      db.exec(REPOSITORY_READ_TABLES_SQL);
      plans.before = explain();
      ensureRuntimeMemberIndex(db);
      plans.afterExpansion = explain();
      t.diagnostic(`SQLITE_TASK_POINT_PLANS ${JSON.stringify(plans)}`);
      for (const plan of Object.values(plans) as { detail: string }[][]) {
        assert.ok(plan.some(({ detail }) => /SEARCH event_index .*\(task_id=\?\)/u.test(detail)));
        assert.ok(plan.every(({ detail }) => !/SCAN event_index/u.test(detail)));
      }
    } finally {
      db.close();
    }
  });

  test("SQLite dispatch key scalar extraction handles both historical and current spellings", (t) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(REPOSITORY_READ_TABLES_SQL);
      const insert = db.prepare(EVENT_INDEX_INSERT_SQL),
        insertEvent = (event: Readonly<Record<string, unknown>>) => {
          const raw = JSON.stringify(event);
          insert.run(
            ...eventIndexInsertParams(
              extractEventIndexRow({
                opId: String(event.opId),
                workspaceRevision: Number(event.workspaceRevision),
                taskId: typeof event.taskId === "string" ? event.taskId : null,
                eventJson: raw,
                parsedEvent: event,
                runtimeSessionPresent: null,
              }),
            ),
          );
        };
      insertEvent({
        schema: "agent-runtime-event/v1",
        type: "runtime_dispatch_requested",
        opId: "old",
        workspaceRevision: 1,
        payload: { dispatchId: "dispatch-old", idempotencyKey: "key-old" },
      });
      insertEvent({
        schema: "agent-runtime-event/v1",
        type: "runtime_dispatch_requested",
        opId: "new",
        workspaceRevision: 2,
        payload: { dispatchId: "dispatch-new", dispatchKey: "key-new" },
      });
      insertEvent({
        schema: "task-event/v1",
        type: "task_created",
        opId: "task",
        workspaceRevision: 3,
        payload: {},
      });
      const progress: { applied: number; total: number }[] = [];
      ensureRuntimeMemberIndex(db, (entry) => progress.push(entry));
      assert.deepEqual(
        db
          .prepare("SELECT op_id,dispatch_key FROM event_index ORDER BY workspace_revision")
          .all()
          .map((row) => ({ opId: String(row.op_id), dispatchKey: String(row.dispatch_key) })),
        [
          { opId: "old", dispatchKey: "key-old" },
          { opId: "new", dispatchKey: "key-new" },
          { opId: "task", dispatchKey: "" },
        ],
      );
      assert.deepEqual(progress, [{ applied: 3, total: 3 }]);
      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT workspace_revision FROM event_index WHERE event_schema = 'agent-runtime-event/v1' AND event_type = 'runtime_dispatch_requested' AND dispatch_key = ? ORDER BY workspace_revision LIMIT 1",
        )
        .all("key-old") as readonly { readonly detail: string }[];
      t.diagnostic(`SQLITE_DISPATCH_KEY_PLAN ${JSON.stringify(plan)}`);
      assert.match(
        plan.map(({ detail }) => detail).join("\n"),
        /SEARCH event_index USING (?:COVERING )?INDEX event_index_runtime_dispatch_key/u,
      );
      assert.doesNotThrow(() => assertRuntimeDispatchKeyIndexReady(db));
      insertEvent({
        schema: "agent-runtime-event/v1",
        type: "runtime_dispatch_requested",
        opId: "after",
        workspaceRevision: 4,
        payload: { dispatchId: "dispatch-after", idempotencyKey: "key-after" },
      });
      assert.equal(
        db.prepare("SELECT dispatch_key FROM event_index WHERE op_id='after'").all()[0]!.dispatch_key,
        "key-after",
      );
      db.exec("UPDATE event_index SET dispatch_key=NULL WHERE op_id='old'");
      assert.throws(() => assertRuntimeDispatchKeyIndexReady(db), { code: "projection_pending" });
    } finally {
      db.close();
    }
  });

  test("SQLite member reads skip duplicate and orphan dispatch history", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      const fixture = projectionFixture(rootDir);
      applyDecision(fixture, proposal(1, "dec_MEMBER_INDEX"));
      const { projection } = fixture,
        db = new DatabaseSync(projection.path);
      try {
        const insert = db.prepare(EVENT_INDEX_INSERT_SQL);
        db.exec("BEGIN");
        for (let n = 1; n <= 100002; n++) {
          const event = {
            schema: "agent-runtime-event/v1",
            type: "runtime_dispatch_requested",
            workspaceRevision: n + 1,
            eventId: `dispatch-${n}`,
            opId: `dispatch-${n}`,
            actor: { principal: { personId: "test" }, executor: null },
            source: "local",
            occurredAt: "2026-11-04",
            payload: {
              dispatchId: `dispatch-${String(n).padStart(6, "0")}`,
              runtimeSessionId: n <= 50000 ? `orphan-${n}` : n === 100002 ? "session-b" : "session-a",
              agentId: "agent-target",
              squadId: "squad-target",
              startedAt: "2026-11-04",
              dispatchKey: `key-${n}`,
            },
          };
          fixture.events.set(n + 1, event as unknown as CanonicalEventV1);
          insert.run(
            ...eventIndexInsertParams(
              extractEventIndexRow({
                opId: event.opId,
                workspaceRevision: event.workspaceRevision,
                taskId: null,
                eventJson: JSON.stringify(event),
                parsedEvent: event,
                runtimeSessionPresent: null,
              }),
            ),
          );
        }
        for (const id of ["session-a", "session-b"])
          db.prepare("INSERT INTO runtime_session(runtime_session_id,workspace_revision,value_json) VALUES(?,1,?)").run(
            id,
            JSON.stringify({ runtimeSessionId: id, taskBindings: [] }),
          );
        db.exec("COMMIT; ANALYZE");
        const queries: { sql: string; plan: { detail: string }[] }[] = [],
          prepare = DatabaseSync.prototype.prepare;
        const guard = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
          if (!/FROM event_index/u.test(sql)) return Reflect.apply(prepare, this, [sql]);
          const plan = Reflect.apply(prepare, this, [`EXPLAIN QUERY PLAN ${sql}`]),
            statement = Reflect.apply(prepare, this, [sql]);
          return new Proxy(statement, {
            get(target, key) {
              if (key === "all")
                return (...values: unknown[]) => {
                  queries.push({ sql, plan: Reflect.apply(plan.all, plan, values) });
                  return Reflect.apply(target.all, target, values);
                };
              const value: unknown = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        });
        try {
          for (const member of [{ agentId: "agent-target" }, { squadId: "squad-target" }]) {
            const page = projection.readRuntimeDispatchesByMember({ ...member, limit: 1 });
            assert.equal(page.rows.length, 1);
            assert.equal(page.truncated, true);
            assert.deepEqual(
              page.sessions.map((row) => row.runtimeSessionId),
              ["session-a", "session-b"],
            );
          }
          t.diagnostic(`SQLITE_MEMBER_PLANS ${JSON.stringify(queries)}`);
          assert.ok(queries.length >= 4);
          for (const query of queries) {
            assert.ok(
              query.plan.every(
                ({ detail }) =>
                  !/\bSCAN d\b/u.test(detail) &&
                  (!/\bSCAN event_index\b/u.test(detail) ||
                    /USING INDEX event_index_runtime_member_pending/u.test(detail)) &&
                  !/CO-ROUTINE \(subquery/u.test(detail) &&
                  (query.sql.startsWith("WITH RECURSIVE") || !/USE TEMP B-TREE/u.test(detail)),
              ),
              `member read scans/sorts historical dispatches: ${JSON.stringify(query)}`,
            );
            if (query.sql.startsWith("WITH RECURSIVE"))
              assert.ok(
                query.plan.some(({ detail }) => /SEARCH d .*\((?:workspace_revision|rowid)=\?/u.test(detail)),
                `selected dispatch revisions must use point lookups: ${JSON.stringify(query)}`,
              );
          }
        } finally {
          guard.mock.restore();
        }
        db.exec("UPDATE event_index SET runtime_session_present=NULL");
        assert.throws(() => projection.readRuntimeDispatchesByMember({ agentId: "agent-target", limit: 1 }), {
          code: "projection_pending",
        });
        const progress: number[] = [];
        ensureRuntimeMemberIndex(db, ({ applied }) => progress.push(applied));
        assert.equal(progress.at(-1), 100003);
        assert.ok(progress.every((n, i) => n - (progress[i - 1] ?? 0) <= 64));
        const read = () =>
          projection
            .readRuntimeDispatchesByMember({ agentId: "agent-target", limit: 1 })
            .sessions.map((row) => row.runtimeSessionId);
        assert.deepEqual(read(), ["session-a", "session-b"]);
        db.prepare("INSERT INTO runtime_session(runtime_session_id,workspace_revision,value_json) VALUES(?,1,?)").run(
          "orphan-1",
          JSON.stringify({ runtimeSessionId: "orphan-1", taskBindings: [] }),
        );
        assert.deepEqual(read(), ["orphan-1", "session-a", "session-b"]);
        db.prepare("DELETE FROM runtime_session WHERE runtime_session_id=?").run("orphan-1");
        assert.deepEqual(read(), ["session-a", "session-b"]);
        ensureRuntimeMemberIndex(db, () => assert.fail("ready expansion visited historical rows"));
      } finally {
        db.close();
        projection.close();
      }
    });
  });

  test("SQLite dispatch scope retains the matching rows beyond the 12 and 500 unscoped windows", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const fixture = projectionFixture(rootDir);
      applyDecision(fixture, proposal(1, "dec_MEMBER_SCOPE"));
      const { projection } = fixture;
      const db = new DatabaseSync(projection.path);
      try {
        const insert = db.prepare(EVENT_INDEX_INSERT_SQL);
        const write = (revision: number, type: string, personId: string, source: unknown, payload: object) => {
          const id = `scope-${revision}`;
          const event = {
            schema: "agent-runtime-event/v1",
            type,
            workspaceRevision: revision,
            eventId: id,
            opId: id,
            actor: { principal: { personId }, executor: null },
            source,
            occurredAt: "2026-11-17T00:00:00Z",
            payload,
          };
          fixture.events.set(revision, event as unknown as CanonicalEventV1);
          insert.run(
            ...eventIndexInsertParams(
              extractEventIndexRow({
                opId: id,
                workspaceRevision: revision,
                taskId: null,
                eventJson: JSON.stringify(event),
                parsedEvent: event,
                runtimeSessionPresent: null,
              }),
            ),
          );
        };
        const ids = ["alice-old", "alice-older", "bob"];
        db.exec("BEGIN");
        for (const id of ids) {
          db.prepare("INSERT INTO runtime_session(runtime_session_id,workspace_revision,value_json) VALUES(?,1,?)").run(
            id,
            JSON.stringify({ runtimeSessionId: id, taskBindings: [] }),
          );
        }
        write(
          2,
          "runtime_session_started",
          "person-alice",
          { kind: "node", nodeId: "edge-a" },
          { runtimeSessionId: "source-session" },
        );
        for (let i = 0; i < 507; i++) {
          const requestedByAlice = i < 2 || i === 506;
          write(
            i + 3,
            "runtime_dispatch_requested",
            requestedByAlice ? "person-alice" : "person-bob",
            i < 2 ? "runtime-session/source-session" : "local",
            {
              dispatchId: `dispatch-${String(i).padStart(3, "0")}`,
              agentId: "shared-agent",
              squadId: "shared-squad",
              runtimeSessionId: ids[i < 2 ? i : 2],
              startedAt: i < 2 ? "2026-11-17T00:00:00Z" : "2026-11-18T00:00:00Z",
            },
          );
        }
        db.exec("COMMIT");
        for (const [member, limit] of [
          [{ agentId: "shared-agent" }, 12],
          [{ squadId: "shared-squad" }, 500],
        ] as const) {
          const result = projection.readRuntimeDispatchesByMember({
            ...member,
            personId: "person-alice",
            nodeId: "edge-a",
            limit,
          });
          assert.deepEqual(
            result.rows.map(({ payload }) => payload.dispatchId),
            ["dispatch-001", "dispatch-000"],
          );
          assert.deepEqual(
            result.sessions.map(({ runtimeSessionId }) => runtimeSessionId),
            ["alice-old", "alice-older"],
          );
          assert.equal(result.truncated, false);
          const first = projection.readRuntimeDispatchesByMember({
            ...member,
            personId: "person-alice",
            nodeId: "edge-a",
            limit: 1,
          });
          assert.equal(first.truncated, true);
          assert.equal(first.rows.length, 1);
          assert.equal(first.sessions.length, 2);
        }
      } finally {
        db.close();
        projection.close();
      }
    });
  });
});

describe("runtime-session-page", () => {
  // Consolidated from packages/storage/test/store/runtime-session-page.integration.test.ts

  test("SQLite runtime pages seek past history, peek once, and retain opt-in exact counts", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      const fixture = projectionFixture(rootDir);
      applyDecision(fixture, proposal(1, "dec_SESSION_PAGES"));
      const { projection } = fixture,
        db = new DatabaseSync(projection.path);
      try {
        const insert = db.prepare(
            "INSERT INTO runtime_session(runtime_session_id,workspace_revision,value_json) VALUES(?,1,?)",
          ),
          bind = db.prepare("INSERT INTO runtime_session_task_binding VALUES(?,?,?,'2026-11-04')");
        db.exec("BEGIN");
        for (let n = 1; n <= 100200; n++) {
          const id = `session-${String(n).padStart(6, "0")}`;
          insert.run(id, JSON.stringify({ runtimeSessionId: id }));
          bind.run(n > 100000 ? "target" : "history", id, "execution-a");
          if (n > 100000) bind.run("target", id, "execution-b");
        }
        db.exec("COMMIT; ANALYZE");
        const queries: { sql: string; plan: { detail: string }[] }[] = [],
          prepare = DatabaseSync.prototype.prepare,
          guard = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
            if (/FROM runtime_session/u.test(sql)) {
              const plan = Reflect.apply(prepare, this, [`EXPLAIN QUERY PLAN ${sql}`]);
              const explain = (...values: unknown[]) =>
                queries.push({ sql, plan: Reflect.apply(plan.all, plan, values) });
              const statement = Reflect.apply(prepare, this, [sql]);
              return new Proxy(statement, {
                get(target, key) {
                  if (key === "all")
                    return (...values: unknown[]) => {
                      explain(...values);
                      return Reflect.apply(target.all, target, values);
                    };
                  const value: unknown = Reflect.get(target, key);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              });
            }
            return Reflect.apply(prepare, this, [sql]);
          });
        try {
          const first = projection.readRuntimeSessionPage({ limit: 64, afterRuntimeSessionId: "session-000000" }),
            task = projection.readRuntimeSessionPage({
              taskId: "target",
              limit: 64,
              afterRuntimeSessionId: "session-100000",
            }),
            last = projection.readRuntimeSessionPage({
              taskId: "target",
              limit: 64,
              afterRuntimeSessionId: "session-100192",
            });
          assert.equal(first.rows.length, 64);
          assert.equal(first.remainingCount, null);
          assert.equal(first.nextRuntimeSessionId, "session-000064");
          assert.equal(task.rows.length, 64);
          assert.equal(task.nextRuntimeSessionId, "session-100064");
          assert.equal(last.rows.length, 8);
          assert.equal(last.remainingCount, 0);
          assert.equal(last.nextRuntimeSessionId, null);
          assert.ok(queries.length >= 3);
          for (const query of queries) {
            assert.doesNotMatch(query.sql, /COUNT\s*\(/iu);
            assert.ok(
              query.plan.some(({ detail }) => /SEARCH runtime_session.*runtime_session_id>\?/u.test(detail)),
              JSON.stringify(query),
            );
            assert.ok(
              query.plan.every(({ detail }) => !/USE TEMP B-TREE/u.test(detail)),
              JSON.stringify(query),
            );
          }
          t.diagnostic(`SQLITE_SESSION_PAGE ${JSON.stringify(queries)}`);
          assert.equal(
            projection.readRuntimeSessionPage({ taskId: "target", limit: 64, includeRemainingCount: true })
              .remainingCount,
            136,
          );
          assert.equal(
            projection.readRuntimeSessionPage({ limit: 64, includeRemainingCount: true }).remainingCount,
            100136,
          );
        } finally {
          guard.mock.restore();
        }
      } finally {
        db.close();
        projection.close();
      }
    });
  });
});

describe("runtime-session-unsettled", () => {
  // Consolidated from packages/storage/test/store/runtime-session-unsettled.test.ts

  const settledCount = 2000;
  const foreignUnsettledCount = 300;

  function session(runtimeSessionId: string, outcome: string | null) {
    return {
      runtimeSessionId,
      instanceId: "deepseek-worker",
      installationId: "installation-deepseek",
      kindId: "deepseek-harness",
      definitionSnapshotRef: "artifact:runtime-definitions/deepseek/v1",
      providerSessionId: null,
      transcriptRef: null,
      launchGeneration: 1,
      liveness: outcome === null ? "unknown" : "exited",
      attachable: false,
      taskBindings: [],
      outcome,
      exitCode: outcome === null ? null : 0,
      resultRef: null,
      lastObservedAt: "2026-11-01T00:00:00.000Z",
    };
  }

  test("unsettled-only runtime read stays index-bounded and scopes its own node", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "runtime-unsettled-read", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.catchUp();
      const projectionPath = projection.path;
      projection.close();

      // Simulate the deployed shape: a projection written before both the ordered index and the
      // execution-owner column existed, with a long settled history, long same-node dispatch
      // history, and many unsettled sessions on another node.
      const db = new DatabaseSync(projectionPath);
      db.exec("DROP TABLE runtime_session");
      db.exec(`CREATE TABLE runtime_session (
        runtime_session_id TEXT PRIMARY KEY,
        workspace_revision INTEGER NOT NULL,
        value_json TEXT NOT NULL
      )`);
      db.exec("CREATE INDEX runtime_session_unsettled ON runtime_session(json_extract(value_json, '$.outcome'))");
      db.exec("DELETE FROM projection_maintenance WHERE key = 'runtime-session-execution-node-v1'");
      const insert = db.prepare(
          "INSERT INTO runtime_session(runtime_session_id, workspace_revision, value_json) VALUES (?, ?, ?)",
        ),
        insertDispatch = db.prepare(
          "INSERT INTO event_index(op_id, workspace_revision, task_id, event_schema, event_type, runtime_session_id, source_node_id) VALUES (?, ?, ?, 'agent-runtime-event/v1', 'runtime_dispatch_requested', ?, ?)",
        );
      let revision = 1;
      const dispatch = (runtimeSessionId: string, nodeId: string) =>
        insertDispatch.run(`op-${runtimeSessionId}`, revision++, null, runtimeSessionId, nodeId);
      for (let index = 0; index < settledCount; index += 1) {
        const runtimeSessionId = `runtime-settled-${String(index).padStart(5, "0")}`;
        insert.run(runtimeSessionId, revision++, JSON.stringify(session(runtimeSessionId, "succeeded")));
        dispatch(runtimeSessionId, "node-a");
      }
      for (const runtimeSessionId of ["runtime-open-a", "runtime-open-c"]) {
        insert.run(runtimeSessionId, revision++, JSON.stringify(session(runtimeSessionId, null)));
        dispatch(runtimeSessionId, "node-a");
      }
      for (let index = 0; index < foreignUnsettledCount; index += 1) {
        const runtimeSessionId = `runtime-foreign-${String(index).padStart(5, "0")}`;
        insert.run(runtimeSessionId, revision++, JSON.stringify(session(runtimeSessionId, null)));
        dispatch(runtimeSessionId, "node-b");
      }
      db.close();

      // Reopening runs the idempotent table/index DDL against the pre-existing file, exactly as the
      // daemon's next start does after this build replaces the previous one.
      const reopened = makeTaskProjection({ rootDir, eventStore: store, projectionPath });
      const unsettled = reopened
        .readRuntimeSessions({ unsettledOnly: true })
        .map(({ runtimeSessionId }) => runtimeSessionId);
      assert.equal(unsettled.length, 2 + foreignUnsettledCount);
      assert.deepEqual(
        unsettled.filter((id) => id.startsWith("runtime-open-")),
        ["runtime-open-a", "runtime-open-c"],
      );
      assert.deepEqual(
        reopened
          .readRuntimeSessions({ unsettledOnly: true, executionOwnerNodeId: "node-a" })
          .map(({ runtimeSessionId }) => runtimeSessionId),
        ["runtime-open-a", "runtime-open-c"],
        "node-a reads its two unsettled sessions, not the 300 on node-b or its 2,000 settled dispatches",
      );
      assert.equal(
        reopened.readRuntimeSessions({ unsettledOnly: true, executionOwnerNodeId: "node-b" }).length,
        foreignUnsettledCount,
      );
      assert.deepEqual(
        reopened.readRuntimeSessions({ runtimeSessionId: "runtime-foreign-00000", executionOwnerNodeId: "node-a" }),
        [],
        "a point read cannot borrow another node's session",
      );
      assert.equal(reopened.readRuntimeSessions().length, settledCount + 2 + foreignUnsettledCount);
      assert.deepEqual(
        reopened
          .readRuntimeSessions({ runtimeSessionId: "runtime-settled-00000" })
          .map(({ runtimeSessionId }) => runtimeSessionId),
        ["runtime-settled-00000"],
      );
      assert.deepEqual(reopened.readRuntimeSessions({ runtimeSessionId: "runtime-missing" }), []);
      assert.deepEqual(
        reopened.readRuntimeSessions({ runtimeSessionId: "runtime-settled-00000", unsettledOnly: true }),
        [],
      );
      assert.deepEqual(
        reopened
          .readRuntimeSessions({ runtimeSessionId: "runtime-open-a", unsettledOnly: true })
          .map(({ runtimeSessionId }) => runtimeSessionId),
        ["runtime-open-a"],
      );
      reopened.close();

      // The production query must answer from an index that already carries the outcome filter and
      // the ORDER BY; ANALYZE is deliberately kept so a plan that scans history fails this test.
      const planDb = new DatabaseSync(projectionPath);
      planDb.exec("ANALYZE");
      const plan = planDb
        .prepare(
          [
            "EXPLAIN QUERY PLAN",
            "SELECT value_json FROM runtime_session",
            "WHERE json_extract(value_json, '$.outcome') IS NULL ORDER BY runtime_session_id",
          ].join(" "),
        )
        .all();
      const nodePlan = planDb
        .prepare(
          [
            "EXPLAIN QUERY PLAN",
            "SELECT value_json FROM runtime_session",
            "WHERE execution_node_id = 'node-a'",
            "AND json_extract(value_json, '$.outcome') IS NULL ORDER BY runtime_session_id",
          ].join(" "),
        )
        .all();
      planDb.close();
      const planText = plan.map(({ detail }) => String(detail)).join("\n"),
        nodePlanText = nodePlan.map(({ detail }) => String(detail)).join("\n");
      t.diagnostic(JSON.stringify({ plan: planText, nodePlan: nodePlanText }));
      assert.match(
        planText,
        /SEARCH runtime_session USING INDEX runtime_session_unsettled_order \(<expr>=\?\)/u,
        `unsettled read must seek the ordered index: ${planText}`,
      );
      assert.doesNotMatch(planText, /SCAN runtime_session USING INDEX sqlite_autoindex/u, planText);
      assert.match(
        nodePlanText,
        /SEARCH runtime_session USING INDEX runtime_session_node_unsettled \(execution_node_id=\? AND <expr>=\?\)/u,
        `node scope must seek the owner+outcome index: ${nodePlanText}`,
      );
      assert.doesNotMatch(nodePlanText, /SCAN runtime_session/u, nodePlanText);

      await store.drain();
    });
  });

  test("a new node-origin session records its execution owner for recovery", async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "runtime-owner-write", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      const started = {
        schema: "agent-runtime-event/v1" as const,
        type: "runtime_session_started" as const,
        eventId: "event-runtime-owner-start",
        opId: "operation-runtime-owner-start",
        workspaceRevision: 1,
        occurredAt: "2026-11-04T00:00:00.000Z",
        actor: { executor: null, principal: { personId: "person_owner" } },
        source: { kind: "node" as const, nodeId: "node-a" },
        payload: {
          runtimeSessionId: "runtime-owner-node-a",
          instanceId: "deepseek-worker",
          installationId: "installation-deepseek",
          kindId: "deepseek-harness",
          definitionSnapshotRef: "artifact:runtime-definitions/deepseek/v1",
          launchGeneration: 1,
          attachable: false,
        },
      };
      store.append({
        event: started,
        plan: canonicalEventWritePlan(started, "agent-runtime/v1", started.opId),
        blobs: [],
      });
      projection.catchUp();
      assert.deepEqual(
        projection
          .readRuntimeSessions({ unsettledOnly: true, executionOwnerNodeId: "node-a" })
          .map(({ runtimeSessionId }) => runtimeSessionId),
        ["runtime-owner-node-a"],
      );
      assert.deepEqual(projection.readRuntimeSessions({ unsettledOnly: true, executionOwnerNodeId: "node-b" }), []);
      const db = new DatabaseSync(projection.path);
      const row = db
        .prepare("SELECT execution_node_id FROM runtime_session WHERE runtime_session_id = ?")
        .get("runtime-owner-node-a") as { readonly execution_node_id?: string } | undefined;
      db.close();
      assert.equal(row?.execution_node_id, "node-a");
      projection.close();
    });
  });

  test("a provider-session read seeks its index on a projection written before the index existed", async (t) => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "runtime-provider-read", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.catchUp();
      const projectionPath = projection.path;
      projection.close();

      const db = new DatabaseSync(projectionPath);
      db.exec("DROP INDEX runtime_session_provider_session");
      const insert = db.prepare(
        "INSERT INTO runtime_session(runtime_session_id, workspace_revision, value_json) VALUES (?, ?, ?)",
      );
      const withProvider = (runtimeSessionId: string, outcome: string | null, providerSessionId: string) =>
        JSON.stringify({ ...session(runtimeSessionId, outcome), providerSessionId });
      for (let index = 0; index < settledCount; index += 1) {
        const runtimeSessionId = `runtime-settled-${String(index).padStart(5, "0")}`;
        insert.run(runtimeSessionId, index + 1, withProvider(runtimeSessionId, "succeeded", `native-${index}`));
      }
      insert.run("runtime-resumed-b", settledCount + 1, withProvider("runtime-resumed-b", null, "native-7"));
      db.close();

      const reopened = makeTaskProjection({ rootDir, eventStore: store, projectionPath });
      assert.deepEqual(
        reopened.readRuntimeSessions({ providerSessionId: "native-7" }).map(({ runtimeSessionId }) => runtimeSessionId),
        ["runtime-resumed-b", "runtime-settled-00007"],
        "settled and unsettled sessions of the named provider session, in id order",
      );
      assert.deepEqual(reopened.readRuntimeSessions({ providerSessionId: "native-missing" }), []);
      reopened.close();

      const planDb = new DatabaseSync(projectionPath);
      planDb.exec("ANALYZE");
      const planText = planDb
        .prepare(
          [
            "EXPLAIN QUERY PLAN",
            "SELECT value_json FROM runtime_session",
            "WHERE json_extract(value_json, '$.providerSessionId') = ? ORDER BY runtime_session_id",
          ].join(" "),
        )
        .all("native-7")
        .map(({ detail }) => String(detail))
        .join("\n");
      planDb.close();
      t.diagnostic(planText);
      assert.match(planText, /SEARCH runtime_session USING INDEX runtime_session_provider_session \(<expr>=\?\)/u);
      assert.doesNotMatch(planText, /SCAN runtime_session/u, planText);
      await store.drain();
    });
  });
});

describe("people-roster-replay", () => {
  // Consolidated from packages/storage/test/store/people-roster-replay.test.ts

  const historical = parseCanonicalEvent(
    readFileSync(
      new URL("../../../kernel/fixtures/canonical-events/people-event-v1/accepted.json", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(isRetiredPeopleEvent(historical));
  const event = { ...historical, workspaceRevision: 1 },
    body = JSON.stringify(event.payload.roster, null, 2) + "\n";
  function projectionAt(rootDir: string, blob: string, replayEvent = event) {
    return makeTaskProjection({
      rootDir,
      projectionPath: path.join(rootDir, "projection.sqlite"),
      eventStore: {
        readHead: () => ({ revision: 1 }),
        readContentBlob: () => Buffer.from(blob),
        readBatch: (cursor) => ({
          sourceRevision: 1,
          events: cursor === "1" ? [] : [replayEvent],
          cursor: "1",
          done: true,
          accessedItems: cursor === "1" ? 0 : 1,
          prefetchContent: () => new Map([[replayEvent.payload.peopleDocumentClaim.sha256, Buffer.from(blob)]]),
        }),
      },
    });
  }
  test("retired People cold replay keeps the audit and never projects current people or permissions", () => {
    withTempStore((rootDir) => {
      const replayEvent = {
        ...event,
        payload: {
          ...event.payload,
          peopleDocumentClaim: {
            ...event.payload.peopleDocumentClaim,
            sha256: sha256Text(body),
            size: Buffer.byteLength(body),
          },
        },
      };
      const projection = projectionAt(rootDir, body, replayEvent);
      try {
        assert.equal(projection.rebuild().watermark, 1);
        assert.equal(projection.readDocument("people.yaml").document?.body, body);
        assert.deepEqual(projection.readReplicaBasis(null).documents, [
          {
            path: "people.yaml",
            blobSha256: replayEvent.payload.peopleDocumentClaim.sha256,
            size: Buffer.byteLength(body),
            mediaType: "application/yaml",
            policyId: replayEvent.payload.peopleDocumentClaim.policyId,
          },
        ]);
        assert.equal(projection.readEntityVersionWitness("person/person-fixture").currentVersion, null);
        assert.equal(projection.readCanonicalEvents(0, 1).events[0]?.schema, "people-event/v1");
      } finally {
        projection.close();
      }
    });
  });
  test("retired People replay still rejects mismatched historical snapshot content", () => {
    withTempStore((rootDir) => {
      const projection = projectionAt(rootDir, " ".repeat(event.payload.peopleDocumentClaim.size));
      try {
        assert.throws(() => projection.rebuild(), /audit snapshot/u);
      } finally {
        projection.close();
      }
    });
  });

  test("opening a version 25 cache replays the omitted audit document without changing event history", () => {
    withTempStore((rootDir) => {
      const replayEvent = {
        ...event,
        payload: {
          ...event.payload,
          peopleDocumentClaim: {
            ...event.payload.peopleDocumentClaim,
            sha256: sha256Text(body),
            size: Buffer.byteLength(body),
          },
        },
      };
      const original = projectionAt(rootDir, body, replayEvent);
      original.rebuild();
      const before = original.readCanonicalEvents(0, 1).events;
      original.close();
      const stale = new DatabaseSync(path.join(rootDir, "projection.sqlite"));
      stale.exec("DELETE FROM document; UPDATE projection_meta SET schema_version = 25");
      stale.close();
      const reopened = projectionAt(rootDir, body, replayEvent);
      try {
        reopened.catchUp();
        assert.equal(reopened.readDocument("people.yaml").document?.body, body);
        assert.deepEqual(reopened.readCanonicalEvents(0, 1).events, before);
        assert.equal(reopened.readEntityVersionWitness("person/person-fixture").currentVersion, null);
      } finally {
        reopened.close();
      }
    });
  });
});

describe("squad-history-replay", () => {
  // Consolidated from packages/storage/test/store/squad-history-replay.integration.test.ts

  // Frozen canonical revisions 150958/150960: real dispatch + first observation of one run.
  // Identity, mission, provider configuration, cwd and artifact refs are redacted; the flat schema is unchanged.
  // Exact original bytes and full-ledger copy evidence belong to the private task's migration report.
  const events = JSON.parse(
    readFileSync(new URL("../../../kernel/fixtures/squad-history/flat-task-identity.json", import.meta.url), "utf8"),
  ) as PersistedCanonicalEventV1[];

  for (const event of events) {
    test(`frozen flat ${event.type} survives historical serialization without rewriting bytes`, () => {
      const body = serializeCanonicalEventUnchecked(event);
      assert.equal(serializePersistedCanonicalEvent(event), body);
      assert.deepEqual(parseCanonicalEvent(body), event);
      assert.throws(
        () => serializeCanonicalEvent(event),
        /Squad (dispatch context|run observation) is invalid/u,
        "new writes must still reject retired flat identity",
      );
      const normalized = normalizePersistedCanonicalEvent(event);
      assert.deepEqual(normalizePersistedCanonicalEvent(normalized), normalized);
      assert.doesNotThrow(() => serializePersistedCanonicalEvent(normalized));
      assert.throws(() => parseCanonicalEvent(JSON.stringify(event)), /bytes are not canonical/u);
      const bad = structuredClone(event) as unknown as { payload: Record<string, unknown> };
      const identity = (bad.payload.squadRun ?? bad.payload) as Record<string, unknown>;
      delete identity.executionId;
      assert.throws(
        () => serializePersistedCanonicalEvent(bad as unknown as PersistedCanonicalEventV1),
        /Squad (dispatch context|run observation) is invalid/u,
      );
    });
  }

  test("frozen flat events pass canonical staging and fresh projection catch-up", async () => {
    await withTempStoreAsync(async (rootDir) => {
      const head = events.at(-1)!.workspaceRevision;
      const source: EventStreamPort = {
        readHead: () => ({ revision: head }),
        readContentBlob: () => null,
        readEventsByRevisions: (revisions) => {
          const requested = new Set(revisions);
          return new Map(
            events
              .filter((event) => requested.has(event.workspaceRevision))
              .map((event) => [event.workspaceRevision, event]),
          );
        },
        readBatch: (cursor, limit) => {
          const offset = Number(cursor ?? 0),
            batch = events.slice(offset, offset + limit),
            next = offset + batch.length;
          return {
            sourceRevision: head,
            events: batch,
            cursor: String(next),
            done: next === events.length,
            accessedItems: batch.length,
            prefetchContent: () => new Map(),
          };
        },
      };
      const projection = makeTaskProjection({
        rootDir,
        eventStore: source,
        projectionPath: path.join(rootDir, "history.sqlite"),
        catchUpLimit: 1,
      });
      try {
        assert.equal(projection.catchUp().watermark, head);
        const warm = projection.readSquadRuns();
        assert.equal(warm.length, 1);
        assert.deepEqual(warm[0]!.state.subject, {
          kind: "task",
          taskId: "task_000000000000000000000001",
          executionId: "exe_000000000000000000000001",
        });
        const dispatch = projection.readRuntimeDispatchById("dispatch_000000000000000000000001");
        assert.ok(dispatch);
        const historicalIdentity = dispatch.event.payload.squadRun as unknown as Record<string, unknown>;
        assert.equal(historicalIdentity.taskId, "task_000000000000000000000001");
        assert.equal(historicalIdentity.executionId, "exe_000000000000000000000001");
        assert.equal("subject" in historicalIdentity, false, "event reads preserve the original canonical bytes");
        const taskEvents = projection.readEventList({ entity: "task/task_000000000000000000000001", limit: 50 });
        const executionEvents = projection.readEventList({
          entity: "execution/exe_000000000000000000000001",
          limit: 50,
        });
        assert.deepEqual(
          taskEvents.rows.filter(({ type }) => type.startsWith("runtime_squad_run")).map(({ revision }) => revision),
          [150960],
          "historical Squad observations remain indexed by their task after cold replay",
        );
        assert.deepEqual(
          executionEvents.rows
            .filter(({ type }) => type.startsWith("runtime_squad_run"))
            .map(({ revision }) => revision),
          [150960],
          "historical Squad observations remain indexed by their execution after cold replay",
        );
        const observationSummary = projection
          .readEventSummaries(150959, 10)
          .events.find(({ type }) => type === "runtime_squad_run_observed");
        assert.equal(observationSummary?.payload.taskId, "task_000000000000000000000001");
        assert.deepEqual(taskEvents.rows.find(({ revision }) => revision === 150960)?.entityRefs, [
          "task/task_000000000000000000000001",
          "execution/exe_000000000000000000000001",
        ]);
      } finally {
        projection.close();
      }
    });
  });
});
