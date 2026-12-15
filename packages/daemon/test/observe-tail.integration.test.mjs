// harness-test-tier: integration
import test, { describe } from "node:test";
import { materializeCellReplica } from "./edge-repository-cut.fixtures.ts";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDaemonConnLog } from "../src/daemon-host/conn-log.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { daemonStdioLogPath, openDaemonLifecycleLog } from "../src/daemon-host/lifecycle-log.ts";
import { readObserveTail, readObserveEventTail } from "../src/daemon-host/observe-tail.ts";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { validateDaemonRpcCall } from "../src/daemon-host/protocol/daemon-protocol-rpc-validation.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { daemonRequestLogPath, openDaemonRequestLog } from "../src/daemon-host/request-log.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { measureReadCosts, evaluateReadMeasurements } from "../../../tools/gates/cost-budget-reads.mjs";
import { READ_PROBES } from "./fixtures/g38-read-cost.mjs";
import pg from "pg";
import { canonicalEventEntityRefs, sha256Text } from "@harness-anything/kernel";
import { serializeCanonicalEventUnchecked } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { compileFactWrite } from "@harness-anything/kernel/internal/domain/fact-event.ts";
import { createPgStorageBackend } from "../../storage/src/pg/backend.ts";
import { createPgTaskQueryReader } from "../../storage/src/pg/pg-task-query-reader.ts";
import { rebuildPgProjection } from "../../storage/src/pg/pg-task-event-materialize.ts";
import { withPostgresTransaction } from "../../storage/src/postgres/transaction.ts";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { fact } from "../../storage/test/store/relation-graph-projection.fixtures.ts";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import { planRowsRead } from "./fixtures/g38-read-probe.mjs";

describe("observe-tail.integration.test.mjs", () => {
  const actor = { principal: { personId: "person-observer" }, executor: null };
  const binding = withPolicyGroup({ actor, source: "local" }, "admin");
  const at = (iso) => () => new Date(iso);

  test("observe.tail exposes the 3x3 mode matrix and advances only when the source advances", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-observe-tail-"));
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-observe-tail-user-"));
    const repoId = workspaceId("observe-tail");
    const daemonId = "observe-tail-daemon";
    let cell;
    try {
      initRepo(rootDir);
      const requestLog = openDaemonRequestLog({
        resolveRootDir: (candidate) => (candidate === repoId ? rootDir : undefined),
        now: at("2026-08-26T04:00:00.000Z"),
      });
      requestLog.record({
        method: "repo.tasks.list",
        repoId,
        command: "task-list",
        connectionId: "observe-request-1",
        auth: {
          transportKind: "unix-socket",
          unixSocketOwnerBoundary: {
            ownerUid: typeof process.getuid === "function" ? process.getuid() : 0,
            source: "unix-socket-filesystem-owner-boundary",
          },
        },
        executor: null,
        ok: true,
        outcome: "applied",
        code: null,
        opId: null,
        durationMs: 2,
      });
      // The request log keeps its file handle open between writes since #2470; settle before the
      // test ends so no handle is left for garbage collection to close.
      await requestLog.settle();
      let connLog = openDaemonConnLog({
        userRoot,
        daemonId,
        now: at("2026-08-26T04:00:00.000Z"),
      });
      connLog.connectionOpened("observe-connection-1", "unix-socket");
      await connLog.settle();

      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "observe-tail-local",
        mode: "local",
      });
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task-observe-first", title: "Observe first" }, binding))
          .outcome,
        "applied",
      );

      const firstEvents = await hostObserve(
        cell,
        { repoId, userRoot, daemonId },
        { kind: "events", direction: "history" },
      );
      assertAvailable(firstEvents, "local", "events");
      assert.ok(firstEvents.items.length > 0);
      assert.equal(firstEvents.liveCursor.kind, "events");
      const unchangedEvents = await cell.observeTail(
        { kind: "events", direction: "follow", cursor: firstEvents.liveCursor },
        { userRoot, daemonId },
      );
      assertAvailable(unchangedEvents, "local", "events");
      assert.deepEqual(unchangedEvents.items, []);
      assert.deepEqual(unchangedEvents.liveCursor, firstEvents.liveCursor);

      assert.equal(
        (await cell.run({ kind: "task-create", taskId: "task-observe-second", title: "Observe second" }, binding))
          .outcome,
        "applied",
      );
      const appendedEvents = await cell.observeTail(
        { kind: "events", direction: "follow", cursor: firstEvents.liveCursor },
        { userRoot, daemonId },
      );
      assertAvailable(appendedEvents, "local", "events");
      assert.ok(appendedEvents.items.length > 0);
      assert.ok(appendedEvents.liveCursor.revision > firstEvents.liveCursor.revision);

      const localRepoLog = await cell.observeTail({ kind: "repo-log", direction: "history" }, { userRoot, daemonId });
      assertAvailable(localRepoLog, "local", "repo-log");
      assert.equal(
        localRepoLog.items.some((item) => item.connectionId === "observe-request-1"),
        true,
      );
      const localDaemonLog = await cell.observeTail(
        { kind: "daemon-log", direction: "history" },
        { userRoot, daemonId },
      );
      assertAvailable(localDaemonLog, "local", "daemon-log");
      assert.equal(
        localDaemonLog.items.some((item) => item.event === "conn_open"),
        true,
      );
      const unchangedDaemonLog = await cell.observeTail(
        { kind: "daemon-log", direction: "follow", cursor: localDaemonLog.liveCursor },
        { userRoot, daemonId },
      );
      assertAvailable(unchangedDaemonLog, "local", "daemon-log");
      assert.deepEqual(unchangedDaemonLog.items, []);
      assert.deepEqual(unchangedDaemonLog.liveCursor, localDaemonLog.liveCursor);
      await cell.close();
      cell = undefined;

      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "observe-tail-center",
        mode: "remote-center",
      });
      assertAvailable(
        await cell.observeTail({ kind: "events", direction: "history" }, { userRoot, daemonId }),
        "remote-center",
        "events",
      );
      const centerRepoLog = await cell.observeTail({ kind: "repo-log", direction: "history" }, { userRoot, daemonId });
      assertUnavailable(centerRepoLog, "remote-center", "repo-log", "center-request-log-not-wired", null);
      assertAvailable(
        await cell.observeTail({ kind: "daemon-log", direction: "history" }, { userRoot, daemonId }),
        "remote-center",
        "daemon-log",
      );
      const edgeCut = await materializeCellReplica(rootDir, repoId, actor.principal.personId, userRoot);
      await cell.close();
      cell = undefined;

      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        userRoot,
        ownerId: "observe-tail-edge",
        mode: "remote-edge",
      });
      const edgeEvents = await cell.observeTail(
        { kind: "events", direction: "history" },
        { userRoot, daemonId },
        binding,
      );
      assertAvailable(edgeEvents, "remote-edge", "events");
      assert.equal(edgeEvents.cut.revision, edgeCut.revision);
      assert.throws(
        () => parseDaemonReadResult("observe.tail", { ...edgeEvents, freshness: null }),
        /complete replica cut/,
      );
      assertAvailable(
        await cell.observeTail({ kind: "repo-log", direction: "history" }, { userRoot, daemonId }),
        "remote-edge",
        "repo-log",
      );
      assertAvailable(
        await cell.observeTail({ kind: "daemon-log", direction: "history" }, { userRoot, daemonId }),
        "remote-edge",
        "daemon-log",
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
      removeTempRepository(userRoot);
    }
  });

  test("observe.tail follows a conn-log file identity across rotation and reports a retention gap", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-observe-gap-"));
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-observe-gap-user-"));
    const repoId = workspaceId("observe-tail-gap");
    const daemonId = "observe-tail-gap-daemon";
    let cell;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "observe-tail-gap" });
      let connLog = openDaemonConnLog({
        userRoot,
        daemonId,
        maxBytes: 1,
        keptDays: 1,
        now: at("2026-08-26T05:00:00.000Z"),
      });
      connLog.connectionOpened("gap-connection-1", "unix-socket");
      await connLog.settle();
      const beforeRetention = await cell.observeTail(
        { kind: "daemon-log", direction: "history" },
        { userRoot, daemonId },
      );
      assertAvailable(beforeRetention, "local", "daemon-log");
      assert.equal(beforeRetention.items.length, 1);

      connLog = openDaemonConnLog({
        userRoot,
        daemonId,
        maxBytes: 1,
        keptDays: 1,
        now: at("2026-08-26T05:00:00.000Z"),
      });
      connLog.connectionOpened("gap-connection-2", "unix-socket");
      await connLog.settle();
      const afterRename = await cell.observeTail(
        { kind: "daemon-log", direction: "follow", cursor: beforeRetention.liveCursor },
        { userRoot, daemonId },
      );
      assertAvailable(afterRename, "local", "daemon-log");
      assert.equal(afterRename.items.length, 1);
      assert.notEqual(afterRename.liveCursor.fileId, beforeRetention.liveCursor.fileId);
      const rotatedHistory = await cell.observeTail(
        { kind: "daemon-log", direction: "history" },
        { userRoot, daemonId },
      );
      assert.deepEqual(
        rotatedHistory.items.map((item) => item.conn),
        ["c-1", "c-1"],
      );

      // Retention is age-based now: same-day size rotation never deletes, so the cursor's file
      // leaves the retention window only when its day ages out of keptDays. Day pruning runs when
      // a newer day's file already exists, so the aged day needs one further write to disappear.
      connLog = openDaemonConnLog({
        userRoot,
        daemonId,
        maxBytes: 1,
        keptDays: 1,
        now: at("2026-08-28T05:00:00.000Z"),
      });
      connLog.connectionOpened("gap-connection-3", "unix-socket");
      await connLog.settle();
      connLog = openDaemonConnLog({
        userRoot,
        daemonId,
        maxBytes: 1,
        keptDays: 1,
        now: at("2026-08-28T05:00:00.000Z"),
      });
      connLog.connectionOpened("gap-connection-4", "unix-socket");
      await connLog.settle();
      const afterRetention = await cell.observeTail(
        { kind: "daemon-log", direction: "follow", cursor: beforeRetention.liveCursor },
        { userRoot, daemonId },
      );
      assert.equal(afterRetention.status, "gap");
      assert.equal(afterRetention.gap.reason, "cursor-file-not-retained");
      assert.equal(afterRetention.gap.requestedFileId, beforeRetention.liveCursor.fileId);
      assert.doesNotThrow(() => parseDaemonReadResult("observe.tail", afterRetention));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
      removeTempRepository(userRoot);
    }
  });

  test("observe.tail opens a 5000-line JSONL source at the latest page and pages backward", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-observe-reverse-"));
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-observe-reverse-user-"));
    const repoId = workspaceId("observe-reverse");
    const daemonId = "observe-reverse-daemon";
    let cell;
    try {
      initRepo(rootDir);
      const logPath = daemonRequestLogPath(rootDir),
        fixture = Array.from({ length: 5_000 }, (_, index) =>
          JSON.stringify({ schema: "daemon-request-log/v1", at: `fixture-${index + 1}`, seq: index + 1 }),
        ).join("\n");
      mkdirSync(path.dirname(logPath), { recursive: true });
      writeFileSync(logPath, `${fixture}\n`);
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "observe-reverse" });

      const latest = await cell.observeTail({ kind: "repo-log", direction: "history" }, { userRoot, daemonId });
      assertAvailable(latest, "local", "repo-log");
      assert.deepEqual(
        latest.items.map((item) => item.seq),
        Array.from({ length: 64 }, (_, index) => 4_937 + index),
      );

      const seen = [...latest.items];
      let page = latest;
      while (!page.done) {
        page = await cell.observeTail(
          { kind: "repo-log", direction: "history", cursor: page.historyCursor },
          { userRoot, daemonId },
        );
        seen.unshift(...page.items);
      }
      assert.equal(seen.length, 5_000);
      assert.equal(seen[0].seq, 1);
      assert.equal(seen.at(-1).seq, 5_000);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
      removeTempRepository(userRoot);
    }
  });

  test("observe.tail replays persisted ZCode transcript records", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-observe-zcode-"));
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-observe-zcode-user-"));
    const dispatchId = "dispatch_0123456789abcdef01234567";
    try {
      initRepo(rootDir);
      const stream = openDispatchStream(rootDir, {
        dispatchId,
        taskId: "task-zcode-transcript",
        executionId: "execution-zcode-transcript",
        runtimeSessionId: "runtime-zcode-transcript",
        instanceId: "zcode-glm",
        kindId: "zcode",
        startedAt: "2026-09-05T00:00:00.000Z",
      });
      stream.appendProviderEvent(
        {
          type: "turn.started",
          sessionId: "session-zcode",
          turnId: "turn-zcode",
        },
        "2026-09-05T00:00:00.001Z",
      );
      stream.appendProviderEvent(
        {
          type: "model.streaming",
          sessionId: "session-zcode",
          turnId: "turn-zcode",
          payload: { kind: "reasoning_delta", delta: "Inspect " },
        },
        "2026-09-05T00:00:00.002Z",
      );
      stream.appendProviderEvent(
        {
          type: "model.streaming",
          sessionId: "session-zcode",
          turnId: "turn-zcode",
          payload: { kind: "reasoning_delta", delta: "persisted state." },
        },
        "2026-09-05T00:00:00.002Z",
      );
      stream.appendProviderEvent(
        {
          type: "model.streaming",
          sessionId: "session-zcode",
          turnId: "turn-zcode",
          payload: {
            kind: "tool_call",
            toolCallId: "call-zcode",
            toolName: "Read",
            input: { file_path: "task_plan.md" },
          },
        },
        "2026-09-05T00:00:00.003Z",
      );
      stream.appendProviderEvent(
        {
          type: "tool.updated",
          sessionId: "session-zcode",
          turnId: "turn-zcode",
          payload: { kind: "result", toolCallId: "call-zcode", result: "Task contract." },
        },
        "2026-09-05T00:00:00.004Z",
      );
      stream.appendProviderEvent(
        {
          type: "model.streaming",
          sessionId: "session-zcode",
          turnId: "turn-zcode",
          payload: { kind: "text_delta", delta: "bounded fix." },
        },
        "2026-09-05T00:00:00.004Z",
      );
      stream.appendProviderEvent(
        {
          type: "result",
          sessionId: "session-zcode",
          turnId: "turn-zcode",
          response: "Implemented the bounded fix.",
          usage: { totalTokens: 42 },
        },
        "2026-09-05T00:00:00.005Z",
      );

      const page = await readObserveTail({
        repoId: workspaceId("observe-zcode"),
        rootDir,
        mode: "local",
        projection: {},
        userRoot,
        daemonId: "observe-zcode-daemon",
        payload: { kind: "dispatch", dispatchId, direction: "history" },
      });

      assertAvailable(page, "local", "dispatch");
      assert.deepEqual(
        page.items.map((record) => [record.kind, record.event?.type]),
        [
          ["provider_event", "turn.started"],
          ["provider_event", "model.streaming"],
          ["provider_event", "model.streaming"],
          ["provider_event", "model.streaming"],
          ["provider_event", "tool.updated"],
          ["provider_event", "model.streaming"],
          ["provider_event", "result"],
        ],
      );
    } finally {
      removeTempRepository(rootDir);
      removeTempRepository(userRoot);
    }
  });

  test("observe.tail replays persisted ACP transcript records and drops bookkeeping frames", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-observe-acp-"));
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-observe-acp-user-"));
    const dispatchId = "dispatch_0123456789abcdef01234568";
    try {
      initRepo(rootDir);
      const stream = openDispatchStream(rootDir, {
        dispatchId,
        taskId: "task-acp-transcript",
        executionId: "execution-acp-transcript",
        runtimeSessionId: "runtime-acp-transcript",
        instanceId: "devin-main",
        kindId: "devin",
        startedAt: "2026-09-15T00:00:00.000Z",
      });
      stream.appendProviderEvent(
        { type: "acp.session", sessionId: "session-acp", modes: ["bypass"], currentMode: "bypass" },
        "2026-09-15T00:00:00.001Z",
      );
      stream.appendProviderEvent(
        {
          type: "acp.update",
          sessionId: "session-acp",
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Inspect " } },
        },
        "2026-09-15T00:00:00.002Z",
      );
      stream.appendProviderEvent(
        {
          type: "acp.update",
          sessionId: "session-acp",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking." } },
        },
        "2026-09-15T00:00:00.003Z",
      );
      stream.appendProviderEvent(
        {
          type: "acp.update",
          sessionId: "session-acp",
          update: { sessionUpdate: "tool_call", toolCallId: "read:0", title: "Read file" },
        },
        "2026-09-15T00:00:00.004Z",
      );
      stream.appendProviderEvent(
        {
          type: "acp.update",
          sessionId: "session-acp",
          update: { sessionUpdate: "usage_update", usage: { used: 42 } },
        },
        "2026-09-15T00:00:00.005Z",
      );
      stream.appendProviderEvent(
        { type: "acp.result", sessionId: "session-acp", stopReason: "end_turn", finalText: "Checking." },
        "2026-09-15T00:00:00.006Z",
      );

      const page = await readObserveTail({
        repoId: workspaceId("observe-acp"),
        rootDir,
        mode: "local",
        projection: {},
        userRoot,
        daemonId: "observe-acp-daemon",
        payload: { kind: "dispatch", dispatchId, direction: "history" },
      });

      assertAvailable(page, "local", "dispatch");
      assert.deepEqual(
        page.items.map((record) => [record.kind, record.event?.type, record.event?.update?.sessionUpdate]),
        [
          ["provider_event", "acp.session", undefined],
          ["provider_event", "acp.update", "agent_thought_chunk"],
          ["provider_event", "acp.update", "agent_message_chunk"],
          ["provider_event", "acp.update", "tool_call"],
          ["provider_event", "acp.result", undefined],
        ],
      );
    } finally {
      removeTempRepository(rootDir);
      removeTempRepository(userRoot);
    }
  });

  // The lifecycle sink is only tailable because it is a sink of its own. This test writes both
  // sinks the way the daemon does — structured records through the recorder, a bare child stdout
  // line straight to the stdio path — so it goes red with log_record_invalid the moment the two
  // paths collapse back into one file.
  test("observe.tail reads the lifecycle sink while the daemon's raw stdio stays out of it", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-observe-lifecycle-"));
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-observe-lifecycle-user-"));
    const repoId = workspaceId("observe-lifecycle");
    const daemonId = "observe-lifecycle-daemon";
    let cell;
    try {
      initRepo(rootDir);
      const lifecycle = openDaemonLifecycleLog({
        userRoot,
        daemonId,
        pid: 4242,
        now: at("2026-09-04T05:00:00.000Z"),
      });
      lifecycle.record({ event: "process_start", endpoint: "/tmp/observe-lifecycle.sock" });
      lifecycle.record({ event: "runtime_spawn", runtimeSessionId: "runtime_observe_lifecycle", pid: 4243 });
      // The materializer diagnostics moved off bare stderr into this sink; they must read back
      // through the same tail, with their reason carried as a field rather than a text prefix.
      lifecycle.record({
        event: "materializer_candidate_blocked",
        repoId: "observe-lifecycle",
        revision: 12,
        reason: "resolve context/first.md through refresh-region-policy",
      });
      const stdioPath = daemonStdioLogPath(userRoot, daemonId);
      mkdirSync(path.dirname(stdioPath), { recursive: true });
      writeFileSync(stdioPath, "[wal-materializer] materialized revisions 1-2 (batch age, attempt 1)\n");

      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "observe-lifecycle" });
      const page = await cell.observeTail({ kind: "lifecycle", direction: "history" }, { userRoot, daemonId });
      assertAvailable(page, "local", "lifecycle");
      assert.deepEqual(
        page.items.map((item) => item.event),
        ["process_start", "runtime_spawn", "materializer_candidate_blocked"],
      );
      assert.equal(page.items[1].runtimeSessionId, "runtime_observe_lifecycle");
      assert.equal(page.items[2].revision, 12);
      assert.equal(page.items[2].reason, "resolve context/first.md through refresh-region-policy");
      assert.equal(page.liveCursor.kind, "lifecycle");

      const unchanged = await cell.observeTail(
        { kind: "lifecycle", direction: "follow", cursor: page.liveCursor },
        { userRoot, daemonId },
      );
      assertAvailable(unchanged, "local", "lifecycle");
      assert.deepEqual(unchanged.items, []);

      lifecycle.record({ event: "process_exit", exitCode: 0 });
      const followed = await cell.observeTail(
        { kind: "lifecycle", direction: "follow", cursor: page.liveCursor },
        { userRoot, daemonId },
      );
      assertAvailable(followed, "local", "lifecycle");
      assert.deepEqual(
        followed.items.map((item) => item.event),
        ["process_exit"],
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
      removeTempRepository(userRoot);
    }
  });

  async function hostObserve(cell, daemon, payload) {
    const context = {
      input: { userRoot: daemon.userRoot, daemonId: daemon.daemonId },
      cells: new Map([[daemon.repoId, cell]]),
      warming: new Map(),
      unavailable: new Map(),
      requireHostMode: () => undefined,
      attemptHostRecovery: async () => undefined,
      binding: async () => binding,
      hostCodedError: (code, message) => Object.assign(new Error(message), { code }),
      warmingMessage: () => "warming",
    };
    const call = { method: "observe.tail", params: { repo: { repoId: daemon.repoId }, payload } };
    assert.deepEqual(validateDaemonRpcCall(call), []);
    assert.notDeepEqual(
      validateDaemonRpcCall({ ...call, params: { ...call.params, payload: { kind: payload.kind } } }),
      [],
    );
    assert.notDeepEqual(
      validateDaemonRpcCall({
        ...call,
        params: { ...call.params, payload: { kind: payload.kind, direction: "follow" } },
      }),
      [],
    );
    assert.notDeepEqual(
      validateDaemonRpcCall({
        ...call,
        params: {
          ...call.params,
          payload: { kind: payload.kind, direction: "follow", cursor: { kind: "events", revision: -1 } },
        },
      }),
      [],
    );
    return createDaemonHostRepositoryApi(context).read(daemon.repoId, "observe.tail", payload, {
      transportKind: "unix-socket",
    });
  }

  function assertAvailable(result, mode, kind) {
    assert.equal(result.mode, mode);
    assert.equal(result.kind, kind);
    assert.ok(result.status === "ready" || result.status === "pending", JSON.stringify(result));
    assert.doesNotThrow(() => parseDaemonReadResult("observe.tail", result));
  }

  function assertUnavailable(result, mode, kind, reason, centerRevision) {
    assert.equal(result.mode, mode);
    assert.equal(result.kind, kind);
    assert.equal(result.status, "unavailable");
    assert.equal(result.unavailable.reason, reason);
    assert.equal(result.unavailable.centerRevision, centerRevision);
    assert.doesNotThrow(() => parseDaemonReadResult("observe.tail", result));
  }

  test("observe.tail respects scan budget on large JSONL files and pages backward safely", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-observe-budget-"));
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-observe-budget-user-"));
    const repoId = workspaceId("observe-budget");
    const daemonId = "observe-budget-daemon";
    let cell;
    try {
      initRepo(rootDir);
      const logPath = daemonRequestLogPath(rootDir),
        // 20,000 lines at ~80 bytes each = ~1.6MB, exceeding the 512KB scanBudgetBytes
        lines = Array.from({ length: 20_000 }, (_, index) =>
          JSON.stringify({
            schema: "daemon-request-log/v1",
            at: `entry-${index + 1}`,
            seq: index + 1,
            payload: "x".repeat(30),
          }),
        );
      mkdirSync(path.dirname(logPath), { recursive: true });
      writeFileSync(logPath, `${lines.join("\n")}\n`);
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "observe-budget" });

      const firstPage = await cell.observeTail({ kind: "repo-log", direction: "history" }, { userRoot, daemonId });

      assertAvailable(firstPage, "local", "repo-log");
      assert.equal(firstPage.items.length, 64);
      assert.equal(firstPage.done, false);
      assert.ok(firstPage.historyCursor !== null);

      // Follow pages backward using historyCursor
      let page = firstPage;
      let iterations = 0;
      const allItems = [...firstPage.items];
      while (!page.done && iterations < 500) {
        iterations += 1;
        page = await cell.observeTail(
          { kind: "repo-log", direction: "history", cursor: page.historyCursor },
          { userRoot, daemonId },
        );
        allItems.unshift(...page.items);
      }
      assert.equal(page.done, true);
      assert.equal(allItems.length, 20_000);
      assert.equal(allItems[0].seq, 1);
      assert.equal(allItems.at(-1).seq, 20_000);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
      removeTempRepository(userRoot);
    }
  });

  function initRepo(rootDir) {
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "Observe Tail Test");
    git(rootDir, "config", "user.email", "observe-tail@example.invalid");
    git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
  }

  function git(rootDir, ...args) {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
});

// Consolidated verbatim from packages/daemon/test/pg-task-read-cost.integration.test.mjs
describe("pg-task-read-cost.integration.test.mjs", () => {
  test("PG task point reads stay flat at 200 and 2000 historical tasks", async () => {
    const probeIds = [
        "document-point",
        "document-prefix",
        "output-point-same-task",
        "cli-task-show",
        "cli-task-read-set",
        "cli-task-review",
      ],
      probes = Object.fromEntries(probeIds.map((id) => [id, READ_PROBES[id]])),
      reads = [...new Set(probeIds.flatMap((id) => probes[id].reads))],
      section = {
        schema: "read-cost-scaling-budget/v1",
        knownScaling: [],
        readCoverage: {
          measured: Object.fromEntries(
            reads.map((id) => [id, { measurements: probeIds.filter((probe) => probes[probe].reads.includes(id)) }]),
          ),
          notApplicable: [],
        },
      },
      { measured } = await measureReadCosts(process.cwd(), {
        probeIds,
        backends: ["postgres"],
        dimensions: ["task-history"],
      }),
      result = evaluateReadMeasurements({
        section,
        inventory: reads.map((id) => ({ id })),
        probes,
        measured,
        backends: ["postgres"],
        dimensions: ["task-history"],
      });
    assert.deepEqual(result.errors, []);
  });
});

// Consolidated verbatim from packages/daemon/test/g38-scoped-observe-tail-bounded.integration.test.mjs
describe("g38-scoped-observe-tail-bounded.integration.test.mjs", () => {
  function collectScanNodes(plan, nodes = []) {
    if (/Scan$/u.test(plan["Node Type"] ?? "")) {
      nodes.push({
        nodeType: plan["Node Type"],
        relationName: plan["Relation Name"] ?? null,
        indexName: plan["Index Name"] ?? null,
        actualRows: plan["Actual Rows"] ?? 0,
        actualLoops: plan["Actual Loops"] ?? 1,
        rowsRemovedByFilter: plan["Rows Removed by Filter"] ?? 0,
      });
    }
    for (const child of plan.Plans ?? []) collectScanNodes(child, nodes);
    return nodes;
  }

  test(
    "F16: PostgreSQL scoped observe.tail (scopePersonId & filterNodeId) bounds scan to 500-revision window with advancing cursors and flat EXPLAIN rows across 4x non-matching history growth",
    { timeout: 180_000 },
    async () => {
      const pgFixture = await pgRuntimeFixture();
      const measureScopedWindow = async (nonMatchingCount) => {
        const rootDir = mkdtempSync(path.join(tmpdir(), `ha-pg-f16-scoped-${nonMatchingCount}-`)),
          repoId = `repo_pg_f16_scoped_${nonMatchingCount}`,
          visibleReader = "reader:visible",
          hiddenReader = "reader:hidden",
          fence = { repoId, holderId: "f16-scoped-writer", epoch: 1 },
          scope = {
            tenantId: "tenant_f16_scoped",
            projectId: `project_f16_scoped_${nonMatchingCount}`,
            policyEpoch: 1,
            readers: [visibleReader],
          };
        let pgReader;
        const originalQuery = pg.Client.prototype.query;
        try {
          initRepo(rootDir);
          const backend = createPgStorageBackend({ pool: pgFixture.pool, scope, repoId }),
            baseEvents = [],
            blobs = new Map(),
            eventReaders = new Map();
          let rev = 0;
          const makeFactBundle = (index, personId, source) => {
            rev += 1;
            const draft = fact(rev),
              sec = rev % 60,
              min = Math.floor(rev / 60) % 60,
              hr = Math.floor(rev / 3600) % 24,
              occurredAt = `2026-11-10T${String(hr).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`,
              compiled = compileFactWrite({
                event: {
                  ...draft,
                  factId: `F-${String(index).padStart(8, "0")}`,
                  opId: `op-f16-scoped-${rev}`,
                  eventId: `ev-f16-scoped-${rev}`,
                  occurredAt,
                  actor: { principal: { personId }, executor: null },
                  source,
                  payload: {
                    ...draft.payload,
                    statement: `f16-scoped-${personId}-${index}`,
                    evidenceSource: "f16-scoped-test",
                  },
                },
              });
            for (const blob of compiled.blobs) blobs.set(blob.sha256, Buffer.from(blob.body));
            return compiled;
          };

          // 3 early target events for person-target on edge-target (revisions 1..3)
          const firstBundle = makeFactBundle(1, "person-target", { kind: "node", nodeId: "edge-target" });
          await backend.eventStore.append(firstBundle, 0, fence);
          baseEvents.push(firstBundle.event);
          eventReaders.set(firstBundle.event.workspaceRevision, [visibleReader]);
          const expectedTarget = [firstBundle.event.workspaceRevision];
          for (let i = 2; i <= 3; i += 1) {
            const compiled = makeFactBundle(i, "person-target", { kind: "node", nodeId: "edge-target" });
            baseEvents.push(compiled.event);
            eventReaders.set(compiled.event.workspaceRevision, [visibleReader]);
            expectedTarget.push(compiled.event.workspaceRevision);
          }

          // Followed by `nonMatchingCount` events (mix of person-other visible + person-target RLS-hidden)
          for (let i = 0; i < nonMatchingCount; i += 1) {
            const isHiddenTarget = i % 2 === 1,
              compiled = makeFactBundle(
                10_000 + i,
                isHiddenTarget ? "person-target" : "person-other",
                isHiddenTarget ? { kind: "node", nodeId: "edge-target" } : { kind: "node", nodeId: "edge-other" },
              );
            baseEvents.push(compiled.event);
            eventReaders.set(compiled.event.workspaceRevision, [isHiddenTarget ? hiddenReader : visibleReader]);
          }
          const headRev = rev;

          await withPostgresTransaction(
            pgFixture.pool,
            async (client) => {
              for (const [sha, bytes] of blobs) {
                await client.query(
                  `INSERT INTO ha_content_blobs (tenant_id,project_id,sha256,size,body,readers,policy_epoch)
                   VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id,project_id,sha256) DO NOTHING`,
                  [
                    scope.tenantId,
                    scope.projectId,
                    sha,
                    bytes.byteLength,
                    bytes,
                    [visibleReader, hiddenReader],
                    scope.policyEpoch,
                  ],
                );
              }
              for (const raw of baseEvents.slice(1)) {
                const body = serializeCanonicalEventUnchecked(raw).trimEnd();
                await client.query(
                  `INSERT INTO ha_events(tenant_id,project_id,repo_id,revision,op_id,event_id,event_type,event_json,event_digest,occurred_at,policy_epoch,readers,entity_refs,actor_refs)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
                  [
                    scope.tenantId,
                    scope.projectId,
                    repoId,
                    raw.workspaceRevision,
                    raw.opId,
                    raw.eventId,
                    raw.type,
                    body,
                    `sha256:${sha256Text(body)}`,
                    raw.occurredAt,
                    scope.policyEpoch,
                    eventReaders.get(raw.workspaceRevision),
                    canonicalEventEntityRefs(raw),
                    [raw.actor.principal.personId, ...(raw.actor.executor ? [raw.actor.executor.id] : [])],
                  ],
                );
              }
              await client.query(
                "UPDATE ha_repo_heads SET revision=$5, head_op_id=$6 WHERE tenant_id=$1 AND project_id=$2 AND policy_epoch=$3 AND repo_id=$4",
                [scope.tenantId, scope.projectId, scope.policyEpoch, repoId, headRev, baseEvents.at(-1).opId],
              );
              await rebuildPgProjection(client, scope, {
                events: baseEvents,
                sourceRevision: headRev,
                readContentBlob: (sha) => blobs.get(sha) ?? null,
              });
            },
            { ...scope, readers: [visibleReader, hiddenReader] },
          );
          await pgFixture.adminPool.query("ANALYZE ha_events");

          const plans = [];
          let capturing = false;
          pg.Client.prototype.query = function (...args) {
            const promise = originalQuery.apply(this, args);
            const sql = typeof args[0] === "string" ? args[0] : (args[0]?.text ?? "");
            if (!capturing || !sql.includes("SELECT event.list_row FROM")) return promise;
            return promise.then(async (res) => {
              const explained = await originalQuery.call(
                  this,
                  `EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${sql}`,
                  args[1],
                ),
                plan = explained.rows[0]["QUERY PLAN"][0].Plan;
              plans.push({
                rowsRead: planRowsRead(plan),
                scanNodes: collectScanNodes(plan),
              });
              return res;
            });
          };

          pgReader = createPgTaskQueryReader({ connectionString: pgFixture.connectionString, scope, repoId });
          const recoveredPersonHistory = [],
            recoveredPersonFollow = [],
            recoveredNodeHistory = [];
          let firstPersonHistory, firstPersonFollow;

          pgReader.withSession((pgQueries) => {
            // 1. Positive: scopePersonId history steps cleanly across >500-revision sparse gap
            firstPersonHistory = readObserveEventTail({
              repoId,
              rootDir,
              mode: "local",
              projection: pgQueries,
              payload: { kind: "events", direction: "history", scopePersonId: "person-target" },
            });
            assert.equal(firstPersonHistory.done, false);
            assert.equal(firstPersonHistory.items.length, 0);
            assert.ok(firstPersonHistory.historyCursor.revision > 0);
            recoveredPersonHistory.push(...firstPersonHistory.items.map((item) => item.workspaceRevision));
            let hPage = firstPersonHistory;
            let steps = 0;
            while (!hPage.done) {
              steps += 1;
              assert.ok(steps <= 20, "history cursor must advance and terminate");
              hPage = readObserveEventTail({
                repoId,
                rootDir,
                mode: "local",
                projection: pgQueries,
                payload: {
                  kind: "events",
                  direction: "history",
                  scopePersonId: "person-target",
                  cursor: hPage.historyCursor,
                },
              });
              recoveredPersonHistory.unshift(...hPage.items.map((item) => item.workspaceRevision));
            }

            // 2. Positive: scopePersonId follow steps cleanly across >500-revision sparse gap to headRev
            firstPersonFollow = readObserveEventTail({
              repoId,
              rootDir,
              mode: "local",
              projection: pgQueries,
              payload: {
                kind: "events",
                direction: "follow",
                scopePersonId: "person-target",
                cursor: { kind: "events", revision: 0 },
              },
            });
            assert.equal(firstPersonFollow.done, false);
            recoveredPersonFollow.push(...firstPersonFollow.items.map((item) => item.workspaceRevision));
            let fPage = firstPersonFollow;
            steps = 0;
            while (!fPage.done) {
              steps += 1;
              assert.ok(steps <= 20, "follow cursor must advance and terminate");
              fPage = readObserveEventTail({
                repoId,
                rootDir,
                mode: "local",
                projection: pgQueries,
                payload: {
                  kind: "events",
                  direction: "follow",
                  scopePersonId: "person-target",
                  cursor: fPage.liveCursor,
                },
              });
              recoveredPersonFollow.push(...fPage.items.map((item) => item.workspaceRevision));
            }
            assert.equal(fPage.liveCursor.revision, headRev);

            // 3. Positive: filterNodeId history also steps cleanly and recovers target events
            let nPage = readObserveEventTail({
              repoId,
              rootDir,
              mode: "local",
              projection: pgQueries,
              payload: { kind: "events", direction: "history", filterNodeId: "edge-target" },
            });
            recoveredNodeHistory.push(...nPage.items.map((item) => item.workspaceRevision));
            while (!nPage.done) {
              nPage = readObserveEventTail({
                repoId,
                rootDir,
                mode: "local",
                projection: pgQueries,
                payload: {
                  kind: "events",
                  direction: "history",
                  filterNodeId: "edge-target",
                  cursor: nPage.historyCursor,
                },
              });
              recoveredNodeHistory.unshift(...nPage.items.map((item) => item.workspaceRevision));
            }

            // 4. Negative: nonexistent scopePersonId returns empty items cleanly & invalid cursor rejects
            const emptyPage = readObserveEventTail({
              repoId,
              rootDir,
              mode: "local",
              projection: pgQueries,
              payload: { kind: "events", direction: "history", scopePersonId: "person-unknown" },
            });
            assert.deepEqual(emptyPage.items, []);
            assert.equal(emptyPage.done, false);
            assert.throws(
              () =>
                readObserveEventTail({
                  repoId,
                  rootDir,
                  mode: "local",
                  projection: pgQueries,
                  payload: {
                    kind: "events",
                    direction: "follow",
                    scopePersonId: "person-target",
                    cursor: { kind: "events", revision: headRev + 10 },
                  },
                }),
              (error) => error?.code === "invalid_cursor",
            );
          });

          // Capture real PostgreSQL EXPLAIN (ANALYZE, FORMAT JSON) on bounded person & node queries!
          capturing = true;
          await backend.projection.readEventList({
            actorPersonId: "person-target",
            afterRevision: Math.max(0, headRev - 500),
            revisionBound: headRev + 1,
            order: "desc",
            limit: 64,
          });
          await backend.projection.readEventList({
            nodeId: "edge-target",
            afterRevision: Math.max(0, headRev - 500),
            revisionBound: headRev + 1,
            order: "desc",
            limit: 64,
          });
          capturing = false;

          assert.deepEqual(recoveredPersonHistory, expectedTarget);
          assert.deepEqual(recoveredPersonFollow, expectedTarget);
          assert.deepEqual(recoveredNodeHistory, expectedTarget);
          assert.equal(plans.length, 2);
          return { personPlan: plans[0], nodePlan: plans[1] };
        } finally {
          pg.Client.prototype.query = originalQuery;
          pgReader?.close();
          removeTempRepository(rootDir);
        }
      };

      try {
        const small = await measureScopedWindow(600),
          large = await measureScopedWindow(2_400);
        for (const plan of [small.personPlan, large.personPlan]) {
          assert.ok(
            plan.scanNodes.some(
              (node) =>
                node.indexName === "ha_events_fleet_actor_person" ||
                node.indexName === "ha_events_visible_summary_revision",
            ),
            `expected indexed person scan, got ${JSON.stringify(plan.scanNodes)}`,
          );
          assert.ok(plan.rowsRead <= 500, `scoped person scan must stay <= 500 rows, got ${plan.rowsRead}`);
        }
        for (const plan of [small.nodePlan, large.nodePlan]) {
          assert.ok(
            plan.scanNodes.some(
              (node) =>
                node.indexName === "ha_events_fleet_node" || node.indexName === "ha_events_visible_summary_revision",
            ),
            `expected indexed node scan, got ${JSON.stringify(plan.scanNodes)}`,
          );
          assert.ok(plan.rowsRead <= 500, `scoped node scan must stay <= 500 rows, got ${plan.rowsRead}`);
        }
        assert.ok(
          large.personPlan.rowsRead <= small.personPlan.rowsRead + 10,
          `F16: scoped person scan grew across 4x non-matching history: ${small.personPlan.rowsRead} -> ${large.personPlan.rowsRead}`,
        );
        assert.ok(
          large.nodePlan.rowsRead <= small.nodePlan.rowsRead + 10,
          `F16: scoped node scan grew across 4x non-matching history: ${small.nodePlan.rowsRead} -> ${large.nodePlan.rowsRead}`,
        );
      } finally {
        await pgFixture.pool.end();
        await pgFixture.close();
      }
    },
  );
});
