// Consolidated test case bodies from packages/storage/test/store/agent-runtime.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  type AgentRuntimeEventType,
  type AgentRuntimeEventV1,
  runtimeEventContentClaims,
  runtimeTaskExecutionRelation,
  validateCurrentAgentRuntimeEvent,
} from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { serializeCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import {
  parseCanonicalEvent,
  serializeCanonicalEventUnchecked,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { makeTaskEventReader } from "../../src/store/task-event-store-factory.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { ensureRuntimeMemberIndex } from "../../src/projection/runtime-member-index.ts";
import {
  canonicalEventWritePlan,
  type CanonicalWriteBundle,
  makeTaskEventStore,
} from "../../src/store/task-event-store.ts";
import { withTempStoreAsync } from "./helpers.ts";
import {
  appendTaskTerminalLifecycleHistory,
  history,
  outcome,
  requested,
  runtimeEvent,
  snapshot,
  started,
} from "./dispatch-lifecycle.fixtures.ts";
import { readDispatchLifecycleRows } from "../../src/projection/dispatch-lifecycle-projection.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createAgentRuntimeCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  let case2!: Wave15CaseFn;
  let case3!: Wave15CaseFn;
  let case4!: Wave15CaseFn;
  let case5!: Wave15CaseFn;
  let case6!: Wave15CaseFn;
  let case7!: Wave15CaseFn;
  let case8!: Wave15CaseFn;
  let case9!: Wave15CaseFn;
  let case10!: Wave15CaseFn;
  let case11!: Wave15CaseFn;
  let case12!: Wave15CaseFn;
  let case13!: Wave15CaseFn;
  let case14!: Wave15CaseFn;
  let case15!: Wave15CaseFn;
  let case16!: Wave15CaseFn;
  let case17!: Wave15CaseFn;
  let case18!: Wave15CaseFn;

  interface ProviderWitnessV1 {
    readonly type: AgentRuntimeEventType | "heartbeat";
    readonly payload: Readonly<Record<string, unknown>>;
  }
  const canonicalRuntimeInputs: readonly ProviderWitnessV1[] = [
    {
      type: "runtime_installation_observed",
      payload: {
        installationId: "installation-claude",
        kindId: "claude-compatible",
        version: "1.0.0",
        capabilities: ["structured_witness", "resume"],
      },
    },
    {
      type: "runtime_dispatch_requested",
      payload: {
        dispatchId: "dispatch-claude",
        runtimeSessionId: "runtime-session-claude",
        instanceId: "claude-fixture",
        installationId: "installation-claude",
        kindId: "claude",
        dispatchKey: "dispatch-claude-attempt-1",
        definitionSnapshotRef: "artifact:runtime-definitions/claude/v1",
        definitionSnapshot: {
          schema: "agent-definition-snapshot/v1",
          configVersion: 1,
          instanceId: "claude-fixture",
          installationId: "installation-claude",
          kindId: "claude",
          providerId: "anthropic",
          model: "claude-fixture",
          reasoningEffort: null,
          endpointKind: "official",
          baseUrlHash: null,
          authMode: "subscription",
        },
      },
    },
    {
      type: "runtime_session_started",
      payload: {
        runtimeSessionId: "runtime-session-claude",
        instanceId: "claude-fixture",
        installationId: "installation-claude",
        kindId: "claude",
        definitionSnapshotRef: "artifact:runtime-definitions/claude/v1",
        launchGeneration: 1,
        attachable: false,
      },
    },
    {
      type: "runtime_session_provider_bound",
      payload: {
        runtimeSessionId: "runtime-session-claude",
        providerSessionId: "provider-session-claude",
        transcriptRef: "file:runtime-transcripts/claude/session.jsonl",
      },
    },
    {
      type: "runtime_session_task_bound",
      payload: {
        runtimeSessionId: "runtime-session-claude",
        taskId: "task-runtime",
        executionId: "execution-claude",
        providerSessionId: "provider-session-claude",
        transcriptRef: "file:runtime-transcripts/claude/session.jsonl",
      },
    },
    {
      type: "runtime_session_outcome_observed",
      payload: {
        runtimeSessionId: "runtime-session-claude",
        outcome: "succeeded",
        exitCode: 0,
        resultRef: "artifact:runtime-result/sha256/bc4e5d54eb57cccf71e6b1e926ea7fe979ee04cdc883ba550ac827f576e89787",
        result: {
          sha256: "bc4e5d54eb57cccf71e6b1e926ea7fe979ee04cdc883ba550ac827f576e89787",
          size: 14,
          mediaType: "text/plain; charset=utf-8",
        },
      },
    },
    { type: "runtime_session_exited", payload: { runtimeSessionId: "runtime-session-claude" } },
    {
      type: "runtime_dispatch_outcome_unknown",
      payload: { dispatchId: "dispatch-claude", runtimeSessionId: "runtime-session-claude" },
    },
    { type: "heartbeat", payload: { runtimeSessionId: "runtime-session-claude" } },
  ];
  const claude = { witnesses: canonicalRuntimeInputs };
  case0 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "runtime-binding-backfill", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      projection.catchUp();
      const projectionPath = projection.path;
      projection.close();
      const db = new DatabaseSync(projectionPath),
        insertSession = db.prepare(
          "INSERT INTO runtime_session(runtime_session_id, workspace_revision, value_json) VALUES (?, 0, ?)",
        );
      for (let index = 0; index < 513; index += 1) {
        const runtimeSessionId = `runtime-backfill-${String(index).padStart(4, "0")}`;
        insertSession.run(
          runtimeSessionId,
          JSON.stringify({
            runtimeSessionId,
            taskBindings: [
              { taskId: "task-backfilled", executionId: `execution-${index}`, boundAt: "2026-10-31T00:00:00.000Z" },
            ],
          }),
        );
      }
      db.prepare(
        "INSERT INTO runtime_session_task_binding(task_id, runtime_session_id, execution_id, bound_at) VALUES ('task-stale', 'runtime-backfill-0000', 'stale-execution', '2026-10-30T00:00:00.000Z')",
      ).run();
      db.prepare("DELETE FROM projection_maintenance WHERE key = ?").run("runtime-session-task-binding-v1");
      db.close();

      const progress: { readonly applied: number; readonly total: number }[] = [],
        migrated = makeTaskProjection({
          rootDir,
          eventStore: store,
          projectionPath,
          onValidationProgress: (value) => progress.push(value),
        });
      assert.deepEqual(progress, [
        { applied: 256, total: 513 },
        { applied: 512, total: 513 },
        { applied: 513, total: 513 },
      ]);
      assert.equal(migrated.readRuntimeSessionsForTask("task-backfilled").length, 513);
      assert.deepEqual(migrated.readRuntimeSessionsForTask("task-stale"), []);
      migrated.close();

      const reopenedProgress: { readonly applied: number; readonly total: number }[] = [],
        reopened = makeTaskProjection({
          rootDir,
          eventStore: store,
          projectionPath,
          onValidationProgress: (value) => reopenedProgress.push(value),
        });
      assert.deepEqual(reopenedProgress, []);
      assert.equal(reopened.readRuntimeSessionsForTask("task-backfilled").length, 513);
      reopened.close();
      await store.drain();
    });
  };

  const actor = { principal: { personId: "person-runtime" }, executor: null } as const;
  const envelope = (revision: number, source: AgentRuntimeEventV1["source"] = "local") => ({
    eventId: `event-runtime-${revision}`,
    workspaceRevision: revision,
    opId: `op-runtime-${revision}`,
    actor,
    source,
    occurredAt: `2026-08-12T00:00:0${revision}.000Z`,
    hostRef: "host:local",
  });

  case1 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      const events = claude.witnesses
        .map((witness, index) => eventFromProviderWitness(witness, envelope(index + 1)))
        .filter((event): event is AgentRuntimeEventV1 => event !== null);
      events.push(
        eventFromProviderWitness(
          { ...claude.witnesses[0]!, payload: { ...claude.witnesses[0]!.payload, version: "1.1.0" } },
          envelope(events.length + 1),
        )!,
      );
      for (const event of events) {
        const receipt = store.append(bundle(event));
        assert.deepEqual(projection.apply(event).metrics, { storeTransactions: 1, reducedItems: 1 });
        assert.equal(receipt.revision, event.workspaceRevision);
      }
      assert.equal(store.readHead()?.revision, events.length);
      assert.deepEqual(store.readEvent(events.at(-1)!.opId), events.at(-1));
      const reader = makeTaskEventReader({ repoId: "test-repo", rootDir });
      try {
        assert.deepEqual(reader.readEvent(events[0]!.opId), events[0]);
      } finally {
        await reader.drain();
      }
      assert.deepEqual(projection.readRuntimeInstallation("installation-claude"), {
        installationId: "installation-claude",
        kindId: "claude-compatible",
        protocolFamily: "claude-compatible",
        hostRef: "host:local",
        version: "1.1.0",
        discoverySource: "wrapper",
        effectiveCapabilities: ["structured_witness", "resume"],
        lastObservedAt: "2026-08-12T00:00:09.000Z",
      });
      const session = projection.readRuntimeSession("runtime-session-claude");
      assert.equal(session?.providerSessionId, "provider-session-claude");
      const dispatch = projection.readRuntimeDispatch("runtime-session-claude", session!.definitionSnapshotRef);
      assert.deepEqual(projection.readRuntimeDispatch("runtime-session-claude"), dispatch);
      assert.equal(projection.readRuntimeDispatch("missing"), null);
      assert.equal(dispatch?.type, "runtime_dispatch_requested");
      assert.equal(dispatch?.payload.runtimeSessionId, session?.runtimeSessionId);
      assert.equal(
        projection.readRuntimeDispatch("runtime-session-claude", "artifact:runtime-definitions/missing"),
        null,
      );
      const db = new DatabaseSync(projection.path, { readOnly: true });
      try {
        const plan = db
          .prepare(
            "EXPLAIN QUERY PLAN SELECT workspace_revision FROM event_index WHERE event_schema = 'agent-runtime-event/v1' AND event_type = 'runtime_dispatch_requested' AND runtime_session_id = ? AND definition_snapshot_ref = ? ORDER BY workspace_revision LIMIT 1",
          )
          .all("runtime-session-claude", session!.definitionSnapshotRef) as readonly { readonly detail: string }[];
        assert.match(
          plan.map(({ detail }) => detail).join("\n"),
          /SEARCH event_index USING (?:COVERING )?INDEX event_index_runtime_dispatch_lookup/u,
        );
      } finally {
        db.close();
      }
      assert.deepEqual(
        session?.taskBindings.map(({ taskId, executionId, transcriptRef }) => ({ taskId, executionId, transcriptRef })),
        [
          {
            taskId: "task-runtime",
            executionId: "execution-claude",
            transcriptRef: "file:runtime-transcripts/claude/session.jsonl",
          },
        ],
      );
      assert.deepEqual(projection.getEntity("runtime-session", "runtime-session-claude")?.value, {
        schema: "runtime-session/v1",
        runtimeSessionId: "runtime-session-claude",
        taskBindings: [{ taskId: "task-runtime", executionId: "execution-claude" }],
        liveness: "exited",
        outcome: "succeeded",
        semanticState: "succeeded",
      });
      const executionRelation = runtimeTaskExecutionRelation("runtime-session-claude", "task-runtime");
      assert.equal(
        projection.readRelationEdge(executionRelation.relation_id)?.relationId,
        executionRelation.relation_id,
      );
      assert.deepEqual(
        projection.readRuntimeSessionsForTask("task-runtime").map((value) => value.runtimeSessionId),
        ["runtime-session-claude"],
      );
      assert.deepEqual(projection.readRuntimeSessionPage({ limit: 12 }), {
        rows: [session],
        nextRuntimeSessionId: null,
        remainingCount: 0,
      });
      const pageDb = new DatabaseSync(projection.path, { readOnly: true });
      try {
        const primaryPlan = pageDb
            .prepare(
              "EXPLAIN QUERY PLAN SELECT value_json FROM runtime_session WHERE runtime_session_id > ? ORDER BY runtime_session_id LIMIT ?",
            )
            .all("runtime-session", 12) as readonly { readonly detail: string }[],
          taskPlan = pageDb
            .prepare(
              "EXPLAIN QUERY PLAN SELECT runtime_session.value_json FROM runtime_session_task_binding JOIN runtime_session USING(runtime_session_id) WHERE runtime_session_task_binding.task_id = ? AND runtime_session.runtime_session_id > ? GROUP BY runtime_session.runtime_session_id ORDER BY runtime_session.runtime_session_id LIMIT ?",
            )
            .all("task-runtime", "runtime-session", 12) as readonly { readonly detail: string }[];
        assert.match(
          primaryPlan.map(({ detail }) => detail).join("\n"),
          /SEARCH runtime_session USING INDEX .*runtime_session.*runtime_session_id/u,
        );
        assert.match(
          taskPlan.map(({ detail }) => detail).join("\n"),
          /SEARCH runtime_session_task_binding USING COVERING INDEX .*task_id.*runtime_session_id/u,
        );
      } finally {
        pageDb.close();
      }
    });
  };

  case2 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      const dispatch = eventFromProviderWitness(
        {
          type: "runtime_dispatch_requested",
          payload: {
            ...(witness("runtime_dispatch_requested").payload as Record<string, unknown>),
            dispatchId: "dispatch-original",
            runtimeSessionId: "runtime-original",
            dispatchKey: `task-review:task-a:execution-a:2:sha256:${"a".repeat(64)}`,
            role: "reviewer",
            agentId: "reviewer-b",
            taskId: "task-a",
            executionId: "execution-a",
            reviewTarget: {
              kind: "task",
              taskId: "task-a",
              executionId: "execution-a",
              digest: `sha256:${"a".repeat(64)}`,
            },
          },
        },
        envelope(1),
      );
      assert.ok(dispatch);
      if (!dispatch || dispatch.type !== "runtime_dispatch_requested") return;
      store.append(bundle(dispatch));
      projection.apply(dispatch);
      const oldKey = dispatch.payload.dispatchKey,
        newKey = `${oldKey}:reviewer:${dispatch.payload.agentId}`;
      assert.equal(projection.readRuntimeDispatchByDispatchKey(oldKey), null);
      const projected = projection.readRuntimeDispatchByDispatchKey(newKey)?.event;
      assert.equal(projected?.opId, dispatch.opId);
      assert.equal(projected?.payload.dispatchId, dispatch.payload.dispatchId);
      assert.equal(projected?.payload.runtimeSessionId, dispatch.payload.runtimeSessionId);
      projection.close();
    });
  };

  case3 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store }),
        current = eventFromProviderWitness(witness("runtime_dispatch_requested"), envelope(1))!;
      assert.equal(current.type, "runtime_dispatch_requested");
      if (current.type !== "runtime_dispatch_requested") return;
      const { dispatchKey, ...currentPayload } = current.payload,
        historical = {
          ...current,
          payload: { ...currentPayload, idempotencyKey: dispatchKey },
        } as unknown as AgentRuntimeEventV1;
      // Write the current shape so the ledger head matches, then re-extract the scalar row from the
      // pre-rename historical `idempotencyKey` bytes to verify unified `dispatch_key` indexing.
      store.append(bundle(current));
      projection.apply(current);
      const db = new DatabaseSync(projection.path);
      try {
        const historicalJson = serializePersistedCanonicalEvent(historical);
        const parsed = JSON.parse(historicalJson) as { readonly payload: { readonly idempotencyKey?: string } };
        db.prepare("UPDATE event_index SET dispatch_key = ? WHERE op_id = ?").run(
          parsed.payload.idempotencyKey ?? "",
          current.opId,
        );
        ensureRuntimeMemberIndex(db);
      } finally {
        db.close();
      }
      const projected = projection.readRuntimeDispatchByDispatchKey(dispatchKey);
      assert.equal(projected?.event.payload.dispatchId, current.payload.dispatchId);
      assert.equal(projected?.event.payload.dispatchKey, dispatchKey);
      assert.equal(Object.hasOwn(projected!.event.payload, "idempotencyKey"), false);
      const planDb = new DatabaseSync(projection.path, { readOnly: true });
      try {
        const plan = planDb
          .prepare(
            "EXPLAIN QUERY PLAN SELECT workspace_revision, dispatch_id FROM event_index WHERE event_schema = 'agent-runtime-event/v1' AND event_type = 'runtime_dispatch_requested' AND dispatch_key = ? ORDER BY workspace_revision LIMIT 1",
          )
          .all(dispatchKey) as readonly { readonly detail: string }[];
        assert.match(
          plan.map(({ detail }) => detail).join("\n"),
          /SEARCH event_index USING (?:COVERING )?INDEX event_index_runtime_dispatch_key/u,
        );
      } finally {
        planDb.close();
      }
      projection.close();
    });
  };

  case4 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        original = makeTaskProjection({ rootDir, eventStore: store });
      const started = eventFromProviderWitness(witness("runtime_session_started"), envelope(1))!;
      const exitedStarted = {
        ...started,
        eventId: "event-runtime-2",
        opId: "op-runtime-2",
        workspaceRevision: 2,
        payload: { ...started.payload, runtimeSessionId: "runtime-session-exited" },
      } as AgentRuntimeEventV1;
      const exited = eventFromProviderWitness(
        { ...witness("runtime_session_exited"), payload: { runtimeSessionId: "runtime-session-exited" } },
        envelope(3),
      )!;
      for (const event of [started, exitedStarted, exited]) {
        store.append(bundle(event));
        original.apply(event);
      }
      assert.equal(original.readRuntimeSession("runtime-session-claude")?.liveness, "live");
      assert.equal(original.readRuntimeSession("runtime-session-exited")?.liveness, "exited");
      const before = store.read().revision;
      const reopened = makeTaskProjection({ rootDir, eventStore: store });
      assert.deepEqual(runtimeState(reopened, "runtime-session-claude"), { liveness: "live", attachable: false });
      assert.deepEqual(runtimeState(reopened, "runtime-session-exited"), { liveness: "exited", attachable: false });
      assert.equal(store.read().revision, before);
      const rebuilt = reopened.rebuild();
      assert.equal(rebuilt.metrics.storeTransactions, 2);
      assert.deepEqual(runtimeState(reopened, "runtime-session-claude"), { liveness: "live", attachable: false });
      assert.deepEqual(runtimeState(reopened, "runtime-session-exited"), { liveness: "exited", attachable: false });
      assert.equal(store.read().revision, before);
      assert.equal(reopened.getEntity("runtime-session", "runtime-session-claude")?.value.semanticState, "running");
      const adopted = eventFromProviderWitness(
        {
          ...witness("heartbeat"),
          type: "runtime_session_liveness_changed",
          payload: { runtimeSessionId: "runtime-session-claude", liveness: "live" },
        },
        envelope(4),
      )!;
      store.append(bundle(adopted));
      reopened.apply(adopted);
      assert.deepEqual(runtimeState(reopened, "runtime-session-claude"), { liveness: "live", attachable: true });
      assert.equal(reopened.read("task-runtime").snapshot.task, null);
    });
  };

  case5 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      const requested = eventFromProviderWitness(witness("runtime_dispatch_requested"), envelope(1))!,
        unknown = eventFromProviderWitness(witness("runtime_dispatch_outcome_unknown"), envelope(2))!;
      for (const event of [requested, unknown]) {
        store.append(bundle(event));
        assert.deepEqual(projection.apply(event).metrics, { storeTransactions: 1, reducedItems: 1 });
        assert.deepEqual(store.readEvent(event.opId), event);
      }
      assert.equal(store.readHead()?.revision, 2);
      assert.deepEqual(
        store.read().events.map((event) => event.type),
        ["runtime_dispatch_requested", "runtime_dispatch_outcome_unknown"],
      );
      assert.equal(projection.readRuntimeSession("runtime-session-claude"), null);
      projection.rebuild();
      assert.equal(projection.readRuntimeSession("runtime-session-claude"), null);
      assert.equal(store.read().revision, 2);
      assert.throws(
        () =>
          eventFromProviderWitness(
            {
              ...witness("runtime_dispatch_requested"),
              payload: {
                ...witness("runtime_dispatch_requested").payload,
                definitionSnapshotRef: "https://unsafe.example/definition",
              },
            },
            envelope(3),
          ),
        /invalid|incomplete|unknown/iu,
      );
      assert.throws(
        () =>
          eventFromProviderWitness(
            {
              ...witness("runtime_dispatch_outcome_unknown"),
              payload: { ...witness("runtime_dispatch_outcome_unknown").payload, retry: true },
            },
            envelope(3),
          ),
        /invalid|incomplete|unknown/iu,
      );
    });
  };

  case6 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store });
      const events = [
        witness("runtime_session_started"),
        witness("runtime_session_outcome_observed"),
        witness("runtime_session_exited"),
      ].map((value, index) => eventFromProviderWitness(value, envelope(index + 1))!);
      for (const event of events) {
        store.append(bundle(event));
        assert.deepEqual(projection.apply(event).metrics, { storeTransactions: 1, reducedItems: 1 });
        assert.deepEqual(store.readEvent(event.opId), event);
      }
      assert.equal(store.readHead()?.revision, 3);
      assert.deepEqual(projection.readRuntimeSession("runtime-session-claude"), {
        runtimeSessionId: "runtime-session-claude",
        instanceId: "claude-fixture",
        installationId: "installation-claude",
        kindId: "claude",
        definitionSnapshotRef: "artifact:runtime-definitions/claude/v1",
        providerSessionId: null,
        transcriptRef: null,
        launchGeneration: 1,
        liveness: "exited",
        attachable: false,
        taskBindings: [],
        outcome: "succeeded",
        exitCode: 0,
        resultRef: "artifact:runtime-result/sha256/bc4e5d54eb57cccf71e6b1e926ea7fe979ee04cdc883ba550ac827f576e89787",
        lastObservedAt: "2026-08-12T00:00:03.000Z",
      });
      const liveness = eventFromProviderWitness(
        {
          ...witness("heartbeat"),
          type: "runtime_session_liveness_changed",
          payload: { runtimeSessionId: "runtime-session-claude", liveness: "live" },
        },
        envelope(4),
      )!;
      assert.throws(() => projection.apply(liveness), /already exited/iu);
      assert.equal(projection.readRuntimeSession("runtime-session-claude")?.liveness, "exited");
      assert.equal(store.read().revision, 3);
      assert.throws(
        () =>
          eventFromProviderWitness(
            {
              ...witness("runtime_session_outcome_observed"),
              payload: { ...witness("runtime_session_outcome_observed").payload, resultRef: "inline result" },
            },
            envelope(4),
          ),
        /invalid|incomplete|unknown/iu,
      );
      assert.throws(
        () =>
          eventFromProviderWitness(
            {
              ...witness("runtime_session_exited"),
              payload: { ...witness("runtime_session_exited").payload, reason: "client supplied" },
            },
            envelope(4),
          ),
        /invalid|incomplete|unknown/iu,
      );
    });
  };

  case7 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "test-repo", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store }),
        started = eventFromProviderWitness(
          {
            ...witness("runtime_session_started"),
            payload: {
              ...witness("runtime_session_started").payload,
              taskBinding: { taskId: "task-pre-launch", executionId: "execution-pre-launch" },
            },
          },
          envelope(1),
        )!,
        bound = eventFromProviderWitness(
          {
            ...witness("runtime_session_task_bound"),
            payload: {
              ...witness("runtime_session_task_bound").payload,
              taskId: "task-pre-launch",
              executionId: "execution-pre-launch",
            },
          },
          envelope(2),
        )!;
      for (const event of [started, bound]) {
        store.append(bundle(event));
        projection.apply(event);
      }
      const session = projection.readRuntimeSession("runtime-session-claude")!;
      assert.deepEqual(session.taskBindings, [
        {
          taskId: "task-pre-launch",
          executionId: "execution-pre-launch",
          providerSessionId: bound.payload.providerSessionId,
          transcriptRef: bound.payload.transcriptRef,
          boundAt: bound.occurredAt,
        },
      ]);
    });
  };

  case8 = () => {
    const bound = eventFromProviderWitness(witness("runtime_session_task_bound"), envelope(1))!;
    for (const forbidden of [
      { credential: "secret" },
      { transcript: "full conversation" },
      { tool: { name: "shell" } },
      { cost: { amount: 1 } },
    ])
      assert.match(
        validateCurrentAgentRuntimeEvent({ ...bound, payload: { ...bound.payload, ...forbidden } }).join("\n"),
        /payload/iu,
      );
    assert.throws(
      () =>
        serializeCanonicalEvent({
          ...bound,
          payload: { ...bound.payload, transcriptRef: "full\nconversation" },
        } as AgentRuntimeEventV1),
      /transcript ref|payload/iu,
    );
    const dispatch = witness("runtime_dispatch_requested");
    assert.throws(
      () =>
        eventFromProviderWitness(
          {
            ...dispatch,
            payload: {
              ...dispatch.payload,
              definitionSnapshot: {
                ...(dispatch.payload.definitionSnapshot as Record<string, unknown>),
                credentialRef: "keychain:forbidden",
              },
            },
          },
          envelope(2),
        ),
      /invalid/iu,
    );
    assert.deepEqual(forbiddenKeys(bound), []);
  };

  case9 = () => {
    const outcome = eventFromProviderWitness(witness("runtime_session_outcome_observed"), envelope(1));
    assert.ok(outcome);
    if (!outcome || outcome.type !== "runtime_session_outcome_observed") return;
    const attempt = { classification: "worker_stop" as const, reason: "historical stop" };
    for (const fallbackState of [null, "scheduled", "exhausted"] as const)
      assert.deepEqual(
        validateCurrentAgentRuntimeEvent({
          ...outcome,
          payload: { ...outcome.payload, attempt: { ...attempt, fallbackState } },
        }),
        [],
      );
    assert.match(
      validateCurrentAgentRuntimeEvent({
        ...outcome,
        payload: { ...outcome.payload, attempt: { ...attempt, unknownField: true } },
      }).join("\n"),
      /metadata/iu,
    );
  };

  case10 = () => {
    const current = eventFromProviderWitness(witness("runtime_dispatch_requested"), envelope(1))!;
    assert.equal(current.type, "runtime_dispatch_requested");
    if (current.type !== "runtime_dispatch_requested") return;
    const { dispatchKey, ...currentPayload } = current.payload;
    const historical = {
      ...current,
      payload: { ...currentPayload, idempotencyKey: dispatchKey },
    } as unknown as AgentRuntimeEventV1;
    const body = serializeCanonicalEventUnchecked(historical);
    assert.equal(parseCanonicalEvent(body).type, "runtime_dispatch_requested");
    assert.match(validateCurrentAgentRuntimeEvent(historical).join("\n"), /payload fields are incomplete or unknown/iu);
    // Forward compatibility (canonical-event-forward-compat contract): unknown fields are ignored in both spellings.
    assert.equal(
      parseCanonicalEvent(
        serializeCanonicalEventUnchecked({
          ...historical,
          payload: { ...historical.payload, futureField: true },
        } as AgentRuntimeEventV1),
      ).type,
      "runtime_dispatch_requested",
    );
    for (const payload of [
      { ...historical.payload, dispatchKey },
      { ...historical.payload, idempotencyKey: "" },
    ]) {
      assert.throws(
        () => parseCanonicalEvent(serializeCanonicalEventUnchecked({ ...historical, payload } as AgentRuntimeEventV1)),
        /payload fields are incomplete or unknown|identity is invalid/iu,
      );
    }
  };

  case11 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "runtime-history", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store }),
        requestedBase = witness("runtime_dispatch_requested"),
        startedBase = witness("runtime_session_started"),
        outcomeBase = witness("runtime_session_outcome_observed");
      for (const [index, dispatchId] of ["dispatch_history_1", "dispatch_history_2"].entries()) {
        const requested = eventFromProviderWitness(
            {
              ...requestedBase,
              payload: {
                ...requestedBase.payload,
                dispatchId,
                runtimeSessionId: `runtime-history-${index}`,
                startedAt: `2026-09-0${index + 1}T00:00:00.000Z`,
                ...(index === 1 ? { resumedFromDispatchId: "dispatch_history_1" } : {}),
                taskId: "task-history",
                executionId: "execution-history",
                agentId: "agent-history",
                cwd: "/private/runtime-history-example",
                attemptGroupId: "attempt-history",
                attemptIndex: index,
              },
            },
            envelope(index * 3 + 1),
          )!,
          started = eventFromProviderWitness(
            {
              ...startedBase,
              payload: { ...startedBase.payload, runtimeSessionId: `runtime-history-${index}` },
            },
            envelope(index * 3 + 2),
          )!,
          outcome = eventFromProviderWitness(
            {
              ...outcomeBase,
              payload: {
                ...outcomeBase.payload,
                runtimeSessionId: `runtime-history-${index}`,
                dispatchId,
                endedAt: `2026-09-0${index + 1}T00:01:00.000Z`,
                runtimeMetrics: {
                  inputTokens: index + 1,
                  cacheReadTokens: 0,
                  outputTokens: 2,
                  totalTokens: index + 3,
                  toolCallCount: 1,
                  usageUnavailable: false,
                },
              },
            },
            envelope(index * 3 + 3),
          )!;
        for (const event of [requested, started, outcome]) {
          store.append(bundle(event));
          projection.apply(event);
        }
      }
      // A later event may omit startedAt: it must win on its occurredAt fallback instead of losing
      // to an older event that happened to carry startedAt.
      const unstarted = eventFromProviderWitness(
        {
          ...requestedBase,
          payload: {
            ...requestedBase.payload,
            dispatchId: "dispatch_unstarted",
            runtimeSessionId: "runtime-unstarted",
            taskId: "task-history-unstarted",
            executionId: "execution-unstarted",
            agentId: "agent-unstarted",
          },
        },
        { ...envelope(7), occurredAt: "2026-09-03T00:00:00.000Z" },
      )!;
      store.append(bundle(unstarted));
      projection.apply(unstarted);
      assert.deepEqual(
        projection
          .readLatestRuntimeDispatchesByTaskIds(["task-history", "task-history-unstarted"])
          .map(({ payload }) => payload.dispatchId),
        ["dispatch_history_2", "dispatch_unstarted"],
      );
      assert.equal(projection.readRuntimeDispatchById("dispatch_history_1")?.metrics?.totalTokens, 3);
      assert.equal(
        projection.readRuntimeDispatchByResumeSource("dispatch_history_1")?.event.payload.dispatchId,
        "dispatch_history_2",
      );
      assert.equal(projection.readRuntimeDispatchesByTaskExecution("task-history", "execution-history").length, 2);
      assert.deepEqual(
        projection
          .readRuntimeDispatchesByTaskIds(["task-history", "missing-task"])
          .map(({ payload }) => payload.dispatchId),
        ["dispatch_history_1", "dispatch_history_2"],
      );
      // The aggregate read returns one newest dispatch per task (startedAt desc), not the history.
      assert.deepEqual(
        projection
          .readLatestRuntimeDispatchesByTaskIds(["task-history", "missing-task"])
          .map(({ payload }) => payload.dispatchId),
        ["dispatch_history_2"],
      );
      assert.deepEqual(projection.readLatestRuntimeDispatchesByTaskIds(["missing-task"]), []);
      assert.equal(
        projection.readLatestRuntimeDispatchBySession("runtime-history-0")?.payload.dispatchId,
        "dispatch_history_1",
      );
      assert.equal(projection.readLatestRuntimeDispatchBySession("missing-session"), null);
      assert.throws(() => projection.readLatestRuntimeDispatchesByTaskIds([]), /1\.\.500/u);
      assert.throws(
        () => projection.readLatestRuntimeDispatchesByTaskIds(["task-history", "task-history"]),
        /1\.\.500/u,
      );
      assert.deepEqual(
        projection.readRuntimeDispatchEventsBySession("runtime-history-0").map(({ payload }) => payload.dispatchId),
        ["dispatch_history_1"],
      );
      assert.deepEqual(
        projection
          .readRuntimeDispatchByDispatchIdPrefix("dispatch_history_", 10)
          .map(({ event }) => event.payload.dispatchId),
        ["dispatch_history_1", "dispatch_history_2"],
      );
      assert.equal(projection.countRuntimeDispatchesByAgent("agent-history"), 2);
      assert.equal(projection.countRuntimeDispatchesByAgent("missing-agent"), 0);
      assert.deepEqual(projection.readRuntimeDispatchAgentTaskEdges(), [
        {
          dispatchId: "dispatch_history_1",
          taskId: "task-history",
          agentId: "agent-history",
          startedAt: "2026-09-01T00:00:00.000Z",
        },
        {
          dispatchId: "dispatch_unstarted",
          taskId: "task-history-unstarted",
          agentId: "agent-unstarted",
          startedAt: "2026-09-03T00:00:00.000Z",
        },
      ]);
      for (const keyed of [
        projection.readRuntimeDispatchesByTaskIds(["task-history"]),
        projection.readLatestRuntimeDispatchesByTaskIds(["task-history"]),
        projection.readRuntimeDispatchEventsBySession("runtime-history-0"),
        projection.readRuntimeDispatchByDispatchIdPrefix("dispatch_history_", 10).map(({ event }) => event),
      ])
        assert.ok(
          keyed.every(({ payload }) => !("cwd" in payload)),
          "keyed dispatch reads must apply the public dispatch mapper",
        );
      assert.equal("cwd" in projection.readRuntimeDispatchById("dispatch_history_1")!.event.payload, false);
      assert.equal("cwd" in projection.readRuntimeDispatchesBySession("runtime-history-0")[0]!.event.payload, false);
      assert.equal(projection.readRuntimeDispatchesByAttemptGroup("attempt-history").length, 2);
      const first = projection.readRuntimeDispatchPage({ startedAtGte: "2026-09-01T00:00:00.000Z", limit: 1 });
      assert.equal(first.done, false);
      assert.ok(first.nextCursor);
      const second = projection.readRuntimeDispatchPage({
        startedAtGte: "2026-09-01T00:00:00.000Z",
        cursor: first.nextCursor,
        limit: 1,
      });
      assert.equal(second.done, false);
      assert.ok(second.nextCursor);
      assert.equal(second.rows[0]?.event.payload.dispatchId, "dispatch_history_2");
      const third = projection.readRuntimeDispatchPage({
        startedAtGte: "2026-09-01T00:00:00.000Z",
        cursor: second.nextCursor,
        limit: 1,
      });
      assert.equal(third.done, true);
      assert.equal(third.nextCursor, null);
      assert.deepEqual(
        third.rows.map(({ event }) => [event.payload.dispatchId, event.occurredAt]),
        [["dispatch_unstarted", "2026-09-03T00:00:00.000Z"]],
      );
    });
  };

  case12 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "runtime-race", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store }),
        requestedBase = witness("runtime_dispatch_requested");
      for (const [index, payload] of [
        {
          dispatchId: "dispatch_race_old",
          startedAt: "2026-09-01T10:00:00.000Z",
        },
        { dispatchId: "dispatch_race_new" },
      ].entries()) {
        const raced = eventFromProviderWitness(
          {
            ...requestedBase,
            payload: {
              ...requestedBase.payload,
              ...payload,
              runtimeSessionId: `runtime-race-${index}`,
              taskId: "task-race",
              executionId: "execution-race",
              agentId: "agent-race",
            },
          },
          { ...envelope(index + 1), occurredAt: `2026-09-0${index + 1}T11:00:00.000Z` },
        )!;
        store.append(bundle(raced));
        projection.apply(raced);
      }
      assert.deepEqual(
        projection.readLatestRuntimeDispatchesByTaskIds(["task-race"]).map(({ payload }) => payload.dispatchId),
        ["dispatch_race_new"],
      );
    });
  };

  case13 = async () => {
    await withTempStoreAsync(async (rootDir) => {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "runtime-member", rootDir }),
        projection = makeTaskProjection({ rootDir, eventStore: store }),
        requestedBase = witness("runtime_dispatch_requested"),
        startedBase = witness("runtime_session_started"),
        boundBase = witness("runtime_session_task_bound"),
        memberEnvelope = (revision: number) => ({
          ...envelope(revision),
          occurredAt: `2026-09-12T${String(Math.floor(revision / 60)).padStart(2, "0")}:${String(revision % 60).padStart(2, "0")}:00.000Z`,
        });
      // Sessions carry the grouping ingredients the daemon normalizes: one binding, two bindings,
      // no binding, and a decision review that outranks the session's task bindings.
      const sessions = [
          { runtimeSessionId: "runtime-member-a", bindings: ["task-a"] },
          { runtimeSessionId: "runtime-member-ab", bindings: ["task-a", "task-b"] },
          { runtimeSessionId: "runtime-member-bare", bindings: [] },
          { runtimeSessionId: "runtime-member-decision", bindings: ["task-c"] },
          { runtimeSessionId: "runtime-member-nostart", bindings: ["task-a"] },
          { runtimeSessionId: "runtime-member-squad", bindings: ["task-d"] },
          { runtimeSessionId: "runtime-member-luna", bindings: ["task-a"] },
        ],
        dispatches: {
          dispatchId: string;
          sessionId: string;
          startedAt: string | null;
          taskId?: string;
          agentId?: string;
          squadId?: string;
          decisionId?: string;
          occurredAt?: string;
        }[] = [
          {
            dispatchId: "dispatch_terra_1",
            sessionId: "runtime-member-a",
            startedAt: "2026-09-01T00:00:00.000Z",
            taskId: "task-a",
            agentId: "terra",
          },
          {
            dispatchId: "dispatch_terra_2",
            sessionId: "runtime-member-ab",
            startedAt: "2026-09-02T00:00:00.000Z",
            taskId: "task-b",
            agentId: "terra",
          },
          {
            dispatchId: "dispatch_terra_3",
            sessionId: "runtime-member-bare",
            startedAt: "2026-09-06T00:00:00.000Z",
            agentId: "terra",
          },
          {
            dispatchId: "dispatch_terra_4",
            sessionId: "runtime-member-decision",
            startedAt: "2026-09-03T00:00:00.000Z",
            taskId: "task-c",
            agentId: "terra",
          },
          {
            dispatchId: "dispatch_terra_5",
            sessionId: "runtime-member-decision",
            startedAt: "2026-09-04T00:00:00.000Z",
            taskId: "task-c",
            agentId: "terra",
            decisionId: "dec_MEMBER_REVIEW",
          },
          {
            dispatchId: "dispatch_terra_nostart",
            sessionId: "runtime-member-nostart",
            startedAt: null,
            taskId: "task-a",
            agentId: "terra",
            occurredAt: "2026-09-07T00:00:00.000Z",
          },
          {
            dispatchId: "dispatch_squad_1",
            sessionId: "runtime-member-squad",
            startedAt: "2026-09-08T00:00:00.000Z",
            taskId: "task-d",
            squadId: "squad-x",
          },
          {
            dispatchId: "dispatch_luna_1",
            sessionId: "runtime-member-luna",
            startedAt: "2026-09-09T00:00:00.000Z",
            taskId: "task-a",
            agentId: "luna",
          },
          { dispatchId: "dispatch_bare_1", sessionId: "runtime-member-unowned", startedAt: "2026-09-10T00:00:00.000Z" },
        ];
      let revision = 1;
      for (const session of sessions) {
        const started = eventFromProviderWitness(
            {
              ...startedBase,
              payload: { ...startedBase.payload, runtimeSessionId: session.runtimeSessionId },
            },
            memberEnvelope(revision),
          )!,
          events = [
            started,
            ...session.bindings.map(
              (taskId) =>
                eventFromProviderWitness(
                  {
                    ...boundBase,
                    payload: {
                      ...boundBase.payload,
                      runtimeSessionId: session.runtimeSessionId,
                      taskId,
                      executionId: `exec-${session.runtimeSessionId}-${taskId}`,
                    },
                  },
                  memberEnvelope(revision + session.bindings.indexOf(taskId) + 1),
                )!,
            ),
          ];
        revision += events.length;
        for (const event of events) {
          store.append(bundle(event));
          projection.apply(event);
        }
      }
      for (const dispatch of dispatches) {
        const event = eventFromProviderWitness(
          {
            ...requestedBase,
            payload: {
              ...requestedBase.payload,
              dispatchId: dispatch.dispatchId,
              runtimeSessionId: dispatch.sessionId,
              ...(dispatch.startedAt === null ? {} : { startedAt: dispatch.startedAt }),
              ...(dispatch.taskId === undefined
                ? {}
                : { taskId: dispatch.taskId, executionId: `exec-${dispatch.dispatchId}` }),
              ...(dispatch.agentId === undefined ? {} : { agentId: dispatch.agentId, agentName: dispatch.agentId }),
              ...(dispatch.squadId === undefined ? {} : { squadId: dispatch.squadId }),
              ...(dispatch.decisionId === undefined
                ? {}
                : {
                    reviewTarget: {
                      kind: "decision",
                      decisionId: dispatch.decisionId,
                      digest: "a".repeat(64),
                    },
                  }),
            },
          },
          {
            ...memberEnvelope(revision),
            ...(dispatch.occurredAt === undefined ? {} : { occurredAt: dispatch.occurredAt }),
          },
        )!;
        store.append(bundle(event));
        projection.apply(event);
        revision += 1;
      }
      const firstTwo = projection.readRuntimeDispatchesByMember({ agentId: "terra", limit: 2 });
      assert.deepEqual(
        firstTwo.rows.map((row) => row.payload.dispatchId),
        ["dispatch_terra_nostart", "dispatch_terra_3"],
      );
      assert.equal(firstTwo.truncated, true);
      assert.deepEqual(firstTwo.sessions, [
        { runtimeSessionId: "runtime-member-a", taskIds: ["task-a"], latestDecisionId: null },
        { runtimeSessionId: "runtime-member-ab", taskIds: ["task-a", "task-b"], latestDecisionId: null },
        { runtimeSessionId: "runtime-member-bare", taskIds: [], latestDecisionId: null },
        { runtimeSessionId: "runtime-member-decision", taskIds: ["task-c"], latestDecisionId: "dec_MEMBER_REVIEW" },
        { runtimeSessionId: "runtime-member-nostart", taskIds: ["task-a"], latestDecisionId: null },
      ]);
      const all = projection.readRuntimeDispatchesByMember({ agentId: "terra", limit: 10 });
      assert.equal(all.truncated, false);
      assert.deepEqual(
        all.rows.map((row) => row.payload.dispatchId),
        [
          "dispatch_terra_nostart",
          "dispatch_terra_3",
          "dispatch_terra_5",
          "dispatch_terra_4",
          "dispatch_terra_2",
          "dispatch_terra_1",
        ],
      );
      assert.deepEqual(all.sessions, firstTwo.sessions);
      const squad = projection.readRuntimeDispatchesByMember({ squadId: "squad-x", limit: 5 });
      assert.deepEqual(
        squad.rows.map((row) => row.payload.dispatchId),
        ["dispatch_squad_1"],
      );
      assert.deepEqual(squad.sessions, [
        { runtimeSessionId: "runtime-member-squad", taskIds: ["task-d"], latestDecisionId: null },
      ]);
      assert.throws(() => projection.readRuntimeDispatchesByMember({ agentId: "terra", limit: 5, squadId: "squad-x" }));
      assert.throws(() => projection.readRuntimeDispatchesByMember({ limit: 5 }));
      assert.throws(() => projection.readRuntimeDispatchesByMember({ agentId: "terra", limit: 0 }));
      assert.throws(() => projection.readRuntimeDispatchesByMember({ agentId: "terra", limit: 501 }));
    });
  };

  function witness(type: AgentRuntimeEventType | "heartbeat"): ProviderWitnessV1 {
    const value = claude.witnesses.find((candidate) => candidate.type === type);
    if (value === undefined) throw new Error(`missing ${type} witness`);
    return value;
  }
  function eventFromProviderWitness(
    input: ProviderWitnessV1,
    binding: ReturnType<typeof envelope>,
  ): AgentRuntimeEventV1 | null {
    if (input.type === "heartbeat") return null;
    const event = {
      schema: "agent-runtime-event/v1",
      eventId: binding.eventId,
      workspaceRevision: binding.workspaceRevision,
      opId: binding.opId,
      actor: binding.actor,
      source: binding.source,
      occurredAt: binding.occurredAt,
      type: input.type,
      payload:
        input.type === "runtime_installation_observed"
          ? {
              ...input.payload,
              protocolFamily: "claude-compatible",
              discoverySource: "wrapper",
              hostRef: binding.hostRef,
            }
          : input.payload,
    } as AgentRuntimeEventV1;
    const errors = validateCurrentAgentRuntimeEvent(event);
    if (errors.length > 0) throw new Error(errors.join("; "));
    return event;
  }
  function runtimeState(
    projection: ReturnType<typeof makeTaskProjection>,
    runtimeSessionId: string,
  ): { readonly liveness: string; readonly attachable: boolean } | null {
    const session = projection.readRuntimeSession(runtimeSessionId);
    return session === null ? null : { liveness: session.liveness, attachable: session.attachable };
  }
  const FIXTURE_RESULT_TEXT = "fixture result"; // sha256 bc4e5d54eb57cccf71e6b1e926ea7fe979ee04cdc883ba550ac827f576e89787, matches both fixtures' runtime_session_outcome_observed.payload.result
  function bundle(event: AgentRuntimeEventV1): CanonicalWriteBundle {
    return {
      event,
      plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
      blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: FIXTURE_RESULT_TEXT })),
    };
  }
  function forbiddenKeys(value: unknown, found: string[] = []): string[] {
    if (Array.isArray(value)) {
      for (const item of value) forbiddenKeys(item, found);
      return found;
    }
    if (typeof value !== "object" || value === null) return found;
    for (const [key, nested] of Object.entries(value)) {
      if (["credential", "transcript", "transcriptBody", "tool", "cost", "stdout", "stderr"].includes(key))
        found.push(key);
      forbiddenKeys(nested, found);
    }
    return found;
  }
  function initRepo(rootDir: string): void {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Runtime Test");
    git(rootDir, "config", "user.email", "runtime@example.invalid");
    git(rootDir, "commit", "--allow-empty", "-qm", "base");
  }
  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }

  {
    // Consolidated from packages/storage/test/store/dispatch-lifecycle-projection.test.ts

    function initRepo(rootDir: string): void {
      for (const args of [
        ["init", "-q"],
        ["config", "user.name", "Lifecycle Test"],
        ["config", "user.email", "lifecycle@example.invalid"],
        ["commit", "--allow-empty", "-qm", "base"],
      ])
        execFileSync("git", ["-C", rootDir, ...args]);
    }

    case14 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const store = makeTaskEventStore({ repoId: "dispatch-lifecycle", rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore: store });
        for (const event of history()) {
          store.append({
            event,
            plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
            blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: "" })),
          });
          projection.apply(event);
        }
        const online = snapshot(projection),
          onlineDigest = projection.readStateDigest();
        assert.equal(online.active.status, "ready");
        assert.ok(online.active.status === "ready");
        const agy = online.active.rows.find(({ attempt }) => attempt.dispatchId === "dispatch-a2")!;
        assert.equal(agy.attempt.kindId, "agy");
        assert.equal(agy.policy.processAlive, true);
        assert.equal(agy.policy.canSteer, false);
        assert.deepEqual(
          online.active.rows.map((row) => [
            row.attemptGroupId,
            row.groupPhase,
            row.attempt.dispatchId,
            row.policy.capacityDisposition,
          ]),
          [
            ["dispatch-a", "running", "dispatch-a2", "busy"],
            ["dispatch-b", "running", "dispatch-b", "recovering"],
          ],
        );
        assert.ok(online.points.status === "ready");
        assert.deepEqual(
          online.points.rows.map((row) => [row.attempt.dispatchId, row.attempt.phase, row.groupPhase]).sort(),
          [
            ["dispatch-a", "closed", "running"],
            ["dispatch-c", "closed", "closed"],
          ],
        );
        assert.ok(online.session.status === "ready");
        assert.equal(online.session.rows[0]?.attempt.process, "unknown");
        const projectionPath = projection.path;
        projection.close();

        // A cache written before the lifecycle tables existed, or advanced by an older binary.
        const db = new DatabaseSync(projectionPath);
        db.exec(
          "DROP TABLE dispatch_lifecycle_group; DROP TABLE dispatch_lifecycle_attempt; DROP TABLE dispatch_lifecycle_task_lease; DROP TABLE dispatch_lifecycle_cursor;",
        );
        db.close();
        const reopened = makeTaskProjection({ rootDir, eventStore: store, projectionPath });
        assert.deepEqual(snapshot(reopened), online);
        assert.equal(reopened.readStateDigest(), onlineDigest);

        // A cache folded by the previous lifecycle model (no execution column, no model version): a
        // reader sees it pending, never an empty ready page, and reopening refolds it.
        reopened.close();
        const previousModel = new DatabaseSync(projectionPath);
        previousModel.exec(`
        DROP TABLE dispatch_lifecycle_group; DROP TABLE dispatch_lifecycle_attempt;
        DROP TABLE dispatch_lifecycle_task_lease; DROP TABLE dispatch_lifecycle_cursor;
        CREATE TABLE dispatch_lifecycle_group (attempt_group_id TEXT PRIMARY KEY, phase TEXT NOT NULL,
          current_instance_id TEXT NOT NULL, revision INTEGER NOT NULL, group_json TEXT NOT NULL);
        CREATE TABLE dispatch_lifecycle_attempt (runtime_session_id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL,
          attempt_group_id TEXT NOT NULL);
        CREATE TABLE dispatch_lifecycle_cursor (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), revision INTEGER NOT NULL);
        INSERT INTO dispatch_lifecycle_cursor VALUES (1, 999);`);
        assert.equal(
          readDispatchLifecycleRows(previousModel, { by: "active", limit: 10 }, { watermark: 13, sourceRevision: 13 })
            .status,
          "pending",
        );
        previousModel.close();
        const refolded = makeTaskProjection({ rootDir, eventStore: store, projectionPath });
        assert.deepEqual(snapshot(refolded), online);
        assert.equal(refolded.readStateDigest(), onlineDigest);
        refolded.close();

        // Rewinding the fold cursor replays already folded events: the reducer accepts each once.
        const rewound = new DatabaseSync(projectionPath);
        rewound.exec("UPDATE dispatch_lifecycle_cursor SET revision = 0");
        rewound.close();
        const replayed = makeTaskProjection({ rootDir, eventStore: store, projectionPath });
        assert.deepEqual(snapshot(replayed), online);
        assert.equal(replayed.readStateDigest(), onlineDigest);

        // A cold rebuild from the event store reaches the same rows.
        replayed.rebuild();
        assert.deepEqual(snapshot(replayed), online);
        assert.equal(replayed.readStateDigest(), onlineDigest);
        replayed.close();
        await store.drain();
      });
    };

    case15 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const store = makeTaskEventStore({ repoId: "dispatch-owner-abandonment", rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore: store }),
          admitted = requested("abandoned-dispatch", "abandoned-session"),
          running = started("abandoned-session"),
          terminal = outcome("abandoned-session", "unknown");
        assert.ok(terminal.type === "runtime_session_outcome_observed");
        const events = [
          admitted,
          running,
          { ...terminal, payload: { ...terminal.payload, reasonCode: "ruling_resolved" } },
        ];
        for (const [index, input] of events.entries()) {
          const revision = index + 1;
          const event = {
            ...input,
            eventId: `event-lifecycle-${revision}`,
            opId: `op-lifecycle-${revision}`,
            workspaceRevision: revision,
          };
          store.append({
            event,
            plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
            blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: "" })),
          });
          projection.apply(event);
        }
        const query = { by: "session" as const, runtimeSessionId: "abandoned-session" },
          online = projection.readDispatchLifecycle(query),
          projectionPath = projection.path;
        assert.ok(online.status === "ready");
        assert.equal(online.rows[0]?.groupPhase, "closed");
        assert.equal(online.rows[0]?.attempt.stopProof, "unproven");
        projection.close();
        // Cache rows captured by folding these events with origin/main bc4c1891fe (model v7).
        const db = new DatabaseSync(projectionPath);
        db.exec(`
        DELETE FROM dispatch_lifecycle_cursor;
        INSERT INTO dispatch_lifecycle_cursor VALUES (1, 3, 7);
        DELETE FROM dispatch_lifecycle_attempt;
        INSERT INTO dispatch_lifecycle_attempt VALUES ('abandoned-session', 'abandoned-dispatch', 'abandoned-dispatch');
        DELETE FROM dispatch_lifecycle_group;
      `);
        db.prepare(
          `
        INSERT INTO dispatch_lifecycle_group
          (attempt_group_id, phase, current_instance_id, current_execution_id, current_task_id, revision, group_json)
        VALUES ('abandoned-dispatch', 'closed', 'codex-fixture', NULL, NULL, 3, ?)
      `,
        ).run(
          JSON.stringify({
            attemptGroupId: "abandoned-dispatch",
            phase: "closed",
            currentDispatchId: "abandoned-dispatch",
            attempts: [
              {
                dispatchId: "abandoned-dispatch",
                runtimeSessionId: "abandoned-session",
                instanceId: "codex-fixture",
                kindId: "codex",
                fence: { owner: "node:node-a", verified: true, token: 1, epoch: 1 },
                reservation: {
                  reservationId: "codex-fixture/abandoned-dispatch",
                  instanceId: "codex-fixture",
                  owner: "node:node-a",
                },
                task: null,
                workspaceRef: null,
                phase: "closed",
                process: "alive",
                stopProof: "proven_stopped",
                outcome: "unknown",
                admittedRevision: 1,
                eventIds: ["event-lifecycle-1", "event-lifecycle-2", "event-lifecycle-3"],
              },
            ],
            successor: { admissible: true, dueAt: null },
            ruling: null,
            delivery: { status: "unregistered", targetRef: null, targetDigest: null, registeredRevision: null },
            revision: 3,
          }),
        );
        db.close();
        const reopened = makeTaskProjection({ rootDir, eventStore: store, projectionPath });
        assert.deepEqual(reopened.readDispatchLifecycle(query), online);
        reopened.close();
        await store.drain();
      });
    };

    case16 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const store = makeTaskEventStore({ repoId: "dispatch-lifecycle-page", rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore: store });
        for (const event of history()) {
          store.append({
            event,
            plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId),
            blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: "" })),
          });
          projection.apply(event);
        }
        const first = projection.readDispatchLifecycle({ by: "active", limit: 1 });
        assert.ok(first.status === "ready");
        assert.deepEqual(
          first.rows.map((row) => row.attemptGroupId),
          ["dispatch-a"],
        );
        assert.equal(first.nextCursor, "dispatch-a");
        const second = projection.readDispatchLifecycle({ by: "active", limit: 1, cursor: first.nextCursor! });
        assert.ok(second.status === "ready");
        assert.deepEqual([second.rows.map((row) => row.attemptGroupId), second.nextCursor], [["dispatch-b"], null]);
        const dispatchIds = Array.from({ length: 101 }, (_, index) => `dispatch-${index}`);
        dispatchIds.push("dispatch-a", "dispatch-c");
        assert.throws(
          () =>
            projection.readDispatchLifecycle({
              by: "dispatch",
              dispatchIds,
            }),
          /at most 100 ids/u,
        );
        assert.deepEqual(
          projection.readDispatchLifecycle({ by: "dispatch-batch", dispatchIds }),
          projection.readDispatchLifecycle({ by: "dispatch", dispatchIds: ["dispatch-a", "dispatch-c"] }),
        );
        projection.close();
        await store.drain();
      });
    };

    case17 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const store = makeTaskEventStore({ repoId: "fallback-lifecycle", rootDir });
        const projection = makeTaskProjection({ rootDir, eventStore: store });
        const append = (event: ReturnType<typeof requested>) => {
          const accepted = { ...event, workspaceRevision: (store.readHead()?.revision ?? 0) + 1 };
          store.append({
            event: accepted,
            plan: canonicalEventWritePlan(accepted, "agent-runtime/v1", accepted.opId),
            blobs: runtimeEventContentClaims(accepted).map((claim) => ({ ...claim, body: "" })),
          });
          projection.apply(accepted);
        };
        const plan = { notBeforeAt: "2099-01-01T00:00:00.000Z", nextProvider: { instance: "codex-fixture" } };
        append(requested("d-fallback", "s-fallback"));
        append(started("s-fallback"));
        append(runtimeEvent("runtime_session_exited", { runtimeSessionId: "s-fallback" }));
        append(
          outcome("s-fallback", "failed", {
            classification: "provider_fault",
            reason: "fault",
            fallbackState: "scheduled",
            fallbackSchedule: plan,
          }),
        );
        const query = { by: "group", attemptGroupId: "d-fallback" } as const;
        const scheduled = projection.readDispatchLifecycle(query);
        assert.ok(scheduled.status === "ready");
        assert.equal(scheduled.rows[0]?.policy.groupSettled, false);
        assert.deepEqual(scheduled.rows[0]?.successor.schedule, plan);
        projection.rebuild();
        assert.deepEqual(projection.readDispatchLifecycle(query), scheduled);
        append(
          outcome("s-fallback", "failed", {
            classification: "provider_fault",
            reason: "fault",
            fallbackState: "exhausted",
          }),
        );
        const exhausted = projection.readDispatchLifecycle(query);
        assert.ok(exhausted.status === "ready");
        assert.equal(exhausted.rows[0]?.policy.groupSettled, true);
        assert.equal(exhausted.rows[0]?.policy.fallbackPending, false);
        projection.rebuild();
        assert.deepEqual(projection.readDispatchLifecycle(query), exhausted);
        projection.close();
        const reopened = makeTaskProjection({ rootDir, eventStore: store });
        assert.deepEqual(reopened.readDispatchLifecycle(query), exhausted);
        reopened.close();
        await store.drain();
      });
    };

    case18 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const store = makeTaskEventStore({ repoId: "dispatch-lifecycle-terminal", rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore: store });
        appendTaskTerminalLifecycleHistory(store, (event) => projection.apply(event));

        const active = projection.readDispatchLifecycle({ by: "active", limit: 20 });
        assert.ok(active.status === "ready");
        assert.deepEqual(
          active.rows.map((row) => [row.attemptGroupId, row.groupPhase, row.attempt.phase, row.attempt.stopProof]),
          [
            ["d-live", "running", "running", "unproven"],
            ["d-live-rev", "running", "running", "unproven"],
            ["d-nonterm", "waiting_backoff", "closed", "proven_stopped"],
          ],
        );
        assert.deepEqual(
          projection.readRuntimeSessions({ nonExitedOnly: true }).map((session) => session.runtimeSessionId),
          ["s-live", "s-live-rev", "s-nonterm"],
          "ACTIVE_LIFECYCLE_SESSIONS_SQL must exclude archived/completed historical orphans",
        );

        const closed = projection.readDispatchLifecycle({
          by: "dispatch",
          dispatchIds: [
            "d-arch-rev",
            "d-archive",
            "d-cancel",
            "d-done",
            "d-orphan-rev",
            "d-replace",
            "d-retire",
            "d-supersede",
            "d-unk",
          ],
        });
        assert.ok(closed.status === "ready");
        assert.deepEqual(
          closed.rows.map((row) => [row.attemptGroupId, row.groupPhase, row.ruling, row.successor.admissible]),
          [
            ["d-arch-rev", "closed", null, false],
            ["d-archive", "closed", null, false],
            ["d-cancel", "closed", null, false],
            ["d-done", "closed", null, false],
            ["d-orphan-rev", "closed", null, false],
            ["d-replace", "closed", null, false],
            ["d-retire", "closed", null, false],
            ["d-supersede", "closed", null, false],
            ["d-unk", "closed", null, false],
          ],
        );

        const projectionPath = projection.path;
        projection.close();

        // Verify bounded partial task index and v5/v10 upgrade refold.
        const inspectDb = new DatabaseSync(projectionPath);
        const plan = inspectDb
          .prepare(
            "EXPLAIN QUERY PLAN SELECT attempt_group_id FROM dispatch_lifecycle_group WHERE phase <> 'closed' AND current_task_id = ? ORDER BY attempt_group_id",
          )
          .all("task-nonterm") as Array<{ detail: string }>;
        assert.ok(
          plan.some((row) => row.detail.includes("dispatch_lifecycle_active_task")),
          `expected dispatch_lifecycle_active_task index usage, got ${JSON.stringify(plan)}`,
        );
        const indexedTasks = (
          inspectDb
            .prepare(
              "SELECT attempt_group_id, current_task_id FROM dispatch_lifecycle_group WHERE phase <> 'closed' ORDER BY attempt_group_id",
            )
            .all() as Array<{ attempt_group_id: string; current_task_id: string | null }>
        ).map((row) => ({ ...row }));
        assert.deepEqual(indexedTasks, [
          { attempt_group_id: "d-live", current_task_id: "task-live" },
          { attempt_group_id: "d-live-rev", current_task_id: "task-live-rev" },
          { attempt_group_id: "d-nonterm", current_task_id: "task-nonterm" },
        ]);

        inspectDb.exec(`
        DROP TABLE dispatch_lifecycle_group; DROP TABLE dispatch_lifecycle_attempt;
        DROP TABLE dispatch_lifecycle_task_lease; DROP TABLE dispatch_lifecycle_cursor;
        CREATE TABLE dispatch_lifecycle_group (attempt_group_id TEXT PRIMARY KEY, phase TEXT NOT NULL,
          current_instance_id TEXT NOT NULL, current_execution_id TEXT, revision INTEGER NOT NULL, group_json TEXT NOT NULL);
        CREATE TABLE dispatch_lifecycle_attempt (runtime_session_id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL,
          attempt_group_id TEXT NOT NULL);
        CREATE TABLE dispatch_lifecycle_task_lease (task_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE dispatch_lifecycle_cursor (singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          revision INTEGER NOT NULL, model_version INTEGER NOT NULL);
        INSERT INTO dispatch_lifecycle_group VALUES ('d-archive', 'awaiting_ruling', 'codex-fixture', 'exec-archive', 999, '{}');
        INSERT INTO dispatch_lifecycle_group VALUES ('d-orphan-rev', 'running', 'codex-fixture', 'exec-orphan-rev', 999, '{}');
        INSERT INTO dispatch_lifecycle_cursor VALUES (1, 999, 10);`);
        assert.equal(
          readDispatchLifecycleRows(inspectDb, { by: "active", limit: 10 }, { watermark: 999, sourceRevision: 999 })
            .status,
          "pending",
        );
        inspectDb.close();

        const upgraded = makeTaskProjection({ rootDir, eventStore: store, projectionPath });
        assert.deepEqual(upgraded.readDispatchLifecycle({ by: "active", limit: 20 }), active);
        assert.deepEqual(
          upgraded.readDispatchLifecycle({
            by: "dispatch",
            dispatchIds: [
              "d-arch-rev",
              "d-archive",
              "d-cancel",
              "d-done",
              "d-orphan-rev",
              "d-replace",
              "d-retire",
              "d-supersede",
              "d-unk",
            ],
          }),
          closed,
        );
        upgraded.close();
        await store.drain();
      });
    };
  }

  return {
    case0,
    case1,
    case2,
    case3,
    case4,
    case5,
    case6,
    case7,
    case8,
    case9,
    case10,
    case11,
    case12,
    case13,
    case14,
    case15,
    case16,
    case17,
    case18,
  };
}
