// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeTaskProjection } from "@harness-anything/storage";
import { makeSqliteTaskEventStore } from "@harness-anything/storage/sqlite";
import { eventObjectTarget, type AgentRuntimeEventV1, type FrozenWritePlan } from "@harness-anything/kernel";
import { makeAgentRuntimeReadModel } from "../src/daemon-host/agent-runtime-read.ts";
import { cloneGoldenGitRepo, cloneGoldenSqliteStoreFiles } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("runtime lifecycle cursors stay at the projection cut while the canonical stream is ahead", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-read-cut-"));
  let projection: ReturnType<typeof makeTaskProjection> | undefined,
    store: ReturnType<typeof makeSqliteTaskEventStore> | undefined;
  try {
    initRepo(rootDir, "runtime-read-cut");
    store = makeSqliteTaskEventStore({ repoId: "runtime-read-cut", rootDir, generation: 3 });
    projection = makeTaskProjection({ rootDir, eventStore: store });
    const events = runtimeEvents();
    for (const event of events) store.append({ event, plan: runtimeWritePlan(event), blobs: [] });
    projection.apply(events[0]!);
    projection.apply(events[1]!);

    const reads = makeAgentRuntimeReadModel({ store, projection }),
      lagged = reads.events({ runtimeSessionId: "runtime-session", afterCursor: "lifecycle:0" });
    assert.deepEqual(lagged, {
      ok: true,
      runtimeSessionId: "runtime-session",
      events: [
        {
          cursor: "lifecycle:2",
          runtimeSessionId: "runtime-session",
          type: "runtime_dispatch_requested",
          occurredAt: "2026-09-03T00:00:02.000Z",
        },
      ],
      cursor: "lifecycle:2",
      sourceCursor: "lifecycle:2",
      done: true,
    });
    assert.throws(
      () => reads.events({ runtimeSessionId: "runtime-session", afterCursor: "lifecycle:3" }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_cursor",
    );

    projection.apply(events[2]!);
    const continued = reads.events({ runtimeSessionId: "runtime-session", afterCursor: lagged.cursor }),
      synchronized = reads.events({ runtimeSessionId: "runtime-session", afterCursor: "lifecycle:0" }),
      expectedSynchronized = {
        ok: true,
        runtimeSessionId: "runtime-session",
        events: [
          {
            cursor: "lifecycle:2",
            runtimeSessionId: "runtime-session",
            type: "runtime_dispatch_requested",
            occurredAt: "2026-09-03T00:00:02.000Z",
          },
          {
            cursor: "lifecycle:3",
            runtimeSessionId: "runtime-session",
            type: "runtime_session_started",
            occurredAt: "2026-09-03T00:00:03.000Z",
          },
        ],
        cursor: "lifecycle:3",
        sourceCursor: "lifecycle:3",
        done: true,
      };
    assert.deepEqual(
      [...lagged.events, ...continued.events].map(({ type }) => type),
      expectedSynchronized.events.map(({ type }) => type),
    );
    assert.equal(JSON.stringify(synchronized), JSON.stringify(expectedSynchronized));
    t.diagnostic(`lagged=${JSON.stringify(lagged)}`);
    t.diagnostic(`continued=${JSON.stringify(continued)}`);
    t.diagnostic(`synchronized-bytes=${JSON.stringify(synchronized)}`);
  } finally {
    await store?.drain();
    projection?.close();
    removeTempRepository(rootDir);
  }
});

test("dispatch short-id resolution uses indexed lookups instead of the dispatch history", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-dispatch-id-"));
  let projection: ReturnType<typeof makeTaskProjection> | undefined,
    store: ReturnType<typeof makeSqliteTaskEventStore> | undefined;
  try {
    initRepo(rootDir, "runtime-dispatch-id");
    store = makeSqliteTaskEventStore({ repoId: "runtime-dispatch-id", rootDir, generation: 3 });
    projection = makeTaskProjection({ rootDir, eventStore: store });
    const events = runtimeEvents();
    for (const event of events) {
      store.append({ event, plan: runtimeWritePlan(event), blobs: [] });
      projection.apply(event);
    }
    let exactCalls = 0,
      prefixCalls = 0;
    const measured = new Proxy(projection, {
      get: (target, property, receiver) => {
        if (property === "readRuntimeDispatchById")
          return (dispatchId: string) => {
            exactCalls += 1;
            return target.readRuntimeDispatchById(dispatchId);
          };
        if (property === "readRuntimeDispatchByDispatchIdPrefix")
          return (prefix: string, limit: number) => {
            prefixCalls += 1;
            return target.readRuntimeDispatchByDispatchIdPrefix(prefix, limit);
          };
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const reads = makeAgentRuntimeReadModel({ store, projection: measured });
    for (const id of ["dispatch-runtime", "dispatch-run"])
      assert.equal(reads.session({ runtimeSessionId: id }).session.runtimeSessionId, "runtime-session");
    assert.equal(exactCalls, 2, "the full id is one exact lookup");
    assert.equal(prefixCalls, 1, "only the short prefix scans its bounded id range");
  } finally {
    await store?.drain();
    projection?.close();
    removeTempRepository(rootDir);
  }
});

test("runtime overview reads dispatches per returned session instead of the whole dispatch history", async () => {
  const small = await overviewDispatchReads(2),
    large = await overviewDispatchReads(1_200);
  assert.deepEqual(large, small, "overview dispatch-read work must not grow with the number of historical dispatches");
  assert.equal(large.dispatchEventsRead, large.sessions, "one indexed dispatch lookup per returned session");
});

/** Counts the dispatch events the overview hands to JSON.parse at two history sizes. */
async function overviewDispatchReads(
  dispatchHistorySize: number,
): Promise<{ readonly dispatchEventsRead: number; readonly sessions: number }> {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-overview-scale-"));
  let projection: ReturnType<typeof makeTaskProjection> | undefined,
    store: ReturnType<typeof makeSqliteTaskEventStore> | undefined;
  try {
    initRepo(rootDir, "runtime-overview-scale");
    store = makeSqliteTaskEventStore({ repoId: "runtime-overview-scale", rootDir, generation: 3 });
    projection = makeTaskProjection({ rootDir, eventStore: store });
    const definition = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "instance-overview",
        installationId: "installation-overview",
        kindId: "codex",
        providerId: "openai",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      } as const,
      actor = { principal: { personId: "person-overview-scale" }, executor: null } as const,
      sessions = ["session-overview-a", "session-overview-b"];
    let revision = 0;
    const at = (offset: number) => new Date(Date.UTC(2026, 8, 3) + offset * 1_000).toISOString(),
      runtimeEvent = <T extends AgentRuntimeEventV1["type"]>(
        type: T,
        payload: Extract<AgentRuntimeEventV1, { readonly type: T }>["payload"],
      ): AgentRuntimeEventV1 => {
        revision += 1;
        return {
          schema: "agent-runtime-event/v1",
          eventId: `event-overview-${revision}`,
          workspaceRevision: revision,
          opId: `op-overview-${revision}`,
          actor,
          source: "local",
          occurredAt: at(revision),
          type,
          payload,
        } as AgentRuntimeEventV1;
      },
      events: AgentRuntimeEventV1[] = [
        runtimeEvent("runtime_installation_observed", {
          installationId: definition.installationId,
          kindId: definition.kindId,
          protocolFamily: "codex",
          hostRef: "host:local",
          version: "1.0.0",
          discoverySource: "wrapper",
          capabilities: ["structured_witness", "attach"],
        }),
      ];
    for (let index = 0; index < dispatchHistorySize; index += 1) {
      const runtimeSessionId = index < sessions.length ? sessions[index]! : `session-history-${index}`;
      events.push(
        runtimeEvent("runtime_dispatch_requested", {
          dispatchId: `dispatch-overview-${index}`,
          runtimeSessionId,
          instanceId: definition.instanceId,
          installationId: definition.installationId,
          kindId: definition.kindId,
          dispatchKey: `dispatch-key-overview-${index}`,
          definitionSnapshotRef: "artifact:runtime-definition/test",
          definitionSnapshot: definition,
        }),
        runtimeEvent("runtime_session_started", {
          runtimeSessionId,
          instanceId: definition.instanceId,
          installationId: definition.installationId,
          kindId: definition.kindId,
          definitionSnapshotRef: "artifact:runtime-definition/test",
          launchGeneration: 1,
          attachable: true,
        }),
      );
      if (index >= sessions.length)
        events.push(
          runtimeEvent("runtime_session_exited", { runtimeSessionId }),
          runtimeEvent("runtime_session_outcome_observed", {
            runtimeSessionId,
            outcome: "stopped",
            exitCode: 0,
            resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
            result: null,
          }),
        );
    }
    for (const event of events) {
      store.append({ event, plan: runtimeWritePlan(event), blobs: [] });
      projection.apply(event);
    }
    let dispatchEventsRead = 0;
    const counted = new Proxy(projection, {
      get: (target, property, receiver) => {
        const value = Reflect.get(target, property, receiver);
        if (property === "readRuntimeDispatch")
          return (runtimeSessionId: string, definitionSnapshotRef?: string) => {
            const dispatch = target.readRuntimeDispatch(runtimeSessionId, definitionSnapshotRef);
            if (dispatch !== null) dispatchEventsRead += 1;
            return dispatch;
          };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const overview = makeAgentRuntimeReadModel({ store, projection: counted }).overview({});
    return { dispatchEventsRead, sessions: overview.sessions.length };
  } finally {
    await store?.drain();
    projection?.close();
    removeTempRepository(rootDir);
  }
}

function runtimeEvents(): readonly AgentRuntimeEventV1[] {
  const actor = { principal: { personId: "person-runtime-cut" }, executor: null } as const,
    definition = {
      schema: "agent-definition-snapshot/v1",
      configVersion: 1,
      instanceId: "instance-runtime",
      installationId: "installation-runtime",
      kindId: "codex",
      providerId: "openai",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      endpointKind: "official",
      baseUrlHash: null,
      authMode: "subscription",
    } as const;
  return [
    {
      schema: "agent-runtime-event/v1",
      eventId: "event-runtime-installation",
      workspaceRevision: 1,
      opId: "op-runtime-installation",
      actor,
      source: "local",
      occurredAt: "2026-09-03T00:00:01.000Z",
      type: "runtime_installation_observed",
      payload: {
        installationId: definition.installationId,
        kindId: definition.kindId,
        protocolFamily: "codex",
        hostRef: "host:local",
        version: "1.0.0",
        discoverySource: "wrapper",
        capabilities: ["structured_witness", "attach"],
      },
    },
    {
      schema: "agent-runtime-event/v1",
      eventId: "event-runtime-dispatch",
      workspaceRevision: 2,
      opId: "op-runtime-dispatch",
      actor,
      source: "local",
      occurredAt: "2026-09-03T00:00:02.000Z",
      type: "runtime_dispatch_requested",
      payload: {
        dispatchId: "dispatch-runtime",
        runtimeSessionId: "runtime-session",
        instanceId: definition.instanceId,
        installationId: definition.installationId,
        kindId: definition.kindId,
        dispatchKey: "runtime-read-cut",
        definitionSnapshotRef: "artifact:runtime-definition/test",
        definitionSnapshot: definition,
      },
    },
    {
      schema: "agent-runtime-event/v1",
      eventId: "event-runtime-session",
      workspaceRevision: 3,
      opId: "op-runtime-session",
      actor,
      source: "local",
      occurredAt: "2026-09-03T00:00:03.000Z",
      type: "runtime_session_started",
      payload: {
        runtimeSessionId: "runtime-session",
        instanceId: definition.instanceId,
        installationId: definition.installationId,
        kindId: definition.kindId,
        definitionSnapshotRef: "artifact:runtime-definition/test",
        launchGeneration: 1,
        attachable: true,
      },
    },
  ];
}

function runtimeWritePlan(event: AgentRuntimeEventV1): FrozenWritePlan {
  return Object.freeze({
    commandType: event.type,
    targets: Object.freeze([
      Object.freeze({ kind: "event_file", path: eventObjectTarget(event.opId), operation: "create" }),
      Object.freeze({ kind: "event_head", path: "harness/events/head.json", operation: "replace" }),
      Object.freeze({ kind: "projection_invalidation", projection: "agent-runtime/v1", key: event.opId }),
    ]),
  }) as FrozenWritePlan;
}

function initRepo(rootDir: string, repoId?: string): void {
  cloneGoldenGitRepo(rootDir, { variant: "basic" });
  if (repoId) cloneGoldenSqliteStoreFiles(rootDir, repoId, { variant: "basic" });
}
