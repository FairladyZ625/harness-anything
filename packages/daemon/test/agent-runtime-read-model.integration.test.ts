// harness-test-tier: integration
import assert from "node:assert/strict";
import fs, { mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  type AgentDefinitionSnapshot,
  type AgentRuntimeEventV1,
  eventObjectTarget,
  type FrozenWritePlan,
  type RuntimeSession,
} from "@harness-anything/kernel";
import { makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { cloneGoldenGitRepo, cloneGoldenSqliteStoreFiles } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import {
  validateAgentRuntimeOverview,
  validateAgentRuntimeSession,
} from "../src/daemon-host/agent-runtime-contract.ts";
import { makeAgentRuntimeReadModel } from "../src/daemon-host/agent-runtime-read.ts";
import { agentDefinitionSnapshotEndpoint } from "../src/daemon-host/agent-runtime-snapshot.ts";
import { makeAgentRuntimeStreamHub } from "../src/daemon-host/agent-runtime-stream.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import type { DaemonHost } from "../src/daemon-host/daemon-host.ts";
import { readSessionGroupDispatches, readTaskDispatches } from "../src/daemon-host/dispatch-read.ts";
import {
  appendRuntimeWorkerRecord,
  archiveDispatchStream,
  dispatchStreamPath,
  openDispatchStream,
  readDispatchStreamSummary,
} from "../src/daemon-host/dispatch-stream.ts";
import { readFleetRuntimeSessionsPaged } from "../src/daemon-host/fleet-edge-runtime.ts";
import {
  canonicalRoot,
  daemonReadRoutes,
  daemonStreamFacets,
  jsonRpcMethodContracts,
  validateDaemonRpcCall,
  validateDaemonTaskDispatches,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { parseDaemonStreamEvent, parseDaemonStreamResult } from "../src/daemon-host/protocol/stream-contract.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { parseProviderFrame } from "../src/daemon-host/runtime-spawn-provider-frames.ts";
import { consumeProviderLine } from "../src/daemon-host/runtime-spawn-provider-stream.ts";
import {
  createAgentRuntimeInstanceAuthProbeCases,
  createAskAgentAllowlistCases,
  createAskAgentConversationCases,
} from "./agent-runtime-read-model.cases.ts";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import { runtimeCursor } from "./fixtures/runtime-stream.ts";
import { openGoldenBootstrappedRepoCell as openRepoCell } from "./fixtures/task-golden-cell.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";

// --- Original host: agent-runtime-read-model.integration.test.ts ---
describe("agent-runtime-read-model", () => {
  const actor = { principal: { personId: "person-runtime" }, executor: null } as const;
  test("runtime read facets expose safe overview/session/events through the shared contract registry", () =>
    withRuntime(({ store, projection, events }) => {
      const reads = makeAgentRuntimeReadModel({ store, projection }),
        overview = parseDaemonReadResult("repo.agentRuntime.overview", reads.overview({}));
      assert.deepEqual(
        daemonReadRoutes.filter(({ phase }) => phase === "Runtime-B").map(({ method }) => method),
        [
          "repo.agentRuntime.overview",
          "repo.agentRuntime.sessions.read",
          "repo.agentRuntime.events.read",
          "repo.agentRuntime.tokenUsage",
          "repo.agentRuntime.tokenUsageDetail",
          "repo.task.dispatches",
          "repo.agent.entities.list",
          "repo.agent.entity.read",
          "repo.agent.history.read",
          "repo.agent.version.read",
          "repo.agent.skills.list",
          "repo.squad.entities.list",
          "repo.squad.entity.read",
          "repo.squad.runs.list",
          "repo.squad.run.read",
        ],
      );
      assert.deepEqual(
        daemonStreamFacets.filter(({ phase }) => phase === "Runtime-B").map(({ method }) => method),
        ["repo.agentRuntime.attach"],
      );
      assert.equal(
        ["repo.agentRuntime.attach", "repo.terminal.attach"].every((method) =>
          daemonStreamFacets.some((facet) => facet.method === method),
        ),
        true,
      );
      assert.equal(
        jsonRpcMethodContracts.some(({ method }) => method === "repo.agentRuntime.attach"),
        true,
      );
      assert.deepEqual(overview.instances, [], "local instance configuration has its machine catalog read");
      assert.deepEqual(overview.sessions[0]?.liveness, "live");
      assert.deepEqual(overview.sessions[0]?.associations[0], {
        taskId: "task-runtime",
        executionId: "execution-runtime",
        holder: null,
        lease: null,
      });
      assert.deepEqual(
        reads.overview({ taskId: "task-runtime" }).sessions.map(({ runtimeSessionId }) => runtimeSessionId),
        ["runtime-session"],
      );
      assert.equal(overview.sessions[0]?.nodeId, "center");
      assert.equal(overview.sessions[0]?.definitionSnapshot?.endpointKind, "custom");
      assert.match(overview.sessions[0]?.definitionSnapshot?.baseUrlHash ?? "", /^sha256:[0-9a-f]{16}$/u);
      assert.equal(Object.hasOwn(overview.sessions[0]!.definitionSnapshot!, "baseUrl"), false);
      assert.equal(JSON.stringify(overview.sessions[0]?.definitionSnapshot).includes("runtime.example"), false);
      assert.equal(overview.sessions[0]?.definitionSnapshotPersisted, true);
      assert.deepEqual(secretKeys(overview), []);
      assert.deepEqual(
        reads.session({ runtimeSessionId: "runtime-session" }).session.runtimeSessionId,
        "runtime-session",
      );
      assert.equal(reads.session({ runtimeSessionId: "dispatch-runtime" }).session.runtimeSessionId, "runtime-session");
      assert.equal(reads.session({ runtimeSessionId: "dispatch-r" }).session.runtimeSessionId, "runtime-session");
      const lifecycle = reads.events({
        runtimeSessionId: "runtime-session",
        afterCursor: `lifecycle:${events[2]!.workspaceRevision}`,
      });
      assert.deepEqual(
        lifecycle.events.map(({ type }) => type),
        [],
      );
      assert.equal(lifecycle.cursor, `lifecycle:${store.read().revision}`);
      assert.notEqual(validateAgentRuntimeOverview({ ...overview, credential: "secret" }).length, 0);
      assert.notEqual(
        validateAgentRuntimeOverview({
          ...overview,
          instances: [{ ...overview.instances[0], credentialRef: "secret" }],
        }).length,
        0,
      );
    }));

  test("historical runtime sessions with no snapshot event degrade without failing the overview", () =>
    withRuntime(({ store, projection }) => {
      const withoutDispatchSnapshot = new Proxy(projection, {
          get: (target, property, receiver) => {
            if (property === "readRuntimeDispatch") return () => null;
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
        overview = makeAgentRuntimeReadModel({ store, projection: withoutDispatchSnapshot }).overview({});
      assert.equal(overview.sessions[0]?.definitionSnapshot, null);
      assert.equal(overview.sessions[0]?.definitionSnapshotPersisted, false);
      assert.deepEqual(validateAgentRuntimeOverview(overview), []);
    }));

  test("runtime session reads redact a historical custom endpoint before returning its snapshot", () =>
    withRuntime(({ store, projection }) => {
      const legacyBaseUrl = "https://private-old-relay.example.invalid/anthropic/",
        source = projection.readRuntimeDispatch("runtime-session")!;
      const historicalDispatch = {
        ...source,
        payload: {
          ...source.payload,
          definitionSnapshot: {
            authMode: "api-key",
            configVersion: 1,
            installationId: definition.installationId,
            instanceId: definition.instanceId,
            kindId: definition.kindId,
            model: definition.model,
            providerId: definition.providerId,
            reasoningEffort: definition.reasoningEffort,
            schema: "agent-definition-snapshot/v1",
            baseUrl: legacyBaseUrl,
          },
        },
      } as typeof source;
      const historicalProjection = new Proxy(projection, {
        get: (target, property, receiver) => {
          if (property === "readRuntimeDispatch") return () => historicalDispatch;
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const session = makeAgentRuntimeReadModel({ store, projection: historicalProjection }).session({
        runtimeSessionId: "runtime-session",
      }).session;
      assert.equal(session.definitionSnapshot?.endpointKind, "custom");
      assert.match(session.definitionSnapshot?.baseUrlHash ?? "", /^sha256:[0-9a-f]{16}$/u);
      assert.equal(Object.hasOwn(session.definitionSnapshot!, "baseUrl"), false);
      assert.equal(JSON.stringify(session.definitionSnapshot).includes(legacyBaseUrl), false);
    }));

  test("runtime lifecycle ignores local process evidence for local and remote owners", (t) =>
    withRuntime(({ rootDir, store, projection }) => {
      const dispatchId = "dispatch_abcdefabcdefabcdefabcdef",
        projectionForDispatch = (startedSource?: { readonly kind: "node"; readonly nodeId: string }) =>
          new Proxy(projection, {
            get: (target, property, receiver) => {
              const rewriteDispatch = (
                dispatch: Extract<AgentRuntimeEventV1, { readonly type: "runtime_dispatch_requested" }>,
              ) =>
                dispatch.payload.runtimeSessionId === "runtime-session"
                  ? {
                      ...dispatch,
                      payload: { ...dispatch.payload, dispatchId },
                    }
                  : dispatch;
              if (property === "readRuntimeDispatch")
                return (runtimeSessionId: string, snapshotRef?: string) => {
                  const dispatch = target.readRuntimeDispatch(runtimeSessionId, snapshotRef);
                  return dispatch ? rewriteDispatch(dispatch) : null;
                };
              if (property === "readRuntimeSessionEventsByType")
                return (runtimeSessionId: string, types: readonly AgentRuntimeEventV1["type"][]) =>
                  target.readRuntimeSessionEventsByType(runtimeSessionId, types).map((event) => {
                    if (event.type === "runtime_dispatch_requested") return rewriteDispatch(event);
                    if (event.type === "runtime_session_started" && startedSource !== undefined)
                      return { ...event, source: startedSource };
                    return event;
                  });
              const value = Reflect.get(target, property, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
      const localReads = makeAgentRuntimeReadModel({ store, projection: projectionForDispatch(), rootDir }),
        remoteReads = makeAgentRuntimeReadModel({
          store,
          projection: projectionForDispatch({ kind: "node", nodeId: "another-edge" }),
          rootDir,
        });
      const lifecycle = localReads.overview({}).sessions[0]?.lifecycle;
      assert.equal(lifecycle?.displayStatus, "running");
      assert.equal(localReads.session({ runtimeSessionId: "runtime-session" }).session.nodeId, "center");
      assert.equal(
        remoteReads.session({ runtimeSessionId: "runtime-session" }).session.lifecycle?.displayStatus,
        "running",
      );
      assert.equal(remoteReads.session({ runtimeSessionId: "runtime-session" }).session.nodeId, "another-edge");

      openDispatchStream(rootDir, {
        dispatchId,
        taskId: null,
        executionId: null,
        runtimeSessionId: "runtime-session",
        instanceId: "instance-runtime",
        startedAt: new Date().toISOString(),
      });
      const worker = fixtureRuntimeProcess(t);
      appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_started", pid: worker.pid });
      assert.equal(
        readDispatchStreamSummary(rootDir, dispatchId)?.process?.pid,
        worker.pid,
        "the fixture must contain live process evidence",
      );
      assert.equal(localReads.overview({}).sessions[0]?.liveness, "live");
      assert.deepEqual(localReads.overview({}).sessions[0]?.lifecycle, lifecycle);
      const canonical = projection.readDispatchLifecycle({ by: "session", runtimeSessionId: "runtime-session" });
      archiveDispatchStream(rootDir, dispatchId);
      assert.match(dispatchStreamPath(rootDir, dispatchId), /archive/u);
      assert.deepEqual(
        projection.readDispatchLifecycle({ by: "session", runtimeSessionId: "runtime-session" }),
        canonical,
      );
      assert.deepEqual(localReads.overview({}).sessions[0]?.lifecycle, lifecycle);
      fs.unlinkSync(dispatchStreamPath(rootDir, dispatchId));
      assert.deepEqual(
        projection.readDispatchLifecycle({ by: "session", runtimeSessionId: "runtime-session" }),
        canonical,
      );
      assert.deepEqual(localReads.overview({}).sessions[0]?.lifecycle, lifecycle);
      assert.deepEqual(remoteReads.session({ runtimeSessionId: "runtime-session" }).session.lifecycle, lifecycle);
    }));

  test("unscoped overview includes lifecycle settling while short session ids remain bounded", () =>
    withRuntime(({ store, projection }) => {
      // The shared event() builder stamps seconds from the revision digit, which breaks past 9;
      // this fixture appends past that, so it stamps its own occurredAt.
      const paddedEvent = (
        type: Parameters<typeof event>[0],
        payload: Parameters<typeof event>[1],
        revision: number,
      ): AgentRuntimeEventV1 => ({
        ...event(type, payload, revision),
        occurredAt: `2026-08-13T00:01:${String(revision).padStart(2, "0")}.000Z`,
      });
      let revision = store.read().revision;
      const append = (appended: AgentRuntimeEventV1) => {
        store.append({ event: appended, plan: runtimeWritePlan(appended), blobs: [] });
        projection.apply(appended);
      };
      for (const runtimeSessionId of ["runtime-live-second", "runtime-live-third", "runtime-exited-old"]) {
        append(
          paddedEvent(
            "runtime_dispatch_requested",
            {
              dispatchId: `dispatch-${runtimeSessionId}`,
              runtimeSessionId,
              instanceId: definition.instanceId,
              installationId: definition.installationId,
              kindId: definition.kindId,
              dispatchKey: `idem-${runtimeSessionId}`,
              definitionSnapshotRef: "artifact:runtime-definition/test",
              definitionSnapshot: definition,
            },
            (revision += 1),
          ),
        );
        append(
          paddedEvent(
            "runtime_session_started",
            {
              runtimeSessionId,
              instanceId: definition.instanceId,
              installationId: definition.installationId,
              kindId: definition.kindId,
              definitionSnapshotRef: "artifact:runtime-definition/test",
              launchGeneration: 1,
              attachable: true,
            },
            (revision += 1),
          ),
        );
      }
      revision += 1;
      append(paddedEvent("runtime_session_exited", { runtimeSessionId: "runtime-exited-old" }, revision));
      let fullSessionReads = 0;
      const pageQueries: { readonly limit: number; readonly afterRuntimeSessionId?: string }[] = [],
        measured = new Proxy(projection, {
          get: (target, property, receiver) => {
            if (property === "readRuntimeSessions") fullSessionReads += 1;
            if (property === "readRuntimeSessionPage")
              return (query: { readonly limit: number; readonly afterRuntimeSessionId?: string }) => {
                pageQueries.push(query);
                return target.readRuntimeSessionPage(query);
              };
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
        reads = makeAgentRuntimeReadModel({ store, projection: measured });
      // The unscoped overview is the `ha runtime status` default: exited history stays out;
      // live, stale, and unknown sessions all stay in.
      assert.deepEqual(
        reads
          .overview({})
          .sessions.map(({ runtimeSessionId }) => runtimeSessionId)
          .sort(),
        ["runtime-exited-old", "runtime-live-second", "runtime-live-third", "runtime-session"],
      );
      fullSessionReads = 0;
      // A unique short-id prefix reads that session (git-style).
      assert.equal(
        reads.session({ runtimeSessionId: "runtime-live-s" }).session.runtimeSessionId,
        "runtime-live-second",
      );
      // An ambiguous prefix lists the candidates instead of guessing.
      assert.throws(
        () => reads.session({ runtimeSessionId: "runtime-live" }),
        (error: Error & { readonly code?: string }) =>
          error.code === "runtime_session_ambiguous_id" &&
          /runtime-live-second.*runtime-live-third/u.test(error.message),
      );
      assert.throws(
        () => reads.session({ runtimeSessionId: "runtime-missing" }),
        (error: Error & { readonly code?: string }) => error.code === "runtime_session_not_found",
      );
      assert.equal(fullSessionReads, 0, "short-id resolution must not read every runtime session");
      assert.deepEqual(
        pageQueries,
        [
          { limit: 8, afterRuntimeSessionId: "runtime-live-s" },
          { limit: 8, afterRuntimeSessionId: "runtime-live" },
          { limit: 8, afterRuntimeSessionId: "runtime-missing" },
        ],
        "prefix matches are adjacent in primary-key order, so one bounded page decides unique vs ambiguous",
      );
    }));

  test("one stream parser validates agent-runtime and terminal facets by method", () => {
    const agentInitial = {
        ok: true,
        status: "attached",
        runtimeSessionId: "runtime-shared-parser",
        cursor: runtimeCursor("runtime-test", 0),
        events: [],
      },
      agentEvent = {
        schema: "agent-runtime-attach-event/v2",
        type: "heartbeat",
        runtimeSessionId: "runtime-shared-parser",
        cursor: runtimeCursor("runtime-test", 1),
        occurredAt: "2026-08-27T00:00:00.000Z",
      },
      terminalInitial = {
        schema: "terminal-attach/v1",
        ok: true,
        sessionId: "terminal-shared-parser",
        attachmentId: "attachment-shared-parser",
        daemonGeneration: 1,
        status: "attached",
        replayFromSeq: 0,
        outputSeq: 0,
      },
      terminalEvent = {
        schema: "terminal-attach-event/v1",
        sessionId: "terminal-shared-parser",
        seq: 1,
        kind: "output",
        utf8: "ready\n",
        droppedThrough: null,
        occurredAt: "2026-08-27T00:00:00.000Z",
      };
    assert.equal(parseDaemonStreamResult("repo.agentRuntime.attach", agentInitial), agentInitial);
    assert.equal(parseDaemonStreamEvent("repo.agentRuntime.attach", agentEvent), agentEvent);
    assert.equal(parseDaemonStreamResult("repo.terminal.attach", terminalInitial), terminalInitial);
    assert.equal(parseDaemonStreamEvent("repo.terminal.attach", terminalEvent), terminalEvent);
    assert.throws(
      () => parseDaemonStreamResult("repo.terminal.attach", agentInitial),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_result",
    );
    assert.throws(
      () => parseDaemonStreamEvent("repo.agentRuntime.attach", terminalEvent),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_result",
    );
  });

  test("runtime overview reads one dispatch per session while a single-session read selects one dispatch", () =>
    withRuntime(({ store, projection }) => {
      let fullTaskListReads = 0,
        taskStatusReads = 0,
        cutReads = 0,
        singleDispatchReads = 0;
      const measured = new Proxy(projection, {
        get: (target, property, receiver) => {
          if (property === "list") fullTaskListReads += 1;
          if (property === "readTaskStatuses") taskStatusReads += 1;
          if (property === "readCut") cutReads += 1;
          if (property === "readRuntimeDispatch") singleDispatchReads += 1;
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const reads = makeAgentRuntimeReadModel({ store, projection: measured });
      reads.overview({});
      reads.session({ runtimeSessionId: "runtime-session" });
      assert.deepEqual(
        { fullTaskListReads, taskStatusReads, cutReads, singleDispatchReads },
        { fullTaskListReads: 0, taskStatusReads: 0, cutReads: 1, singleDispatchReads: 2 },
      );
    }));

  test("runtime session reads resolve a task dispatch after observing its projection cut", () =>
    withRuntime(({ store, projection }) => {
      let cutObserved = false;
      const original = projection.readCut.bind(projection);
      const measured = new Proxy(projection, {
        get: (target, property, receiver) => {
          if (property === "readCut")
            return () => {
              const result = original();
              cutObserved = true;
              return result;
            };
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const synchronizedReads = makeAgentRuntimeReadModel({
        readDispatch: (taskId, dispatchId) => {
          assert.equal(cutObserved, true);
          assert.deepEqual({ taskId, dispatchId }, { taskId: "task-runtime", dispatchId: "dispatch-runtime" });
          return { runtimeSessionId: "runtime-session" };
        },
        projection: measured,
        store,
      });
      assert.equal(
        synchronizedReads.session({ taskId: "task-runtime", dispatchId: "dispatch-runtime" }).session.runtimeSessionId,
        "runtime-session",
      );
    }));

  test("fleet runtime adoption keeps every overview response below the negotiated frame ceiling", async (t) =>
    withRuntime(async ({ store, projection }) => {
      const base = makeAgentRuntimeReadModel({ store, projection }).overview({}),
        sessions = Array.from({ length: 192 }, (_, index) => ({
          ...base.sessions[0]!,
          runtimeSessionId: `runtime-${String(index).padStart(4, "0")}-${"x".repeat(256)}`,
        })),
        unboundedBytes = Buffer.byteLength(JSON.stringify({ ...base, sessions })),
        payloads: Record<string, unknown>[] = [],
        responseBytes: number[] = [];
      const selected = await readFleetRuntimeSessionsPaged(async (payload) => {
        payloads.push(payload);
        const cursor = typeof payload.cursor === "string" ? Number(payload.cursor.slice("page:".length)) : 0,
          limit = Number(payload.limit),
          pageSessions = sessions.slice(cursor, cursor + limit),
          next = cursor + pageSessions.length,
          response = {
            ...base,
            sessions: pageSessions,
            page: {
              limit,
              cursor: typeof payload.cursor === "string" ? payload.cursor : null,
              nextCursor: next < sessions.length ? `page:${next}` : null,
              remainingCount: Math.max(0, sessions.length - next),
            },
          };
        responseBytes.push(Buffer.byteLength(JSON.stringify(response)));
        return response;
      });
      assert.ok(unboundedBytes > 98_304, `unbounded overview measured ${unboundedBytes} bytes`);
      assert.ok(Math.max(...responseBytes) < 98_304, `largest page measured ${Math.max(...responseBytes)} bytes`);
      assert.equal(selected.length, sessions.length);
      assert.deepEqual(payloads.slice(0, 2), [{ limit: 16 }, { limit: 16, cursor: "page:16" }]);
      t.diagnostic(
        `overview bytes: unbounded=${unboundedBytes} maxPage=${Math.max(...responseBytes)} pages=${responseBytes.length}`,
      );
    }));

  test("fleet runtime pagination rejects malformed pages and repeated cursors", () =>
    withRuntime(async ({ store, projection }) => {
      const base = makeAgentRuntimeReadModel({ store, projection }).overview({ limit: 16 });
      await assert.rejects(
        readFleetRuntimeSessionsPaged(async () => ({ ...base, status: "invalid" })),
        (error: unknown) => (error as { readonly code?: string }).code === "runtime_read_invalid",
      );
      await assert.rejects(
        readFleetRuntimeSessionsPaged(async () => ({ ...base, page: undefined })),
        (error: unknown) =>
          (error as { readonly code?: string }).code === "runtime_read_invalid" &&
          /omitted its page receipt/u.test((error as Error).message),
      );
      let repeatedCursorReads = 0;
      await assert.rejects(
        readFleetRuntimeSessionsPaged(async (payload) => {
          repeatedCursorReads += 1;
          return {
            ...base,
            page: {
              limit: 16,
              cursor: typeof payload.cursor === "string" ? payload.cursor : null,
              nextCursor: "runtime-session:repeat",
              remainingCount: 1,
            },
          };
        }),
        (error: unknown) =>
          (error as { readonly code?: string }).code === "runtime_read_invalid" &&
          /repeated cursor runtime-session:repeat/u.test((error as Error).message),
      );
      assert.equal(repeatedCursorReads, 2);
    }));

  test("attach catches up from cursor, gaps require snapshot, and unsupported is typed", async () =>
    withRuntime(async ({ stream, session }) => {
      const first = stream.publish(session.runtimeSessionId, { type: "heartbeat" });
      for (let index = 0; index < 2; index += 1)
        stream.publish(session.runtimeSessionId, {
          type: "activity",
          activity: index === 1 ? "message" : "thinking",
          content: `content-${index}`,
        });
      const resumed = await stream.attach(session.runtimeSessionId, first.cursor);
      assert.equal(resumed.initial.ok && resumed.initial.status, "attached");
      assert.deepEqual(resumed.initial.ok && resumed.initial.events.map(({ cursor }) => cursor.seq), [2, 3]);
      resumed.detach();
      for (let index = 0; index < 35; index += 1) stream.publish(session.runtimeSessionId, { type: "heartbeat" });
      const gap = await stream.attach(session.runtimeSessionId, first.cursor);
      assert.equal(gap.initial.ok && gap.initial.status, "gap");
      const gapFrame = gap.initial.ok && gap.initial.events[0];
      assert.ok(gapFrame && gapFrame.type === "gap");
      assert.equal(gapFrame.snapshotSeq, 38);
      assert.equal(gapFrame.snapshot.activity?.activity, "message");
      gap.detach();
      const restarted = await makeAgentRuntimeStreamHub({
        repoId: "runtime-test",
        readSession: () => session,
        canAttach: ({ attachable }) => attachable,
        now: () => new Date("2026-08-13T00:00:00.000Z"),
      }).attach(session.runtimeSessionId, gapFrame.cursor);
      assert.equal(restarted.initial.ok && restarted.initial.status, "gap");
      assert.equal(restarted.initial.ok && restarted.initial.events[0]?.type, "gap");
      restarted.detach();
      session.attachable = false;
      const unsupported = (await stream.attach(session.runtimeSessionId, gapFrame.cursor)).initial;
      assert.deepEqual(unsupported, {
        ok: false,
        code: "unsupported",
        runtimeSessionId: "runtime-session",
        hint: "This provider session does not expose read-only live frames.",
      });
      session.attachable = true;
      const capabilityMissing = (
        await makeAgentRuntimeStreamHub({
          repoId: "runtime-test",
          readSession: () => session,
          canAttach: () => false,
        }).attach(session.runtimeSessionId)
      ).initial;
      assert.equal(capabilityMissing.ok, false);
      assert.equal(!capabilityMissing.ok && capabilityMissing.code, "unsupported");
    }));

  test("slow subscribers gap without blocking daemon writer requests, and detach does not alter the native session", async () =>
    withRuntime(async ({ stream, session }) => {
      const slow = await stream.attach(session.runtimeSessionId),
        before = structuredClone(session);
      for (let index = 0; index < 2_000; index += 1) stream.publish(session.runtimeSessionId, { type: "heartbeat" });
      assert.equal((await slow.next())?.type, "gap");
      slow.detach();
      assert.equal(await slow.next(), null);
      assert.deepEqual(session, before);
      let writes = 0;
      const host = {
        attach: async (
          _repoId: string,
          runtimeSessionId: string,
          afterCursor: import("../src/daemon-host/protocol/stream-contract.ts").RuntimeStreamCursor | undefined,
        ) => stream.attach(runtimeSessionId, afterCursor),
        run: async () => {
          writes += 1;
          return { outcome: "applied", opId: "writer-op" };
        },
        read: async () => ({}),
        bootstrap: async () => ({}),
        admin: async () => ({}),
        issueRuntimeWitness: async () =>
          stream.issueWitnessToken(session.runtimeSessionId, { principalId: "person-owner", source: "local" }),
        bindRuntimeWitness: (_repoId: string, token: string) => stream.bindWitness(token),
        publishRuntimeWitness: (_repoId: string, token: string, signal: Parameters<typeof stream.publish>[1]) =>
          stream.publish(stream.bindWitness(token).runtimeSessionId, signal),
        status: () => ({ daemonId: "runtime-test", pid: process.pid, repos: [] }),
        close: async () => undefined,
      } as unknown as DaemonHost;
      const server = createJsonRpcProtocolServer({
        host,
        build: daemonBuildStamp(),
        authContext: { transportKind: "unix-socket" },
        emit: () => new Promise(() => undefined),
      });
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "repo.agentRuntime.attach",
        params: {
          repo: { repoId: "runtime-test" },
          payload: { runtimeSessionId: session.runtimeSessionId, afterCursor: runtimeCursor("runtime-test", 2000) },
        },
      });
      stream.publish(session.runtimeSessionId, { type: "heartbeat" });
      const written = await server.handle({
        jsonrpc: "2.0",
        id: 3,
        method: "repo.task.create",
        params: { repo: { repoId: "runtime-test" }, payload: { title: "Runtime" } },
      });
      assert.equal(writes, 1);
      assert.equal(!Array.isArray(written) && written && "result" in written && written.result.ok, true);
      server.close();
    }));

  test("daemon witness token binds a session-scoped agent executor from server state and ignores provider identity fields", () =>
    withRuntime(async ({ stream, session }) => {
      const issued = await stream.issueWitnessToken(session.runtimeSessionId, {
          principalId: "person-owner",
          source: "local",
        }),
        bound = stream.bindWitness(issued.token);
      assert.deepEqual(bound, {
        runtimeSessionId: session.runtimeSessionId,
        actor: {
          principal: { personId: "person-owner" },
          executor: { kind: "agent", id: `runtime-session:${session.runtimeSessionId}` },
        },
        source: "local",
      });
      assert.deepEqual(stream.bindWitness(issued.token), bound);
      assert.throws(() => stream.bindWitness("provider-supplied"), /missing or expired/iu);
    }));

  test("task writes keep aggregate CAS after runtime events advance the shared workspace revision", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-task-cas-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("runtime-cas"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "runtime-cas-1",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
        created = await cell.run({ kind: "task-create", taskId: "task-runtime", title: "Runtime CAS" }, binding);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      await cell.close();
      cell = undefined;
      const eventStore = makeTaskEventStore({ repoId: "runtime-cas", rootDir }),
        runtime = fixtureAtRevision(rootDir, eventStore.read().revision + 1);
      for (const event of runtime)
        eventStore.append({
          event,
          plan: runtimeWritePlan(event),
          blobs: [],
        });
      await eventStore.drain();
      cell = await openRepoCell({
        repoId: workspaceId("runtime-cas"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "runtime-cas-2",
      });
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task-runtime", executionId: "execution-runtime" }, binding))
          .outcome,
        "applied",
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("task dispatch read accepts one bounded batch and degrades missing tasks per row", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-dispatch-batch-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("runtime-dispatch-batch"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "runtime-dispatch-batch",
      });
      for (const [taskId, title] of [
        ["task-batch-a", "Batch A"],
        ["task-batch-b", "Batch B"],
      ] as const)
        assert.equal(
          (await cell.run({ kind: "task-create", taskId, title }, withPolicyGroup({ actor, source: "local" }, "admin")))
            .outcome,
          "applied",
        );
      const result = await cell.read("repo.task.dispatches", {
        taskIds: ["task-batch-a", "task-batch-b", "task-missing"],
      });
      assert.deepEqual("taskIds" in result && result.taskIds, ["task-batch-a", "task-batch-b", "task-missing"]);
      assert.deepEqual("unavailableTaskIds" in result && result.unavailableTaskIds, ["task-missing"]);
      assert.deepEqual(result.dispatches, []);
      assert.deepEqual(validateDaemonTaskDispatches(result), []);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("task dispatch batch wire contract keeps the single selector compatible and closes invalid mixtures", () => {
    const call = (payload: Record<string, unknown>) =>
      validateDaemonRpcCall({ method: "repo.task.dispatches", params: { repo: { repoId: "runtime-b" }, payload } });
    assert.deepEqual(call({ taskId: "task-a" }), []);
    assert.deepEqual(call({ taskIds: ["task-a", "task-b"], limit: 2 }), []);
    assert.deepEqual(call({ agentId: "terra", limit: 50 }), []);
    assert.deepEqual(call({ squadId: "squad-x", limit: 500 }), []);
    assert.notDeepEqual(call({ agentId: "terra", squadId: "squad-x", limit: 50 }), []);
    assert.notDeepEqual(call({ agentId: "terra" }), []);
    assert.notDeepEqual(call({ agentId: "terra", limit: 0 }), []);
    assert.notDeepEqual(call({ agentId: "terra", limit: 501 }), []);
    assert.notDeepEqual(call({ agentId: "terra", limit: 50, taskId: "task-a" }), []);
    assert.notDeepEqual(call({ taskId: "task-a", taskIds: ["task-b"] }), []);
    assert.notDeepEqual(call({ taskIds: ["task-a", "task-a"] }), []);
    assert.notDeepEqual(call({ taskIds: [] }), []);
  });

  test("member totals use the same task-group normalization as the pre-paging sessionGroups read", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-member-groups-"));
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      initRepo(rootDir);
      const store = makeTaskEventStore({ repoId: "runtime-member-groups", rootDir });
      projection = makeTaskProjection({ rootDir, eventStore: store });
      const started = (runtimeSessionId: string, revision: number) =>
          event(
            "runtime_session_started",
            {
              runtimeSessionId,
              instanceId: definition.instanceId,
              installationId: definition.installationId,
              kindId: definition.kindId,
              definitionSnapshotRef: "artifact:runtime-definition/test",
              launchGeneration: 1,
              attachable: true,
            },
            revision,
          ),
        bound = (runtimeSessionId: string, taskId: string, revision: number) =>
          event(
            "runtime_session_task_bound",
            {
              runtimeSessionId,
              taskId,
              executionId: `execution-${runtimeSessionId}-${taskId}`,
              providerSessionId: `provider-${runtimeSessionId}`,
              transcriptRef: `file:runtime/${runtimeSessionId}.jsonl`,
            },
            revision,
          ),
        dispatch = (
          dispatchId: string,
          runtimeSessionId: string,
          agentId: string,
          startedAt: string,
          revision: number,
          decisionId?: string,
        ) =>
          event(
            "runtime_dispatch_requested",
            {
              dispatchId,
              runtimeSessionId,
              instanceId: definition.instanceId,
              installationId: definition.installationId,
              kindId: definition.kindId,
              dispatchKey: dispatchId,
              definitionSnapshotRef: "artifact:runtime-definition/test",
              definitionSnapshot: definition,
              startedAt,
              agentId,
              agentName: agentId,
              ...(runtimeSessionId === "session-multi" ? { squadId: "squad-multi" } : {}),
              ...(decisionId === undefined
                ? {}
                : { reviewTarget: { kind: "decision" as const, decisionId, digest: `sha256:${"a".repeat(64)}` } }),
            },
            revision,
          ),
        events = [
          // multi-binding: one session contributes two task groups.
          started("session-multi", 1),
          bound("session-multi", "task-a", 2),
          bound("session-multi", "task-b", 3),
          dispatch("dispatch-multi", "session-multi", "agent-multi", "2026-08-13T00:00:00.000Z", 4),
          // no binding: the unattributed group.
          started("session-bare", 5),
          dispatch("dispatch-bare", "session-bare", "agent-multi", "2026-08-13T00:01:00.000Z", 6),
          // decision review outranks the session's binding and its older task dispatch.
          started("session-decision", 7),
          bound("session-decision", "task-c", 8),
          dispatch("dispatch-decision-task", "session-decision", "agent-multi", "2026-08-13T00:02:00.000Z", 9),
          dispatch(
            "dispatch-decision-review",
            "session-decision",
            "agent-multi",
            "2026-08-13T00:03:00.000Z",
            10,
            "dec_MEMBER_GROUPS",
          ),
          // another member's session must not leak into agent-multi's totals.
          started("session-other", 11),
          bound("session-other", "task-z", 12),
          dispatch("dispatch-other", "session-other", "agent-other", "2026-08-13T00:04:00.000Z", 13),
          // all-no-binding member: totals must still be one unattributed group, not zero.
          started("session-empty", 14),
          dispatch("dispatch-empty", "session-empty", "agent-empty", "2026-08-13T00:05:00.000Z", 15),
        ].map(
          (value, index) =>
            ({
              ...value,
              occurredAt: `2026-08-13T02:${String(index).padStart(2, "0")}:00.000Z`,
              ...(value.type === "runtime_dispatch_requested" && value.payload.runtimeSessionId === "session-multi"
                ? {
                    actor: { principal: { personId: "person-alice" }, executor: null },
                    source: { kind: "node", nodeId: "edge-a" },
                  }
                : {}),
            }) as AgentRuntimeEventV1,
        );
      for (const value of events) {
        store.append({ event: value, plan: runtimeWritePlan(value), blobs: [] });
        projection.apply(value);
      }
      const reads = makeAgentRuntimeReadModel({
          projection,
          store,
          now: () => "2026-08-13T01:00:00.000Z",
          readDispatches: ({ sessions, events: dispatchEvents }) =>
            readSessionGroupDispatches({ sessions, events: dispatchEvents, projection: projection! }),
        }),
        since = "1970-01-01T00:00:00.000Z";
      for (const agentId of ["agent-multi", "agent-empty"]) {
        const legacy = reads.sessionGroups({ groupBy: "task", since, agentId, limit: 1_000 }),
          page = readTaskDispatches({ projection, agentId, limit: 2 });
        assert.deepEqual(page.totals, legacy.totals);
      }
      assert.deepEqual(readTaskDispatches({ projection, agentId: "agent-multi", limit: 2 }).totals, {
        groups: 4,
        sessions: 3,
      });
      assert.deepEqual(readTaskDispatches({ projection, agentId: "agent-empty", limit: 2 }).totals, {
        groups: 1,
        sessions: 1,
      });
      for (const selector of [{ agentId: "agent-multi" }, { squadId: "squad-multi" }]) {
        const page = readTaskDispatches({
          projection,
          ...selector,
          personId: "person-alice",
          nodeId: "edge-a",
          limit: 1,
        });
        assert.ok("groups" in page);
        assert.deepEqual(
          page.dispatches.map(({ dispatchId, taskId }) => [dispatchId, taskId]),
          [["dispatch-multi", ""]],
        );
        assert.deepEqual(page.totals, { groups: 2, sessions: 1 });
        assert.equal(page.truncated, false);
        assert.deepEqual(
          page.groups.map(({ key, runtimeSessionIds, roundCount }) => [key, runtimeSessionIds, roundCount]),
          [
            ["task-a", ["session-multi"], 1],
            ["task-b", ["session-multi"], 1],
          ],
        );
        assert.deepEqual(validateDaemonTaskDispatches(page), []);
      }
    } finally {
      projection?.close();
      removeTempRepository(rootDir);
    }
  });

  async function withRuntime<T>(use: (fixture: ReturnType<typeof fixture>) => T | Promise<T>): Promise<T> {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-b-"));
    let current: ReturnType<typeof fixture> | undefined;
    try {
      initRepo(rootDir);
      current = fixture(rootDir);
      return await use(current);
    } finally {
      current?.projection.close();
      removeTempRepository(rootDir);
    }
  }
  function fixture(rootDir: string) {
    const store = makeTaskEventStore({ repoId: "runtime-b", rootDir }),
      projection = makeTaskProjection({ rootDir, eventStore: store }),
      events = [installation(), dispatch(), started(), taskBound()];
    for (const event of events) {
      store.append({ event, plan: runtimeWritePlan(event), blobs: [] });
      projection.apply(event);
    }
    const session = projection.readRuntimeSession("runtime-session") as RuntimeSession & { attachable: boolean },
      fixedNow = new Date("2026-08-13T00:00:00.000Z"),
      stream = makeAgentRuntimeStreamHub({
        repoId: "runtime-test",
        readSession: () => session,
        canAttach: ({ attachable }) => attachable,
        now: () => fixedNow,
      });
    return { rootDir, store, projection, stream, events, session };
  }
  function runtimeWritePlan(event: AgentRuntimeEventV1): FrozenWritePlan {
    return Object.freeze({
      commandType: event.type,
      targets: Object.freeze(
        [
          { kind: "event_file", path: eventObjectTarget(event.opId), operation: "create" },
          { kind: "event_head", path: "harness/events/head.json", operation: "replace" },
          { kind: "projection_invalidation", projection: "agent-runtime/v1", key: event.opId },
        ].map((target) => Object.freeze(target)),
      ),
    }) as FrozenWritePlan;
  }
  function event<T extends AgentRuntimeEventV1["type"]>(
    type: T,
    payload: Extract<AgentRuntimeEventV1, { readonly type: T }>["payload"],
    revision: number,
  ): AgentRuntimeEventV1 {
    return {
      schema: "agent-runtime-event/v1",
      eventId: `event-${revision}`,
      workspaceRevision: revision,
      opId: `op-${revision}`,
      actor,
      source: "local",
      occurredAt: `2026-08-13T00:00:0${revision}.000Z`,
      type,
      payload,
    } as AgentRuntimeEventV1;
  }
  function installation(): AgentRuntimeEventV1 {
    return event(
      "runtime_installation_observed",
      {
        installationId: "installation-runtime",
        kindId: "codex",
        protocolFamily: "codex",
        hostRef: "host:local",
        version: "1.0.0",
        discoverySource: "wrapper",
        capabilities: ["structured_witness", "attach"],
      },
      1,
    );
  }
  function dispatch(): AgentRuntimeEventV1 {
    return event(
      "runtime_dispatch_requested",
      {
        dispatchId: "dispatch-runtime",
        runtimeSessionId: "runtime-session",
        instanceId: definition.instanceId,
        installationId: definition.installationId,
        kindId: definition.kindId,
        dispatchKey: "runtime-once",
        definitionSnapshotRef: "artifact:runtime-definition/test",
        definitionSnapshot: definition,
      },
      2,
    );
  }
  function started(): AgentRuntimeEventV1 {
    return event(
      "runtime_session_started",
      {
        runtimeSessionId: "runtime-session",
        instanceId: definition.instanceId,
        installationId: definition.installationId,
        kindId: definition.kindId,
        definitionSnapshotRef: "artifact:runtime-definition/test",
        launchGeneration: 1,
        attachable: true,
      },
      3,
    );
  }
  function taskBound(): AgentRuntimeEventV1 {
    return event(
      "runtime_session_task_bound",
      {
        runtimeSessionId: "runtime-session",
        taskId: "task-runtime",
        executionId: "execution-runtime",
        providerSessionId: "provider-runtime",
        transcriptRef: "file:runtime/session.jsonl",
      },
      4,
    );
  }
  function fixtureAtRevision(_rootDir: string, revision: number): AgentRuntimeEventV1[] {
    const values = [installation(), dispatch(), started()];
    return values.map(
      (value, index) =>
        ({
          ...value,
          eventId: `event-cas-${revision + index}`,
          opId: `op-cas-${revision + index}`,
          workspaceRevision: revision + index,
          occurredAt: `2026-08-13T00:01:0${index}.000Z`,
        }) as AgentRuntimeEventV1,
    );
  }
  const definition: AgentDefinitionSnapshot = {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId: "instance-runtime",
    installationId: "installation-runtime",
    kindId: "codex",
    providerId: "openai",
    model: "gpt-5.6-sol",
    reasoningEffort: "high",
    ...agentDefinitionSnapshotEndpoint("https://runtime.example/v1"),
    authMode: "api-key",
  };
  function secretKeys(value: unknown, found: string[] = []): string[] {
    if (Array.isArray(value)) {
      value.forEach((item) => secretKeys(item, found));
      return found;
    }
    if (!value || typeof value !== "object") return found;
    for (const [key, item] of Object.entries(value)) {
      if (["credential", "secret", "token", "transcript", "stdout", "stderr"].includes(key)) found.push(key);
      secretKeys(item, found);
    }
    return found;
  }
  function initRepo(rootDir: string): void {
    cloneGoldenGitRepo(rootDir, { variant: "basic" });
  }

  test("runtime overview pages at the server before DTO and dispatch expansion", () => {
    const session = (runtimeSessionId: string): RuntimeSession => ({
        runtimeSessionId,
        instanceId: "instance-1",
        installationId: "installation-1",
        kindId: "codex",
        definitionSnapshotRef: "artifact:runtime-definition/test",
        providerSessionId: null,
        transcriptRef: null,
        launchGeneration: 1,
        liveness: "live",
        attachable: false,
        taskBindings: [],
        outcome: null,
        exitCode: null,
        resultRef: null,
        lastObservedAt: "2026-09-12T00:00:00.000Z",
      }),
      rows = Array.from({ length: 12 }, (_, index) => session(`runtime-${String(index).padStart(2, "0")}`));
    let unboundedReads = 0,
      exactDispatchReads = 0,
      pageQuery: unknown;
    const projection = {
      readDispatchLifecycle: () => ({ status: "ready", watermark: 1, sourceRevision: 1, rows: [], nextCursor: null }),
      readCut: () => ({ status: "ready", watermark: 1 }),
      readRuntimeSessionPage: (query: { includeRemainingCount?: boolean }) => (
        (pageQuery = query),
        { rows, nextRuntimeSessionId: "runtime-11", remainingCount: query.includeRemainingCount ? 13 : null }
      ),
      readRuntimeSessions: () => ((unboundedReads += 1), rows),
      readRuntimeInstallations: () => [],
      readRuntimeDispatch: () => ((exactDispatchReads += 1), null),
      readRuntimeSessionEvents: () => [],
      readRuntimeSessionEventsByType: () => [],
      currentLease: () => null,
    };
    const overview = makeAgentRuntimeReadModel({
      store: {} as never,
      projection: projection as never,
    }).overview({ limit: 12 });
    assert.equal(overview.sessions.length, 12);
    assert.equal(unboundedReads, 0);
    assert.equal(exactDispatchReads, 12);
    assert.deepEqual(pageQuery, { limit: 12, includeRemainingCount: false });
    assert.deepEqual(overview.page, {
      limit: 12,
      cursor: null,
      nextCursor: "runtime-session:runtime-11",
      remainingCount: null,
    });
    makeAgentRuntimeReadModel({
      store: {} as never,
      projection: projection as never,
      includeRemainingCount: true,
    }).overview({ limit: 12 });
    assert.deepEqual(pageQuery, { limit: 12, includeRemainingCount: true });
  });

  test("provider output publication does not scale full projection reads with line count", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-publish-projection-"));
    cloneGoldenGitRepo(rootDir, { variant: "basic" });
    cloneGoldenSqliteStoreFiles(rootDir, "runtime-projection", { variant: "basic" });

    const store = makeTaskEventStore({ repoId: "runtime-projection", rootDir });
    const projection = makeTaskProjection({ rootDir, eventStore: store });
    const session: RuntimeSession = {
      runtimeSessionId: "runtime-session",
      instanceId: "instance-runtime",
      installationId: "installation-runtime",
      kindId: "codex",
      definitionSnapshotRef: "artifact:runtime-definition/test",
      providerSessionId: null,
      transcriptRef: null,
      launchGeneration: 1,
      liveness: "live",
      attachable: true,
      taskBindings: [],
      outcome: null,
      exitCode: null,
      resultRef: null,
      lastObservedAt: "2026-08-13T00:00:00.000Z",
    };
    let fullProjectionReads = 0;
    const stream = makeAgentRuntimeStreamHub({
      repoId: "runtime-test",
      readSession: (runtimeSessionId) => {
        fullProjectionReads += 1;
        projection.list();
        return runtimeSessionId === session.runtimeSessionId ? session : null;
      },
      canAttach: ({ attachable }) => attachable,
      now: () => new Date("2026-08-13T00:00:00.000Z"),
    });
    const active = {
      runtimeSessionId: session.runtimeSessionId,
      kindId: "codex",
      stream: { appendProviderEvent: () => undefined },
      durableOutputCount: 0,
      finalText: null,
      failureText: null,
      providerOutcome: null,
      writeItemObserved: false,
      planObserved: false,
      planIncomplete: false,
      protocolError: false,
    } as never;
    const context = {
      input: { stream, now: () => "2026-08-13T00:00:00.000Z" },
      parseProviderFrame,
      bindProvider: async () => undefined,
      markProtocolError: () => assert.fail("valid provider output was rejected"),
      isStructuredSuccessResult: () => false,
    };

    try {
      for (let index = 0; index < 1_000; index += 1)
        await consumeProviderLine(
          context,
          active,
          JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: `line-${index}` },
          }),
        );

      assert.equal(fullProjectionReads, 0);
      const attached = await stream.attach(session.runtimeSessionId);
      assert.equal(attached.initial.ok, true);
      attached.detach();
      await stream.issueWitnessToken(session.runtimeSessionId, {
        principalId: "person-owner",
        source: "local",
      });
      assert.equal(fullProjectionReads, 2);
    } finally {
      stream.close();
      projection.close();
      removeTempRepository(rootDir);
    }
  });

  test("runtime reads retain a session whose installation witness is missing", (t) =>
    withMissingInstallationRuntime(false, ({ reads }) => {
      const overview = reads.overview({}),
        session = overview.sessions[0]!;
      assert.equal(overview.status, "ready");
      assert.equal(session.runtimeSessionId, "runtime-historical");
      assert.equal(session.kindId, "claude");
      assert.equal(session.attachCapability, "unsupported");
      assert.equal(session.installationState, "missing");
      assert.deepEqual(session.installationError, {
        code: "runtime_installation_not_found",
        hint: "Runtime installation installation-missing was not found.",
      });
      assert.deepEqual(validateAgentRuntimeOverview(overview), []);
      const single = reads.session({ runtimeSessionId: session.runtimeSessionId });
      assert.deepEqual(single.session, session);
      assert.deepEqual(validateAgentRuntimeSession(single), []);
      t.diagnostic(JSON.stringify({ status: overview.status, session }));
    }));

  test("an installation-backed session DTO extends the previous wire shape with a lifecycle receipt", () =>
    withMissingInstallationRuntime(true, ({ reads }) => {
      const session = reads.overview({}).sessions[0]!;
      assert.deepEqual(session, {
        lifecycle: session.lifecycle,
        runtimeSessionId: "runtime-historical",
        nodeId: "center",
        providerSessionId: null,
        instanceId: "instance-historical",
        installationId: "installation-present",
        kindId: "claude",
        definitionSnapshotRef: "artifact:runtime-definition/test",
        definitionSnapshot: {
          authMode: "subscription",
          configVersion: 1,
          endpointKind: "official",
          baseUrlHash: null,
          installationId: "installation-present",
          instanceId: "instance-historical",
          kindId: "claude",
          model: "claude-opus",
          providerId: "anthropic",
          reasoningEffort: null,
          schema: "agent-definition-snapshot/v1",
        },
        definitionSnapshotPersisted: true,
        liveness: "live",
        semanticState: "running",
        effectivePermissionMode: "unknown",
        requestedPermissionMode: null,
        permissionModeSource: "unknown",
        attachCapability: "unsupported",
        streamCursor: null,
        associations: [],
        activity: {
          lastObservedAt: "2026-09-03T00:00:03.000Z",
          outcome: null,
          exitCode: null,
          resultRef: null,
          missingEvidence: null,
        },
      });
      assert.equal(Object.hasOwn(session, "installationState"), false);
      assert.equal(Object.hasOwn(session, "installationError"), false);
    }));

  test("public session lifecycle does not depend on local process evidence", () =>
    withMissingInstallationRuntime(true, ({ reads, projection }) => {
      const canonical = projection.readRuntimeSession("runtime-historical")!,
        session = reads.session({ runtimeSessionId: canonical.runtimeSessionId }).session;
      assert.equal(session.lifecycle?.status, "ready");
      assert.equal(session.activity.lastObservedAt, canonical.lastObservedAt);
      assert.equal(session.attachCapability, "unsupported");
    }));

  test("public runtime overview and detail ignore local provider telemetry and expose accepted outcome metrics", () =>
    withMissingInstallationRuntime(true, ({ rootDir, store, projection }) => {
      openDispatchStream(rootDir, {
        dispatchId: "dispatch_000000000000000000000001",
        taskId: null,
        executionId: null,
        runtimeSessionId: "runtime-historical",
        instanceId: "instance-historical",
        startedAt: "2026-09-03T00:00:00.000Z",
      });
      appendRuntimeWorkerRecord(rootDir, "dispatch_000000000000000000000001", {
        kind: "runtime_metrics",
        inputTokens: 999,
        cacheReadTokens: 0,
        outputTokens: 999,
        totalTokens: 1998,
        toolCallCount: 999,
        compacted: true,
      });
      const reads = makeAgentRuntimeReadModel({ store, projection });
      assert.equal(reads.session({ runtimeSessionId: "runtime-historical" }).session.metrics, undefined);
      const metrics = {
        inputTokens: 40,
        cacheReadTokens: 10,
        outputTokens: 20,
        totalTokens: 60,
        toolCallCount: 2,
        usageUnavailable: false,
      };
      const event = historicalEvent(
        "runtime_session_outcome_observed",
        {
          runtimeSessionId: "runtime-historical",
          outcome: "unknown",
          exitCode: null,
          resultRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
          result: null,
          runtimeMetrics: metrics,
        },
        4,
      );
      store.append({ event, plan: runtimeWritePlan(event), blobs: [] });
      projection.apply(event);
      assert.deepEqual(reads.overview({ limit: 16 }).sessions[0]?.metrics, { ...metrics, compacted: null });
    }));

  test("session detail reports the context fill its provider measured and never invents a window", () =>
    withMissingInstallationRuntime(true, ({ rootDir, store, projection }) => {
      const details = () => makeAgentRuntimeReadModel({ store, projection, rootDir });
      openDispatchStream(rootDir, {
        dispatchId: "dispatch_000000000000000000000001",
        taskId: null,
        executionId: null,
        runtimeSessionId: "runtime-historical",
        instanceId: "instance-historical",
        startedAt: "2026-09-03T00:00:00.000Z",
      });
      // A provider that reports no window: the detail carries no context at all, so the renderer
      // draws no percentage instead of dividing by a default.
      assert.equal(details().session({ runtimeSessionId: "runtime-historical" }).session.context, undefined);

      appendRuntimeWorkerRecord(rootDir, "dispatch_000000000000000000000001", {
        kind: "provider_event",
        event: {
          type: "acp.update",
          update: { sessionUpdate: "usage_update", used: 516_976, size: 1_000_000 },
          usage: { used: 516_976, context_size: 1_000_000 },
        },
      });
      const detail = details().session({ runtimeSessionId: "runtime-historical" }).session;
      assert.deepEqual(detail.context, { usedTokens: 516_976, windowTokens: 1_000_000 });
      // The GUI's response validator accepts the new facet, and still rejects a window no meter
      // could divide by or a fill with no window behind it.
      const read = details().session({ runtimeSessionId: "runtime-historical" });
      assert.deepEqual(validateAgentRuntimeSession(read), []);
      assert.deepEqual(
        validateAgentRuntimeSession({ ...read, session: { ...detail, context: { usedTokens: 5, windowTokens: 0 } } }),
        ["agent runtime session is invalid"],
      );
      assert.deepEqual(validateAgentRuntimeSession({ ...read, session: { ...detail, context: { usedTokens: 5 } } }), [
        "agent runtime session is invalid",
      ]);
      // List reads stay cheap: the fill probe is detail-only and the overview never carries it.
      assert.equal(details().overview({ limit: 16 }).sessions[0]?.context, undefined);
    }));

  function withMissingInstallationRuntime(
    installationPresent: boolean,
    use: (fixture: {
      readonly reads: ReturnType<typeof makeAgentRuntimeReadModel>;
      readonly store: ReturnType<typeof makeTaskEventStore>;
      readonly projection: ReturnType<typeof makeTaskProjection>;
      readonly stream: ReturnType<typeof makeAgentRuntimeStreamHub>;
      readonly rootDir: string;
    }) => void,
  ): void {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-missing-installation-"));
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      cloneGoldenGitRepo(rootDir, { variant: "basic" });
      cloneGoldenSqliteStoreFiles(rootDir, "runtime-missing-installation", { variant: "basic" });
      const store = makeTaskEventStore({ repoId: "runtime-missing-installation", rootDir });
      projection = makeTaskProjection({ rootDir, eventStore: store });
      const installationId = installationPresent ? "installation-present" : "installation-missing";
      for (const event of events(installationId)) {
        store.append({ event, plan: runtimeWritePlan(event), blobs: [] });
        projection.apply(event);
      }
      const stream = makeAgentRuntimeStreamHub({
        repoId: "runtime-test",
        readSession: (runtimeSessionId) => projection!.readRuntimeSession(runtimeSessionId),
        canAttach: () => true,
      });
      use({ reads: makeAgentRuntimeReadModel({ store, projection }), store, projection, stream, rootDir });
    } finally {
      projection?.close();
      removeTempRepository(rootDir);
    }
  }

  function events(installationId: string): readonly AgentRuntimeEventV1[] {
    const snapshot = historicalDefinition(installationId);
    return [
      historicalEvent(
        "runtime_installation_observed",
        {
          installationId: "installation-present",
          kindId: "claude",
          protocolFamily: "claude-compatible",
          hostRef: "host:local",
          version: "1.0.0",
          discoverySource: "wrapper",
          capabilities: ["structured_witness", "attach"],
        },
        1,
      ),
      historicalEvent(
        "runtime_dispatch_requested",
        {
          dispatchId: "dispatch_000000000000000000000001",
          runtimeSessionId: "runtime-historical",
          instanceId: snapshot.instanceId,
          installationId,
          kindId: snapshot.kindId,
          dispatchKey: "historical-once",
          definitionSnapshotRef: "artifact:runtime-definition/test",
          definitionSnapshot: snapshot,
        },
        2,
      ),
      historicalEvent(
        "runtime_session_started",
        {
          runtimeSessionId: "runtime-historical",
          instanceId: snapshot.instanceId,
          installationId,
          kindId: snapshot.kindId,
          definitionSnapshotRef: "artifact:runtime-definition/test",
          launchGeneration: 1,
          attachable: true,
        },
        3,
      ),
    ];
  }

  function historicalDefinition(installationId: string): AgentDefinitionSnapshot {
    return {
      authMode: "subscription",
      endpointKind: "official",
      baseUrlHash: null,
      configVersion: 1,
      installationId,
      instanceId: "instance-historical",
      kindId: "claude",
      model: "claude-opus",
      providerId: "anthropic",
      reasoningEffort: null,
      schema: "agent-definition-snapshot/v1",
    };
  }

  function historicalEvent<T extends AgentRuntimeEventV1["type"]>(
    type: T,
    payload: Extract<AgentRuntimeEventV1, { readonly type: T }>["payload"],
    revision: number,
  ): AgentRuntimeEventV1 {
    return {
      schema: "agent-runtime-event/v1",
      eventId: `event-${revision}`,
      workspaceRevision: revision,
      opId: `op-${revision}`,
      actor,
      source: "local",
      occurredAt: `2026-09-03T00:00:0${revision}.000Z`,
      type,
      payload,
    } as AgentRuntimeEventV1;
  }

  test("all public runtime facets answer with owner control files trapped and the canonical SQLite port available", (t) =>
    withRuntime(({ store, projection }) => {
      const reads = makeAgentRuntimeReadModel({ store, projection });
      const read = () => [
        reads.overview({}),
        reads.session({ runtimeSessionId: "runtime-session" }),
        reads.events({ runtimeSessionId: "runtime-session", afterCursor: "lifecycle:0" }),
        reads.sessionGroups({}),
      ];
      const before = read();
      const canonicalExists = fs.existsSync,
        canonicalStat = fs.statSync;
      for (const method of ["readFileSync", "openSync", "readdirSync", "statSync", "existsSync", "unlinkSync"] as const)
        t.mock.method(fs, method, (file: string) => {
          if (file === projection.path && method === "existsSync") return canonicalExists(file);
          if (file === projection.path && method === "statSync") return canonicalStat(file);
          throw new Error(`public runtime reader touched ${method}: ${file}`);
        });
      syncBuiltinESMExports();
      try {
        assert.deepEqual(read(), before);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    }));
});

// --- Consolidated from agent-runtime-instance-auth-probe.integration.test.ts ---
describe("agent-runtime-instance-auth-probe", () => {
  const cases = createAgentRuntimeInstanceAuthProbeCases();
  test("Codex authStatus stays read-only on custom gateway 401 without issuing active inference", cases.case0);
  test("Codex authStatus never overwrites ready status with runtime_quota_unavailable on 429", cases.case1);
  test("Codex authStatus stays read-only on locally present refresh token without active exec", cases.case2);
  test("Codex probe stays ready after a successful provider dispatch without extra inference calls", cases.case3);
  describe("agent-runtime-quote", () => {
    test("quotes token input from the daemon-owned price table", cases.case4);
    test("quotes byte input and applies the fixed code-run floor", cases.case5);
    test("unknown models fail closed instead of producing a zero-price quote", cases.case6);
    test("quotes a provider tuple at the public DeepSeek rate while retaining the dispatched model ID", cases.case7);
    test("quote input validation requires exactly one estimate and bounds output", cases.case8);
    test("quote is advertised by protocol.hello and served on the local socket contract", cases.case9);
    test("quote rejects fleet TLS callers at the daemon ACL boundary", cases.case10);
    test("quote RPC treats prototype property names as unpriced models", cases.case11);
    test("real local socket calls return priced and unpriced quote receipts", cases.case12);
    test("the quote descriptor is a no-repository read-only method", cases.case13);
  });
});
// --- Consolidated from ask-agent-allowlist.integration.test.ts ---
describe("ask-agent-allowlist", () => {
  const { scenarios, runScenario } = createAskAgentAllowlistCases();
  for (const scenario of scenarios) test(scenario.name, { timeout: 120_000 }, async (t) => runScenario(scenario, t));
});
// --- Consolidated from ask-agent-conversation.integration.test.ts ---
describe("ask-agent-conversation", () => {
  const cases = createAskAgentConversationCases();
  test(
    "ask conversation keeps one provider session across chain-following resume rounds",
    { timeout: 60_000 },
    cases.case0,
  );
});
