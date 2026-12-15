// harness-test-tier: integration
import { type AgentRuntimeEventV1, canonicalEventWritePlan } from "../../src/index.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { type CanonicalWriteBundle, makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { compileEntityUpsert } from "@harness-anything/kernel/internal/domain/entity-event-compile.ts";
import {
  emptyTaskLifecycleSnapshot,
  type TaskEventV1,
} from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import {
  type CanonicalEventV1,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text, stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { lifecycleFixture, twoRoundLifecycleEvents } from "../../../kernel/test/store/task-lifecycle-fixture.ts";
import { withTempStoreAsync } from "./helpers.ts";
import { tmpdir } from "node:os";
import {
  applyTransition,
  compileTaskProgress,
  normalizeTaskLifecycleCommand,
  REPLAY_TASK_GRAPH,
  type TaskBootstrapBlob,
  type TaskBootstrapEventV1,
  taskBootstrapWritePlan,
} from "@harness-anything/kernel";
import { validateTaskProgressEvent } from "@harness-anything/kernel/internal/domain/task-progress-event.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { createTaskProjectionRebuildCases } from "./task-projection-steady-state.rebuild.cases.ts";
import { createProjectionDdlRebuildCases } from "./task-projection-steady-state.ddl-rebuild.cases.ts";
import { createTaskQueryProjectionCases } from "./task-projection-steady-state.query.cases.ts";
import { createStatementCacheLifetimeCases } from "./task-projection-steady-state.statement-cache.cases.mjs";
import { createProjectionDifferentialPropertyCases } from "./task-projection-steady-state.differential-property.cases.ts";

// The replica-sequence family (full-model match, schema-34 rebuild, interrupted upgrade resume)
// retired with projection/replica-sequence.ts and projection/read-model.ts (dec_9284BD61); the
// replication-log primitives carry the equivalent in store/replication-primitives tests.
test("steady apply reads only the projection rows its event touches", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
    const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
    const [first, ...rest] = lifecycleFixture().events;
    eventStore.append(taskBundle(first!));
    projection.apply(first!);
    // Task lifecycle events never write decision content pins; any whole-state scan would still read the table.
    const db = new DatabaseSync(projection.path);
    db.exec("DROP TABLE decision_content_pin");
    db.close();
    for (const event of rest) {
      eventStore.append(taskBundle(event));
      assert.deepEqual(projection.apply(event).metrics, { storeTransactions: 1, reducedItems: 1 });
    }
    assert.equal(projection.read("task-1").snapshot.task?.status, "done");
    projection.close();
  });
});
// harness-contract: projection.deterministic-rebuild
test("steady apply and rebuild use the same reducer and reproduce watermark, op index, lease intervals", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
    const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
    for (const event of lifecycleFixture().events) {
      eventStore.append(taskBundle(event));
      assert.deepEqual(projection.apply(event).metrics, { storeTransactions: 1, reducedItems: 1 });
    }

    const first = projection.read("task-1");
    assert.equal(first.status, "ready");
    assert.equal(first.watermark, 6);
    assert.equal(first.snapshot.task?.status, "done");
    assert.deepEqual(
      first.snapshot.executions.map((execution) => execution.state),
      ["accepted"],
    );
    const startOpId = lifecycleFixture().events[1]!.opId;
    assert.equal(projection.readOperation(startOpId)?.event.type, "execution_started");
    assert.deepEqual(projection.readWorkspaceSummary().summary.tasks, {
      lastChangedAt: lifecycleFixture().events.at(-1)!.occurredAt,
      total: 1,
      byStatus: { planned: 0, active: 0, submitted: 0, blocked: 0, in_review: 0, done: 1, cancelled: 0, unknown: 0 },
    });
    assert.deepEqual(
      projection.readLeaseIntervals("task-1").map((interval) => ({
        executionId: interval.executionId,
        acquiredRevision: interval.acquiredRevision,
        releasedRevision: interval.releasedRevision,
        reason: interval.reason,
      })),
      [{ executionId: "execution-1", acquiredRevision: 2, releasedRevision: 3, reason: "initial_claim" }],
    );
    const firstDerivedRelations = projection
      .readRelationQuery()
      .rows.filter(({ relationType }) => relationType === "executes" || relationType === "reviews")
      .map(({ sourceRef, targetRef, relationType }) => ({ sourceRef, targetRef, relationType }))
      .sort((left, right) => left.relationType.localeCompare(right.relationType));
    assert.deepEqual(firstDerivedRelations, [
      { sourceRef: "execution/execution-1", targetRef: "task/task-1", relationType: "executes" },
      { sourceRef: "review/review-execution", targetRef: "execution/execution-1", relationType: "reviews" },
    ]);
    const incrementalStateDigest = projection.readStateDigest();
    if (incrementalStateDigest === null)
      assert.fail("a source-complete incremental projection must report its state digest");

    projection.close();
    rmSync(projection.path, { force: true });
    const rebuilt = projection.rebuild();
    assert.equal(rebuilt.watermark, 6);
    assert.equal(rebuilt.stateDigest, incrementalStateDigest);
    assert.equal(projection.readStateDigest(), incrementalStateDigest);
    assert.equal(rebuilt.metrics.reducedItems, 6);
    assert.equal(rebuilt.metrics.maxBatchItems <= 64, true);
    assert.deepEqual(projection.read("task-1").snapshot, first.snapshot);
    assert.deepEqual(
      projection
        .readRelationQuery()
        .rows.filter(({ relationType }) => relationType === "executes" || relationType === "reviews")
        .map(({ sourceRef, targetRef, relationType }) => ({ sourceRef, targetRef, relationType }))
        .sort((left, right) => left.relationType.localeCompare(right.relationType)),
      firstDerivedRelations,
    );
    assert.equal(projection.readOperation(startOpId)?.event.type, "execution_started");

    const db = new DatabaseSync(projection.path);
    assert.throws(() => db.prepare("UPDATE task_snapshot SET snapshot_json = 'not-json'").run(), /malformed JSON/u);
    db.close();
    assert.equal(projection.read("task-1").snapshot.task?.title, "Fixture");
    projection.rebuild();
    assert.equal(projection.read("task-1").snapshot.executions[0]?.state, "accepted");
  });
});
test("executions project in iteration order regardless of internal entity id ordering", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore }),
      { events } = twoRoundLifecycleEvents({
        taskId: "task-execution-order",
        // Alphabetically reversed against arrival order: a naive `ORDER BY entity_id`
        // would list the second round before the first.
        firstExecutionId: "execution-zz-round-one",
        secondExecutionId: "execution-aa-round-two",
      });
    for (const event of events) {
      eventStore.append(taskBundle(event));
      projection.apply(event);
    }
    assert.deepEqual(
      projection.read("task-execution-order").snapshot.executions.map((execution) => ({
        executionId: execution.executionId,
        iteration: execution.iteration,
      })),
      [
        { executionId: "execution-zz-round-one", iteration: 0 },
        { executionId: "execution-aa-round-two", iteration: 1 },
      ],
    );
  });
});
test("generic entity events project declaration documents without overriding lifecycle entities", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "generic-entity-projection", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore }),
      [created, started] = lifecycleFixture().events;
    if (created === undefined || started?.type !== "execution_started") throw new Error("fixture requires start event");
    eventStore.append(taskBundle(created));
    projection.apply(created);
    eventStore.append(taskBundle(started));
    projection.apply(started);
    const bundle = compileEntityUpsert({
      entityKind: "agent",
      entity: {
        schema: "agent-declaration/v1",
        id: "projection-agent",
        name: "Projection Agent",
        instructions: "Exercise the generic projection writer.",
        runtimes: [{ type: "codex" }],
      },
      eventId: "event-generic-agent",
      opId: "op-generic-agent",
      workspaceRevision: 3,
      actor: started.actor,
      source: started.source,
      occurredAt: "2026-08-11T00:03:00.000Z",
    });
    eventStore.append(bundle);
    projection.apply(bundle.event, bundle.plan);

    const listedAgents = projection.listEntities("agent");
    assert.deepEqual(
      listedAgents.map(({ kind, id, ownerId, workspaceRevision, value }) => ({
        kind,
        id,
        ownerId,
        workspaceRevision,
        name: value.name,
      })),
      [
        {
          kind: "agent",
          id: "projection-agent",
          ownerId: null,
          workspaceRevision: 3,
          name: "Projection Agent",
        },
      ],
    );
    assert.deepEqual(projection.getEntity("agent", "projection-agent"), listedAgents[0]);
    assert.equal(projection.getEntity("agent", "missing"), null);

    assert.equal(projection.read("task-1").snapshot.executions[0]?.state, "active");
    assert.deepEqual(
      projection
        .readRelationQuery()
        .rows.filter(({ relationType }) => relationType === "executes")
        .map(({ sourceRef, targetRef }) => ({ sourceRef, targetRef })),
      [{ sourceRef: "execution/execution-1", targetRef: "task/task-1" }],
    );
    const document = projection.readDocument("agents/projection-agent.json").document;
    assert.ok(document);
    assert.deepEqual(
      { path: document.path, workspaceRevision: document.workspaceRevision, id: JSON.parse(document.body).id },
      { path: "agents/projection-agent.json", workspaceRevision: 3, id: "projection-agent" },
    );
  });
});
test("historical agent entity envelopes replay into the generic entity projection", async () => {
  await withTempStoreAsync(async (rootDir) => {
    const actor = lifecycleFixture().events[0]!.actor,
      bundle = compileEntityUpsert({
        entityKind: "agent",
        entity: {
          schema: "agent-declaration/v1",
          id: "historical-agent",
          name: "Historical Agent",
          instructions: "Remain readable after projection cutover.",
          runtimes: [{ type: "codex" }],
        },
        eventId: "event-historical-agent",
        opId: "op-historical-agent",
        workspaceRevision: 1,
        actor,
        source: "local",
        occurredAt: "2026-08-11T00:01:00.000Z",
      }),
      event = {
        ...bundle.event,
        schema: "agent-entity-event/v1",
        type: "agent_entity_written",
      } as unknown as CanonicalEventV1,
      body = bundle.blobs[0].body,
      bytes = new TextEncoder().encode(body),
      eventDigest = `sha256:${sha256Text(serializePersistedCanonicalEvent(event))}` as const,
      eventStore = {
        readHead: () => ({ revision: 1, eventDigest }),
        readBatch: () => ({
          sourceRevision: 1,
          events: [event],
          cursor: null,
          done: true,
          accessedItems: 1,
          prefetchContent: () => new Map([[bundle.blobs[0].sha256, bytes]]),
        }),
        readContentBlob: (sha256: string) => (sha256 === bundle.blobs[0].sha256 ? bytes : null),
      },
      projection = makeTaskProjection({ rootDir, eventStore });
    try {
      projection.catchUp?.();
      const read = projection.getEntity("agent", "historical-agent");
      assert.deepEqual(
        read === null
          ? null
          : {
              kind: read.kind,
              id: read.id,
              ownerId: read.ownerId,
              workspaceRevision: read.workspaceRevision,
              name: read.value.name,
            },
        {
          kind: "agent",
          id: "historical-agent",
          ownerId: null,
          workspaceRevision: 1,
          name: "Historical Agent",
        },
      );
    } finally {
      projection.close();
    }
  });
});
test("stale persistent event projection schema is discarded and replayed from the ledger", async (t) => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir }),
      created = lifecycleFixture().events[0]!;
    eventStore.append(taskBundle(created));
    const projectionPath = path.join(rootDir, ".harness/cache/task.sqlite");
    mkdirSync(path.dirname(projectionPath), { recursive: true });
    const stale = new DatabaseSync(projectionPath);
    stale.exec(
      "CREATE TABLE projection_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), watermark INTEGER NOT NULL, scan_cursor TEXT, scanned_revision INTEGER NOT NULL); INSERT INTO projection_meta VALUES (1, 1, NULL, 1)",
    );
    stale.close();

    const projection = makeTaskProjection({ rootDir, eventStore });
    projection.catchUp?.();
    const read = projection.read(created.taskId);
    assert.equal(read.status, "ready");
    assert.equal(read.snapshot.task?.taskId, created.taskId);
    assert.equal(read.watermark, 1);
    t.diagnostic(JSON.stringify({ case: "complete-stream-schema-rebuild", sourceRevision: 1, watermark: 1 }));
  });
});
test("canonical Squad and live session rows are byte-stable on reopen and cold rebuild", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
    let projection = makeTaskProjection({ rootDir, eventStore });
    const identity = {
      squadRunId: "squad_0123456789abcdef01234567",
      squadId: "core",
      subject: { kind: "task", taskId: "task-1", executionId: "execution-1" },
      mission: "Public mission",
      leaderAgentId: "leader",
    };
    const dispatch = {
      dispatchId: "dispatch_0123456789abcdef01234567",
      runtimeSessionId: "runtime-1",
      instanceId: "one",
      installationId: "one",
      kindId: "codex",
      dispatchKey: "initial",
      definitionSnapshotRef: "artifact:runtime-definition/test",
      taskId: "task-1",
      executionId: "execution-1",
      definitionSnapshot: {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "one",
        installationId: "one",
        kindId: "codex",
        providerId: "openai",
        model: "test",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      },
      squadRun: identity,
    };
    const events = [
      { type: "runtime_dispatch_requested", payload: dispatch },
      {
        type: "runtime_session_started",
        payload: {
          runtimeSessionId: "runtime-1",
          instanceId: "one",
          installationId: "one",
          kindId: "codex",
          definitionSnapshotRef: dispatch.definitionSnapshotRef,
          launchGeneration: 1,
          attachable: true,
        },
      },
      {
        type: "runtime_squad_run_observed",
        payload: {
          ...identity,
          ownerDispatchId: dispatch.dispatchId,
          runRevision: 3,
          phase: "leader_running",
          error: null,
          currentLeaderRuntimeSessionId: "runtime-1",
          leaderTurns: [
            {
              turnId: "leader-1",
              trigger: { kind: "initial" },
              dispatchId: dispatch.dispatchId,
              runtimeSessionId: "runtime-1",
              decision: null,
            },
          ],
          workerAttempts: [],
          workerCallbackCount: 0,
          pendingLeaderCallbackCount: 0,
          synthesisReportPath: null,
        },
      },
    ];
    for (const [index, value] of events.entries()) {
      const event = {
        schema: "agent-runtime-event/v1",
        eventId: `runtime-${index}`,
        workspaceRevision: index + 1,
        opId: `runtime-${index}`,
        actor: { principal: { personId: "owner" }, executor: null },
        source: "local",
        occurredAt: "2026-10-07T00:00:00Z",
        ...value,
      } as AgentRuntimeEventV1;
      eventStore.append({ event, plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId), blobs: [] });
      projection.apply(event);
    }
    const bytes = () =>
      JSON.stringify({
        run: projection.readSquadRuns(),
        session: projection.readRuntimeSessions(),
        entity: projection.getEntity("runtime-session", "runtime-1"),
      });
    const before = bytes();
    assert.equal(projection.readRuntimeSession("runtime-1")?.liveness, "live");
    assert.equal(projection.readSquadRun(identity.squadRunId)?.state.runRevision, 3);
    projection.close();
    projection = makeTaskProjection({ rootDir, eventStore });
    assert.equal(bytes(), before, "reopen cannot infer owner death or rewrite the accepted cut");
    projection.rebuild();
    assert.equal(bytes(), before, "canonical events alone reconstruct the same run/session/entity/read model");
    projection.close();
  });
});
// The title's "64-item/100ms" is pinned by check-implementation-contracts.mjs and no longer
// describes this test: it runs at catchUpLimit 2, and the 100ms budget was an unenforced
// literal removed with the receipt field that carried it. Renaming needs that gate updated.
test("completion lookup answers from the projection index and stays scoped to one task and execution", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore }),
      events = lifecycleFixture().events;
    const completion = events.find((event) => event.type === "task_completed")!;
    for (const event of events) {
      eventStore.append(taskBundle(event));
      projection.apply(event);
    }
    assert.deepEqual(
      projection.readTaskRuntimeBatch({ taskIds: ["task-1"] }).rows.map(({ taskId, title }) => ({ taskId, title })),
      [{ taskId: "task-1", title: "Fixture" }],
    );
    assert.deepEqual(projection.readTaskCompletion("task-1", "execution-1"), completion);
    assert.equal(projection.readTaskCompletion("task-1", "execution-2"), null);
    assert.equal(projection.readTaskCompletion("task-2", "execution-1"), null);
    // A completion published to the store but not yet reduced must still be found, or a crash between publication and
    // projection would report the write as unpublished and invite a duplicate attempt.
    const lagging = makeTaskProjection({ rootDir, eventStore, projectionPath: `${projection.path}.lagging` });
    for (const event of events.filter((event) => event.type !== "task_completed")) lagging.apply(event);
    assert.deepEqual(lagging.readTaskCompletion("task-1", "execution-1"), completion);
  });
});
// harness-contract: projection.bounded-catch-up-no-stale-ready
test("projection catch-up processes at most one bounded round and never reports stale data ready", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
    for (const event of lifecycleFixture().events) eventStore.append(taskBundle(event));
    const projection = makeTaskProjection({
      rootDir,
      eventStore,
      catchUpLimit: 2,
      now: () => "2026-08-11T00:30:00.000Z",
    });

    const before = projection.read("task-1");
    assert.deepEqual(
      { status: before.status, watermark: before.watermark, sourceRevision: before.sourceRevision },
      { status: "pending", watermark: 0, sourceRevision: 6 },
    );
    assert.deepEqual(before.catchUp, { maxItems: 2, reducedItems: 0, storeTransactions: 0 });

    const catchUp = projection.catchUp!(),
      read = projection.read("task-1");
    assert.equal(catchUp.metrics.maxBatchItems <= 2, true);
    assert.equal(catchUp.metrics.reducedItems, 6);
    assert.deepEqual(
      { status: read.status, watermark: read.watermark, sourceRevision: read.sourceRevision },
      { status: "ready", watermark: 6, sourceRevision: 6 },
    );
    assert.deepEqual(read.catchUp, { maxItems: 2, reducedItems: 0, storeTransactions: 0 });
  });
});
// harness-contract: projection.lease-cas-rejection
test("lease CAS rejects stale renew/release, marks expiry orphaned, and permits takeover", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
    const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
    const fixture = lifecycleFixture();
    eventStore.append(taskBundle(fixture.events[0]!));
    projection.apply(fixture.events[0]!);
    const started = fixture.events[1]!;
    if (started.type !== "execution_started") throw new Error("fixture requires execution_started");

    const reserving = projection.reserveLease({ ...started.payload.lease, phase: "reserving" }, started.occurredAt);
    const active = projection.activateLease(reserving);
    assert.equal(active.phase, "held");
    assert.throws(
      () => projection.renewLease({ ...active, version: active.version - 1 }, "2026-08-11T02:00:00.000Z"),
      /stale/u,
    );
    const renewed = projection.renewLease(active, "2026-08-11T02:00:00.000Z");
    assert.equal(renewed.version, active.version + 1);
    assert.equal(projection.currentLease("task-1", "2026-08-11T02:00:00.000Z")?.phase, "orphaned");
    assert.throws(() => projection.releaseLease(active), /stale/u);

    const takeover = projection.reserveLease(
      {
        ...started.payload.lease,
        executionId: "execution-2",
        phase: "reserving",
        expiresAt: "2026-08-11T03:00:00.000Z",
        version: renewed.version + 1,
      },
      "2026-08-11T02:00:00.000Z",
    );
    assert.equal(takeover.executionId, "execution-2");
  });
});
test("renewed lease survives database rebuild", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
    const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
    const [created, started] = lifecycleFixture().events;
    if (created === undefined || started?.type !== "execution_started") throw new Error("fixture requires start event");
    eventStore.append(taskBundle(created));
    projection.apply(created);
    eventStore.append(taskBundle(started));
    projection.apply(started);
    const renewed = {
      schema: "task-event/v1",
      eventId: "event-renew",
      workspaceRevision: 3,
      opId: "op-renew",
      taskId: started.taskId,
      type: "lease_renewed",
      actor: started.actor,
      source: started.source,
      occurredAt: "2026-08-11T00:02:00.000Z",
      payload: {
        task: started.payload.task,
        execution: started.payload.execution,
        lease: {
          ...started.payload.lease,
          expiresAt: "2026-08-11T02:00:00.000Z",
          version: started.payload.lease.version + 1,
        },
        previousHolder: {
          taskId: started.taskId,
          executionId: started.payload.execution.executionId,
          actor: started.actor,
          source: started.source,
        },
        leaseExpiresAt: "2026-08-11T02:00:00.000Z",
        reason: "same_principal_reconnect",
      },
    } as unknown as TaskEventV1;
    eventStore.append(taskBundle(renewed));
    projection.apply(renewed);
    const beforeLease = projection.currentLease("task-1");
    const beforeIntervals = projection.readLeaseIntervals("task-1");

    projection.close();
    rmSync(projection.path, { force: true });
    const rebuilt = projection.rebuild();

    assert.equal(rebuilt.watermark, 3);
    assert.deepEqual(projection.currentLease("task-1"), beforeLease);
    assert.deepEqual(projection.readLeaseIntervals("task-1"), beforeIntervals);
  });
});
test("a lapsed reservation stops being a lease while a lapsed active lease stays orphaned", async () => {
  await withTempStoreAsync(async (rootDir) => {
    initRepo(rootDir);
    const eventStore = makeTaskEventStore({ repoId: "test-repo", rootDir });
    const projection = makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T00:30:00.000Z" });
    const [created, started] = lifecycleFixture().events;
    if (created === undefined || started?.type !== "execution_started") throw new Error("fixture requires start event");
    eventStore.append(taskBundle(created));
    projection.apply(created);

    // A reservation whose execution was never published: the CAS row is the only trace it ever existed.
    projection.reserveLease(
      {
        ...started.payload.lease,
        executionId: "execution-unpublished",
        phase: "reserving",
        expiresAt: "2026-08-11T01:00:00.000Z",
        version: 0,
      },
      "2026-08-11T00:00:00.000Z",
    );
    // Still inside its TTL it must keep protecting the round against a concurrent claim.
    assert.equal(projection.currentLease("task-1", "2026-08-11T00:30:00.000Z")?.phase, "reserving");
    // Past its TTL it can never be published, so it is not a lease and must not wedge the task.
    assert.equal(projection.currentLease("task-1", "2026-08-11T02:00:00.000Z"), null);
    // The snapshot a daemon reads after the TTL lapsed is what task show and task release act on.
    assert.equal(
      makeTaskProjection({ rootDir, eventStore, now: () => "2026-08-11T02:00:00.000Z" }).read("task-1").snapshot.lease,
      null,
    );

    // Contrast, holding every other input fixed and varying only the phase: a published lease that
    // lapsed is still a lease, because a real execution stands behind it and release must audit it.
    eventStore.append(taskBundle(started));
    projection.apply(started);
    assert.equal(projection.currentLease("task-1", "2026-08-11T02:00:00.000Z")?.phase, "orphaned");
    assert.equal(
      projection.currentLease("task-1", "2026-08-11T02:00:00.000Z")?.executionId,
      started.payload.execution.executionId,
    );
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

describe("task-progress-store", () => {
  // Consolidated from packages/storage/test/store/task-progress-store.test.ts

  const actor = {
      principal: { personId: "person-progress" },
      executor: { kind: "agent", id: "codex" },
    } as const,
    source = "local" as const,
    packagePath = "tasks/task-progress-progress",
    progressPath = `${packagePath}/progress.md`;

  test("progress compiler rejects invalid evidence, lease mismatches, and stale bases before publication", () => {
    const fixture = domainFixture(),
      before = stableStringify(fixture);
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          evidence: [{ type: "test", path: "../escape", summary: "bad" }],
        }),
      (error: unknown) => code(error) === "invalid_progress",
    );
    assert.throws(
      () => compileTaskProgress({ ...fixture, activeLease: null }),
      (error: unknown) =>
        code(error) === "progress_lease_required" &&
        (error as Error).message === "progress append requires an active lease; run ha task start task-progress",
    );
    assert.throws(
      () => compileTaskProgress({ ...fixture, executionId: "other" }),
      (error: unknown) => code(error) === "progress_lease_mismatch",
    );
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          actor: { principal: { personId: "other" }, executor: null },
        }),
      (error: unknown) => code(error) === "progress_lease_mismatch",
    );
    const runtimeActor = {
        principal: fixture.actor.principal,
        executor: { kind: "agent", id: "runtime-session:runtime-progress" },
      } as const,
      runtimeBinding = {
        runtimeSessionId: "runtime-progress",
        taskId: fixture.taskId,
        executionId: fixture.executionId,
      },
      runtime = compileTaskProgress({
        ...fixture,
        activeLease: { ...fixture.activeLease, actor: runtimeActor },
        actor: runtimeActor,
        runtimeBinding,
      });
    assert.equal(runtime.event.payload.runtimeSessionId, "runtime-progress");
    assert.deepEqual(runtime.event.actor, runtimeActor);
    assert.deepEqual(validateTaskProgressEvent(runtime.event), []);
    assert.throws(
      () => compileTaskProgress({ ...fixture, actor: runtimeActor, runtimeBinding }),
      (error: unknown) => code(error) === "progress_lease_mismatch",
      "same-person runtime membership cannot borrow another executor's lease",
    );
    assert.throws(
      () => compileTaskProgress({ ...fixture, actor: runtimeActor }),
      (error: unknown) => code(error) === "progress_lease_mismatch",
    );
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          actor: runtimeActor,
          runtimeBinding: {
            ...runtimeBinding,
            runtimeSessionId: "other-runtime",
          },
        }),
      (error: unknown) => code(error) === "progress_lease_mismatch",
    );
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          actor: {
            principal: { personId: "other" },
            executor: runtimeActor.executor,
          },
          runtimeBinding,
        }),
      (error: unknown) => code(error) === "progress_lease_mismatch",
    );
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          currentDocument: {
            path: progressPath,
            blobSha256: "a".repeat(64),
            body: "# old\n",
          },
          expectedBaseSha256: "b".repeat(64),
        }),
      (error: unknown) => code(error) === "stale_progress_base",
    );
    assert.equal(stableStringify(fixture), before);
    const compiled = compileTaskProgress(fixture);
    assert.equal(compiled.event.payload.backfilled, undefined);
    assert.deepEqual(validateTaskProgressEvent(compiled.event), []);
    assert.notDeepEqual(
      validateTaskProgressEvent({
        ...compiled.event,
        payload: {
          ...compiled.event.payload,
          resultDocumentClaim: {
            ...compiled.event.payload.resultDocumentClaim,
            path: `${packagePath}/facts.md`,
          },
        },
      }),
      [],
    );
  });

  test("progress compiler lets only the task creator backfill after lease release and marks the entry", () => {
    const fixture = domainFixture(),
      released = { ...fixture.activeLease, phase: "released" as const },
      stranger = { principal: { personId: "other" }, executor: null } as const,
      backfilled = compileTaskProgress({
        ...fixture,
        activeLease: released,
        startRecoveryAvailable: false,
        asOwner: true,
        taskCreatedBy: actor,
      });
    assert.equal(backfilled.event.payload.backfilled, true);
    assert.match(backfilled.body, /\(owner backfill\)/u);
    assert.deepEqual(validateTaskProgressEvent(backfilled.event), []);
    assert.notDeepEqual(
      validateTaskProgressEvent({
        ...backfilled.event,
        payload: { ...backfilled.event.payload, backfilled: false },
      }),
      [],
    );
    // Without --as-owner the same post-release state still rejects and names the recovery path.
    assert.throws(
      () => compileTaskProgress({ ...fixture, activeLease: released, startRecoveryAvailable: false }),
      (error: unknown) =>
        code(error) === "progress_lease_required" &&
        /ha task progress append task-progress --text <text> --as-owner/u.test((error as Error).message),
    );
    // A non-creator caller stays rejected even with --as-owner.
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          activeLease: released,
          startRecoveryAvailable: false,
          asOwner: true,
          taskCreatedBy: actor,
          actor: stranger,
        }),
      (error: unknown) => code(error) === "progress_lease_required",
    );
    // A live reservation is not post-release, so the creator's flag cannot bypass it.
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          activeLease: { ...released, phase: "reserving" },
          startRecoveryAvailable: false,
          asOwner: true,
          taskCreatedBy: actor,
        }),
      (error: unknown) => code(error) === "progress_lease_required",
    );
    // A held lease keeps holder rules: the creator's flag cannot override a foreign holder.
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          activeLease: { ...fixture.activeLease, actor: stranger },
          asOwner: true,
          taskCreatedBy: actor,
        }),
      (error: unknown) => code(error) === "progress_lease_mismatch",
    );
    // The flag alone is no authority: without the creator identity it still rejects.
    assert.throws(
      () =>
        compileTaskProgress({
          ...fixture,
          activeLease: released,
          startRecoveryAvailable: false,
          asOwner: true,
        }),
      (error: unknown) => code(error) === "progress_lease_required",
    );
  });

  test("three progress bundles preserve every old byte and ordered duplicate evidence across initial materialization, local deletion, and L2 rebuild", async () => {
    const rootDir = workspace();
    try {
      const { store, projection, start } = bootstrapAndStart(rootDir),
        texts = ["First exact entry.", "Second exact entry.\nwith another line", "Third exact entry."],
        evidence = [
          { type: "test", path: "reports/check.txt", summary: "same evidence" },
          { type: "test", path: "reports/check.txt", summary: "same evidence" },
        ];
      let previous: string | null = null;
      for (const [index, text] of texts.entries()) {
        const current = projection.readDocument(progressPath).document,
          compiled = compileTaskProgress({
            ...domainFixture(),
            text,
            evidence: index === 1 ? evidence : [],
            eventId: `event-progress-${index + 1}`,
            opId: `op-progress-${index + 1}`,
            workspaceRevision: index + 3,
            occurredAt: `2026-08-13T00:0${index + 2}:00.000Z`,
            expectedBaseSha256: current?.blobSha256 ?? null,
            currentDocument: current
              ? {
                  path: progressPath,
                  blobSha256: current.blobSha256,
                  body: current.body,
                }
              : null,
            activeLease: start.payload.lease,
          });
        assert.equal(compiled.body.startsWith(previous ?? "# Progress\n\n## Entries\n\n"), true);
        store.append(compiled);
        projection.apply(compiled.event, compiled.plan);
        previous = compiled.body;
      }
      await store.settlePendingMaterialization();
      const body = readFileSync(path.join(rootDir, "harness", progressPath), "utf8");
      assert.equal(body, previous);
      assert.equal(
        texts.every((text, index) => body.indexOf(text) >= (index ? body.indexOf(texts[index - 1]!) : 0)),
        true,
      );
      assert.equal(body.match(/Evidence: test:reports\/check\.txt:same evidence/gu)?.length, 2);
      assert.deepEqual(
        projection.readProgress("task-progress").rows.map((event) => event.payload.text),
        texts,
      );
      unlinkSync(path.join(rootDir, "harness", progressPath));
      const accepted = store.read();
      assert.deepEqual(store.materialize().settlements, [{ path: progressPath, action: "restore", copy: null }]);
      assert.equal(readFileSync(path.join(rootDir, "harness", progressPath), "utf8"), body);
      assert.deepEqual(store.read(), accepted);
      assert.equal(Buffer.from(store.readContentBlob(sha256Text(body))!).toString("utf8"), body);
      projection.close();
      rmSync(projection.path, { force: true });
      assert.equal(projection.rebuild().watermark, 5);
      assert.equal(projection.readDocument(progressPath).document?.body, body);
      assert.deepEqual(
        projection.readProgress("task-progress").rows.map((event) => event.payload.evidence),
        [[], evidence, []],
      );
      projection.close();
    } finally {
      removeTempRepository(rootDir);
    }
  });

  test("progress publication survives an interruption after SQLite commit and retry does not duplicate the event or file entry", async () => {
    const rootDir = workspace();
    let initialProjection: ReturnType<typeof makeTaskProjection> | undefined,
      replay: ReturnType<typeof makeTaskProjection> | undefined,
      store: ReturnType<typeof makeTaskEventStore> | undefined;
    try {
      const initial = bootstrapAndStart(rootDir);
      initialProjection = initial.projection;
      await initial.store.drain();
      let interruptOnce = true;
      const { start } = initial,
        compiled = compileTaskProgress({
          ...domainFixture(),
          activeLease: start.payload.lease,
        }),
        interrupted = makeTaskEventStore({
          repoId: "progress",
          rootDir,
          killpoint: (point) => {
            if (point === "after_store_commit" && interruptOnce) {
              interruptOnce = false;
              throw new Error("kill");
            }
          },
        });
      store = interrupted;
      assert.throws(() => interrupted.append(compiled), /kill/u);
      assert.deepEqual(interrupted.readEvent(compiled.event.opId), compiled.event);
      const before = interrupted.currentCommit();
      assert.deepEqual(interrupted.append(compiled).metrics.changedPaths, []);
      assert.deepEqual(interrupted.currentCommit(), before);
      await interrupted.settlePendingMaterialization();
      replay = makeTaskProjection({ rootDir, eventStore: interrupted });
      replay.rebuild();
      assert.equal(replay.readProgress("task-progress").rows.length, 1);
      assert.equal(
        (readFileSync(path.join(rootDir, "harness", progressPath), "utf8").match(/Exact progress text/gu) ?? []).length,
        1,
      );
    } finally {
      replay?.close();
      initialProjection?.close();
      await store?.drain();
      removeTempRepository(rootDir);
    }
  });

  test("owner-backfilled progress on an archived task replays cleanly across both legacy null base and historical base", async () => {
    const rootDir = workspace();
    let projection: ReturnType<typeof makeTaskProjection> | undefined,
      store: ReturnType<typeof makeTaskEventStore> | undefined;
    try {
      const initial = bootstrapAndStart(rootDir);
      store = initial.store;
      projection = initial.projection;
      const first = compileTaskProgress({
        ...domainFixture(),
        text: "Initial active progress entry.",
        eventId: "event-progress-active-1",
        opId: "op-progress-active-1",
        workspaceRevision: 3,
        occurredAt: "2026-08-13T00:02:00.000Z",
        expectedBaseSha256: null,
        currentDocument: null,
        activeLease: initial.start.payload.lease,
      });
      store.append(first);
      projection.apply(first.event, first.plan);

      // Release the active lease and cancel/archive the task so progress.md moves to document_history.
      const beforeRelease = projection.read("task-progress").snapshot,
        releaseCommand = {
          ...normalizeTaskLifecycleCommand(
            { workspaceId: "progress", actor, source, expectedRevision: beforeRelease.revision },
            {
              type: "ReleaseRuntimeLease",
              taskId: "task-progress",
              executionId: "execution-progress",
              leaseVersion: 0,
              reason: "release before archive",
            },
          ),
          eventId: "event-release",
          workspaceRevision: 4,
          occurredAt: "2026-08-13T00:03:00.000Z",
        },
        released = applyTransition(beforeRelease, releaseCommand, {
          actorBinding: actor,
        }).event;
      store.append(taskBundle(released));
      projection.apply(released);

      const beforeCancel = projection.read("task-progress").snapshot,
        cancelCommand = {
          ...normalizeTaskLifecycleCommand(
            { workspaceId: "progress", actor, source, expectedRevision: beforeCancel.revision },
            {
              type: "TransitionTask",
              taskId: "task-progress",
              status: "cancelled",
              reason: "archived for backfill replay test",
              force: true,
            },
          ),
          eventId: "event-cancel",
          workspaceRevision: 5,
          occurredAt: "2026-08-13T00:03:30.000Z",
        },
        cancelled = applyTransition(beforeCancel, cancelCommand, {
          actorBinding: actor,
        }).event;
      store.append(taskBundle(cancelled));
      projection.apply(cancelled);
      assert.equal(projection.readDocument(progressPath).document, null);
      assert.ok(projection.readDocumentHistory(progressPath).document);

      // Legacy owner backfill recorded baseDocumentSha256: null when active progress.md was archived.
      const releasedLease = { ...initial.start.payload.lease, phase: "released" as const },
        legacyBackfill = compileTaskProgress({
          ...domainFixture(),
          text: "Legacy post-archive owner backfill.",
          eventId: "event-progress-backfill-legacy",
          opId: "op-progress-backfill-legacy",
          workspaceRevision: 6,
          occurredAt: "2026-08-13T00:04:00.000Z",
          expectedBaseSha256: null,
          currentDocument: null,
          activeLease: releasedLease,
          startRecoveryAvailable: false,
          asOwner: true,
          taskCreatedBy: actor,
        });
      store.append(legacyBackfill);
      projection.apply(legacyBackfill.event, legacyBackfill.plan);
      assert.equal(projection.readDocument(progressPath).document, null);
      assert.match(
        projection.readDocumentHistory(progressPath).document?.body ?? "",
        /Legacy post-archive owner backfill/u,
      );

      // Subsequent owner backfill reads document_history and preserves prior bytes with matching base sha.
      const archivedDoc = projection.readDocumentHistory(progressPath).document!;
      const chainedBackfill = compileTaskProgress({
        ...domainFixture(),
        text: "Chained post-archive owner backfill.",
        eventId: "event-progress-backfill-chained",
        opId: "op-progress-backfill-chained",
        workspaceRevision: 7,
        occurredAt: "2026-08-13T00:05:00.000Z",
        expectedBaseSha256: archivedDoc.blobSha256,
        currentDocument: {
          path: progressPath,
          blobSha256: archivedDoc.blobSha256,
          body: archivedDoc.body,
        },
        activeLease: releasedLease,
        startRecoveryAvailable: false,
        asOwner: true,
        taskCreatedBy: actor,
      });
      store.append(chainedBackfill);
      projection.apply(chainedBackfill.event, chainedBackfill.plan);
      await store.settlePendingMaterialization();

      projection.close();
      rmSync(projection.path, { force: true });
      assert.equal(projection.rebuild().watermark, 7);
      assert.equal(projection.readDocument(progressPath).document, null);
      const rebuiltBody = projection.readDocumentHistory(progressPath).document?.body ?? "";
      assert.match(rebuiltBody, /Legacy post-archive owner backfill/u);
      assert.match(rebuiltBody, /Chained post-archive owner backfill/u);
      assert.deepEqual(
        projection.readProgress("task-progress").rows.map((row) => row.payload.text),
        [
          "Initial active progress entry.",
          "Legacy post-archive owner backfill.",
          "Chained post-archive owner backfill.",
        ],
      );
    } finally {
      projection?.close();
      await store?.drain();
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
  function code(error: unknown): string | undefined {
    return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
  }
});

// --- Wave 15 consolidated suites ---
describe("task-projection-rebuild", () => {
  const cases = createTaskProjectionRebuildCases();
  test("cold rebuild reads a real ledger containing all four retired event shapes", cases.case0);
  test("cold rebuild replays retired code/doc events that claimed their anchor file", cases.case1);
  test("task/doc reducers share one SQLite transaction and L2 rebuild restores exact document bytes", cases.case2);
  test("cold rebuild replays a null-base create over an earlier document claim", cases.case3);
  test("replay still rejects a non-null document base that does not match the prior claim", cases.case4);
  test("query-only reader sessions keep one completed projection cut while the writer advances", cases.case5);
  test("document retirement rejects a base derived from worktree drift instead of projection state", cases.case6);
  test("headless direct apply retains its ahead cache and refuses reopen or rebuild", cases.case7);
  test("closing a projection through a filesystem alias releases every handle on its database", cases.case8);
  test("cold projection reuses one batch tree scan and its verified blob prefetch", cases.case9);
  test("event batches are revision ordered even when the Git tree is hash ordered", cases.case10);
  test("projection rebuild crosses a missing workspace revision after the source scan completes", cases.case11);
  test("cold replay still rejects a missing claimed blob after batch verification", cases.case12);
  test("cold rebuild replaces the projection database and accepts a larger bounded replay window", cases.case13);
  test("migration-sized catch-up reduces 5k events in bounded projection transactions", cases.case14);
  test("a fresh projection stays query-only until explicit catch-up prefetches staged content", cases.case15);
  test("replica basis returns one exact L2 manifest and only post-cut applied events", cases.case16);
  test("a migration policy upgrade replays identically in cold rebuild", cases.case17);
  test("migration truth-gap archives remain queryable after a cold projection rebuild", cases.case18);
  test("replica replay indexes future events, degrades unknown entities and rebuilds a newer cache", cases.case19);
  test("replica seed hydration retains an unknown schema event byte-for-byte", cases.case20);
});

describe("projection-ddl-rebuild", () => {
  const cases = createProjectionDdlRebuildCases();
  test("ordinary projection mount installs the workspace census before summary reads", cases.case0);
  test("a projection schema bump discards pre-first-class Fact DDL before replay", cases.case1);
  test("explicit projection rebuild replaces stale DDL even when its version claims to be current", cases.case2);
  test("previous projection DDL is replaced on reopen and hot reads use their indexes", cases.case3);
  test("an owner adds the relation owner index to a current-version cache in place", cases.case4);
  test("a cache built before the task-list event indexes gains them in place without a replay", cases.case5);
  test(
    "submission lookup survives later lifecycle events and adds its point-read index to an existing cache",
    cases.case6,
  );
  describe("projection-cache-continuity", () => {
    test("a real SQLite event gap blocks schema rebuild and preserves the cache bytes", cases.case7);
    test("schema mismatch continuity validation reports monotonic progress before deleting the old cache", cases.case8);
    test(
      "discardDatabase retries transient Windows EPERM and EBUSY failures when removing task.sqlite",
      cases.meta0,
      cases.case9,
    );
  });
  describe("projection-identity-binding", () => {
    test("projection cache identity mismatch is explicit and rebuild remains available", cases.case10);
    test("the fact graph cannot cross a same-revision ledger identity", cases.case11);
    test("a cache ahead of a replacement source history is retained and rejected", cases.case12);
    test("the owner verifies the schema per connection and the ledger identity per operation", cases.case13);
  });
  describe("projection-rebuild-progress", () => {
    test("explicit rebuild reports per-round progress like catch-up", cases.case14);
    test("explicit rebuild without a progress callback still completes", cases.case15);
    test("batched and coalesced replay has the same projection bytes as event-at-a-time apply", cases.case16);
  });
  describe("versioned-projection-rollback", () => {
    test(
      "legacy unversioned cache/task.sqlite smoothly seeds cache/task.v<N>.sqlite without full replay",
      cases.case17,
    );
    test(
      "vN binary mounts cache/task.vN.sqlite without ProjectionSchemaMismatchError when v(N+1) coexists after rollback",
      cases.case18,
    );
    test("negative control: coexisting v(N+1) projection still fails closed if L1 ledger lost events", cases.case19);
    test(
      "versioned projection retention preserves N, N-1, >N, and legacy while safely pruning unlocked <=N-2",
      cases.case20,
    );
  });
});

describe("task-query-projection", () => {
  const cases = createTaskQueryProjectionCases();
  test("narrow task list pages concatenate to the unparameterized result and keep it byte-identical", cases.case0);
  test("cold replay accepts a sibling-resolution completion after a legacy dispatch artifact write", cases.case1);
  test("catch-up reports every bounded round and keeps an omitted progress callback as a no-op", cases.case2);
  test("catch-up does not report rounds whose projection watermark stays fixed", cases.case3);
  test("catch-up resumes source scanning after the applied watermark", cases.case4);
  test("async catch-up yields the event loop between bounded rounds", cases.case5);
  test("task runtime batch reads up to 500 ids without a variable SQLite IN list", cases.case6);
  test("historical task relation events replay into the Relation projection and survive a cold rebuild", cases.case7);
  test("relation page rows carry their own updated_at with no event_index rows beside them", cases.case8);
  test("entity pages cover the entity's sub-refs without widening to other entities", cases.case9);
  test("relation neighborhood fails closed at the depth boundary", cases.case10);
  test("unparameterized list stays byte-identical across reopen after the schema bump", cases.case11);
  test("fact search pages concatenate to the full result, honor windows, and keep liveness exact", cases.case12);
  test("fact search liveness reads only supersedes edges, however many facts and edges exist", cases.case13);
  test(
    "a relation read with a fixed endpoint searches only that endpoint's edges, however many other edges exist",
    cases.case14,
  );
  describe("schedule-projection", () => {
    test("Schedule definition and run view share one canonical stream and rebuild exactly", cases.case15);
  });
  describe("settings-projection", () => {
    test(cases.meta0, cases.case16);
    test("Settings publication rejects a candidate that also mutates layout, WIP, or probe bytes", cases.case17);
    test("Settings replacement accepts a declared authored base and rejects one the worktree moved past", cases.case18);
  });
});

describe("statement-cache-lifetime", () => {
  const cases = createStatementCacheLifetimeCases();
  test("a live projection connection reuses its prepared statement across garbage collection", cases.case0);
  for (const entry of cases.loop0) {
    test(entry.title, entry.fn);
  }
});

describe("projection-differential-property", () => {
  const cases = createProjectionDifferentialPropertyCases();
  test("SQLite detects a corrupted review history and shrinks the revision drift to one", cases.case0);
  test("SQLite incremental catch-up equals cold replay across interleaved streams and batch boundaries", cases.case1);
  test("PostgreSQL live and rebuilt scopes agree across all audited projection rows", cases.case2);
});
