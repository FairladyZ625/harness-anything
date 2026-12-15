// harness-test-tier: fast
import { createAuthorizationProvider } from "../src/daemon-host/authorization-provider.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { open as openFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { DaemonHost } from "../src/daemon-host/daemon-host.ts";
import { recordDaemonOperationQueueHead, type DaemonOperationPhaseSpan } from "../src/daemon-host/daemon-operation.ts";
import { openDaemonConnLog } from "../src/daemon-host/conn-log.ts";
import { openWriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";
import { fixtureFence, openBootstrappedRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { policyTestCenter, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { actor, git } from "./task-surface.fixtures.ts";
import { watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import {
  daemonLifecycleLogPath,
  daemonStdioLogPath,
  openDaemonLifecycleLog,
  readDaemonLifecycleRecords,
} from "../src/daemon-host/lifecycle-log.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { observeTailKinds } from "../src/daemon-host/protocol/daemon-protocol-results.ts";
import {
  daemonRequestLogPath,
  openDaemonRequestLog,
  type DaemonRequestLogEntry,
  type DaemonRequestLogRecord,
} from "../src/daemon-host/request-log.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "harness-request-log-"));
  t.after(() => removeTempRepository(root));
  return root;
}

function stubHost(rootDir: string): DaemonHost {
  return {
    run: async () => ({ outcome: "applied" as const, opId: "op_test_0001", revision: 7 }),
    status: () => ({
      daemonId: "test-daemon",
      pid: 1,
      repos: [
        {
          repoId: "logged",
          rootDir,
          state: "attached" as const,
          generation: 1,
          queueDepth: 0,
          lastError: null,
          recoveryMs: 0,
        },
      ],
    }),
  } as unknown as DaemonHost;
}

async function handshake(server: ReturnType<typeof createJsonRpcProtocolServer>): Promise<void> {
  await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "protocol.hello",
    params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
  });
}

function readRecords(rootDir: string): readonly DaemonRequestLogRecord[] {
  return readFileSync(daemonRequestLogPath(rootDir), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as DaemonRequestLogRecord);
}

function openServerWithLog(rootDir: string, host: DaemonHost = stubHost(rootDir)) {
  const log = openDaemonRequestLog({
    resolveRootDir: (repoId) => host.status().repos.find((repo) => repo.repoId === repoId)?.rootDir,
  });
  const server = createJsonRpcProtocolServer({
    host,
    build: daemonBuildStamp(),
    authContext: {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: 501, source: "unix-socket-filesystem-owner-boundary" },
    },
    emit: async () => undefined,
    recordRequest: log.record,
  });
  return Object.assign(server, { requestLog: log });
}

test("a repo-scoped read request is recorded in the repository local root", async (t) => {
  const rootDir = tempRoot(t),
    server = openServerWithLog(rootDir);
  await handshake(server);
  await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "repo.task.read",
    params: {
      repo: { repoId: "logged" },
      payload: { action: { kind: "task-show", taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" } },
    },
  });
  server.close();
  await server.requestLog.settle();
  await server.requestLog.settle();
  const records = readRecords(rootDir);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.schema, "daemon-request-log/v1");
  assert.equal(record.method, "repo.task.read");
  // The user-facing command, not just the transport method: this is what "which commands did I run" asks for.
  assert.equal(record.command, "task-show");
  assert.equal(record.commandClass, "repo-read");
  assert.equal(record.repoId, "logged");
  assert.equal(record.transport, "unix-socket");
  assert.equal(record.ownerUid, 501);
  assert.equal(record.opId, "op_test_0001");
  assert.equal(record.outcome, "applied");
  assert.equal(typeof record.dispatchDelayMs, "number");
  assert.equal(typeof record.serviceMs, "number");
  assert.equal(typeof record.durationMs, "number");
  assert.ok(Date.parse(record.at) > 0);
  // The log is local-only state, never the authored ledger.
  assert.ok(daemonRequestLogPath(rootDir).startsWith(path.join(rootDir, ".harness")));
});

test("only repo-log history diagnostics skip request recording, including failed reads", async (t) => {
  const rootDir = tempRoot(t);
  let rejectRead = false;
  const host = {
    ...stubHost(rootDir),
    read: async () => {
      if (rejectRead) throw Object.assign(new Error("Diagnostic unavailable"), { code: "service_rejected" });
      return { ok: true };
    },
  } as unknown as DaemonHost;
  const log = openDaemonRequestLog({ resolveRootDir: () => rootDir });
  const traffic: string[] = [];
  const recorded: DaemonRequestLogEntry[] = [];
  const server = createJsonRpcProtocolServer({
    host,
    build: daemonBuildStamp(),
    authContext: { transportKind: "unix-socket" },
    emit: async () => undefined,
    recordRequest: (entry) => {
      recorded.push(entry);
      log.record(entry);
    },
    recordTraffic: (entry) => {
      if (entry.method === "observe.tail") traffic.push(entry.method);
    },
  });
  await handshake(server);
  for (const rejected of [false, true]) {
    rejectRead = rejected;
    for (const kind of observeTailKinds) {
      for (const direction of ["history", "follow"]) {
        const before = recorded.length;
        const response = await server.handle({
          jsonrpc: "2.0",
          id: 2,
          method: "observe.tail",
          params: {
            repo: { repoId: "logged" },
            payload: {
              kind,
              direction,
              ...(direction === "follow"
                ? { cursor: kind === "events" ? { kind, revision: 0 } : { kind, fileId: "fixture", offset: 0 } }
                : {}),
              ...(kind === "dispatch" ? { dispatchId: "dispatch_000000000000000000000000" } : {}),
            },
          },
        });
        assert.equal(
          recorded.length - before,
          kind === "repo-log" && direction === "history" ? 0 : 1,
          `${kind}/${direction}, rejected=${rejected}: ${JSON.stringify(response)}`,
        );
      }
    }
  }
  // Business requests remain recorded alongside the retained observation kinds.
  await server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "repo.task.read",
    params: {
      repo: { repoId: "logged" },
      payload: { action: { kind: "task-show", taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" } },
    },
  });
  server.close();
  await log.settle();
  assert.equal(recorded.length, 19);
  assert.equal(recorded.at(-1)?.method, "repo.task.read");
  assert.equal(readRecords(rootDir).length, 19);
  assert.equal(traffic.length, 20);
});

test("a parked sessions.await records wait while ordinary reads do not", async (t) => {
  const rootDir = tempRoot(t),
    host = {
      ...stubHost(rootDir),
      awaitRuntimeSessions: async () => ({ ok: true, status: "ready", outcome: "succeeded", exitCode: 0 }),
    } as unknown as DaemonHost,
    server = openServerWithLog(rootDir, host);
  await handshake(server);
  // The direct method is how `ha runtime status --wait` parks on the daemon: without the wait bit
  // the GUI ranks its minutes-long duration among executing requests.
  await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "repo.agentRuntime.sessions.await",
    params: { repo: { repoId: "logged" }, payload: { runtimeSessionIds: ["sess-1"] } },
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "repo.task.read",
    params: {
      repo: { repoId: "logged" },
      payload: { action: { kind: "task-show", taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" } },
    },
  });
  server.close();
  await server.requestLog.settle();

  const records = readRecords(rootDir);
  assert.equal(records.length, 2);
  assert.equal(records[0].method, "repo.agentRuntime.sessions.await");
  assert.equal(records[0].wait, true);
  assert.equal(records[1].command, "task-show");
  assert.equal(records[1].wait, false);
});

test("a write records its write-queue wait separately from execution; a read records none", async (t) => {
  const rootDir = tempRoot(t),
    host = {
      ...stubHost(rootDir),
      // The writer worker reports the head it waited behind with the receipt; the request log
      // must carry that attribution next to the wait, not just the duration.
      run: async (_repo: string, action: { readonly kind?: string }) => {
        if (action.kind === "fact-record")
          recordDaemonOperationQueueHead({
            requestId: "writer-request-head",
            command: "builtin:ledger-backup",
            executingMs: 592_000,
          });
        return { outcome: "applied" as const, opId: "op_test_0001", revision: 7 };
      },
    } as unknown as DaemonHost,
    log = openDaemonRequestLog({ resolveRootDir: () => rootDir }),
    // The daemon always observes requests; that operation trace carries the write-queue phase.
    server = Object.assign(
      createJsonRpcProtocolServer({
        host,
        build: daemonBuildStamp(),
        authContext: {
          transportKind: "unix-socket",
          unixSocketOwnerBoundary: { ownerUid: 501, source: "unix-socket-filesystem-owner-boundary" },
        },
        emit: async () => undefined,
        recordRequest: log.record,
        operationObserver: { begin: () => ({ update: () => undefined, end: () => undefined }) },
      }),
      { requestLog: log },
    );
  await handshake(server);
  for (const [id, method, action] of [
    [2, "repo.task.run", { kind: "fact-record", statement: "queued write", source: "fixture" }],
    [3, "repo.task.read", { kind: "task-show", taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" }],
  ] as const)
    await server.handle({ jsonrpc: "2.0", id, method, params: { repo: { repoId: "logged" }, payload: { action } } });
  server.close();
  await server.requestLog.settle();
  const [write, read] = readRecords(rootDir);
  assert.equal(write.command, "fact-record");
  assert.equal(typeof write.queueMs, "number", JSON.stringify(write));
  assert.ok(write.queueMs! <= write.serviceMs, "the queue wait is part of the service time");
  assert.deepEqual(write.queueHead, {
    requestId: "writer-request-head",
    command: "builtin:ledger-backup",
    executingMs: 592_000,
  });
  assert.equal(read.command, "task-show");
  assert.equal("queueMs" in read, false);
  assert.equal("queueHead" in read, false);
});

test(
  "runtime spawn logs time in the write queue separately from first worktree checkout",
  { timeout: 45_000 },
  async (t) => {
    const rootDir = tempRoot(t),
      repoId = "logged",
      taskId = "task_spawn_write_timing",
      fence = fixtureFence(repoId, rootDir, path.join(rootDir, "epochs"), undefined),
      config = { repoId, rootDir, ownerId: "request-log-test", defaultWriterEpochFence: fence },
      binding = withPolicyGroup({ actor, source: "local" as const, writerEpochFence: fence }, "admin");
    git(rootDir, "init", "-q", "-b", "main");
    git(rootDir, "config", "user.name", "Request Log Test");
    git(rootDir, "config", "user.email", "request-log@example.invalid");
    git(rootDir, "commit", "--allow-empty", "-qm", "base");
    const seed = await openBootstrappedRepoCell(config);
    try {
      const created = await seed.run({ kind: "task-create", taskId, title: "Runtime queue timing" }, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(seed, created.opId, binding);
    } finally {
      await seed.close();
    }

    // Stop the real git worktree add while an unrelated write proves the queue is available.
    const arrived = path.join(rootDir, "checkout-arrived"),
      released = path.join(rootDir, "checkout-released"),
      hooks = path.join(rootDir, ".git", "hooks");
    writeFileSync(
      path.join(hooks, "post-checkout"),
      `#!/bin/sh
exec "${process.execPath}" --input-type=module -e '
  import fs from "node:fs";
  const [arrived, released, directory] = process.argv.slice(1);
  const watcher = fs.watch(directory, () => { if (fs.existsSync(released)) watcher.close(); });
  fs.writeFileSync(arrived, "ready");
  if (fs.existsSync(released)) watcher.close();
' "${arrived}" "${released}" "${rootDir}"
`,
      { mode: 0o755 },
    );
    const supervisor = await openWriterSupervisor({ ...config, authorizationCenter: policyTestCenter }),
      host = {
        ...stubHost(rootDir),
        spawnRuntime: (_repo: string, payload: Record<string, unknown>) =>
          supervisor.request("spawnRuntime", payload, binding),
      } as DaemonHost,
      requestLog = openDaemonRequestLog({ resolveRootDir: () => rootDir }),
      connLog = openDaemonConnLog({ userRoot: rootDir, daemonId: "request-log-test" }),
      server = createJsonRpcProtocolServer({
        host,
        build: daemonBuildStamp(),
        authContext: {
          transportKind: "unix-socket",
          unixSocketOwnerBoundary: { ownerUid: 501, source: "unix-socket-filesystem-owner-boundary" },
        },
        emit: async () => undefined,
        operationObserver: { begin: () => ({ update: () => undefined, end: () => undefined }) },
        recordTraffic: connLog.request,
        recordRequest: requestLog.record,
      });
    let pending: ReturnType<typeof server.handle> | undefined;
    try {
      await handshake(server);
      // Skip provider selection before checkout by asking to resume a missing dispatch.
      // The worker will reject it at publication, where the execution phase must still be recorded.
      pending = server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "repo.agentRuntime.spawn",
        params: {
          repo: { repoId },
          payload: { taskId, dispatchId: "dispatch_0123456789abcdef01234567", dispatchKey: "trace-fixture" },
        },
      });
      const checkout = Promise.withResolvers<void>(),
        stopWatching = watchFileArrival(arrived)(() => {
          if (existsSync(arrived)) checkout.resolve();
        });
      try {
        if (existsSync(arrived)) checkout.resolve();
        await Promise.race([
          checkout.promise,
          Promise.resolve(pending).then((reply) => assert.fail(`checkout did not begin: ${JSON.stringify(reply)}`)),
        ]);
      } finally {
        stopWatching();
      }
      const checkoutAtMs = Number(process.hrtime.bigint() / 1_000_000n);
      const receipt = await supervisor.request<{ outcome: string }>(
        "run",
        {
          action: {
            kind: "task-create",
            taskId: "task_parallel_write_witness",
            title: "Writer available during checkout",
          },
        },
        binding,
      );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      const releaseAtMs = Number(process.hrtime.bigint() / 1_000_000n);
      writeFileSync(released, "release");
      await pending;
      await Promise.all([requestLog.settle(), connLog.settle()]);

      const repoRecord = readRecords(rootDir)[0]!,
        logs = path.join(rootDir, "logs"),
        connRecord = readFileSync(path.join(logs, readdirSync(logs)[0]!), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .find((record) => record.method === "repo.agentRuntime.spawn");
      assert.ok(connRecord);
      assert.equal(repoRecord.method, "repo.agentRuntime.spawn");
      const phases: readonly DaemonOperationPhaseSpan[] = connRecord.phases,
        prepare = phases.findLast(({ name }) => name === "write-prepare"),
        queue = phases.find(({ name }) => name === "write-queue"),
        execution = phases.find(({ name }) => name === "write-execution");
      assert.ok(prepare && queue && execution, JSON.stringify(phases));
      assert.ok(prepare.startedAtMs <= checkoutAtMs, JSON.stringify(connRecord.phases));
      assert.ok(queue.startedAtMs >= releaseAtMs, JSON.stringify(connRecord.phases));
      assert.equal(queue.endedAtMs, execution.startedAtMs);
      assert.equal(repoRecord.queueMs, queue.endedAtMs - queue.startedAtMs);
      assert.equal(repoRecord.writeExecutionMs, execution.endedAtMs - execution.startedAtMs);
      assert.equal(connRecord.queueMs, repoRecord.queueMs);
      assert.equal(connRecord.writeExecutionMs, repoRecord.writeExecutionMs);
      assert.ok(repoRecord.writeExecutionMs! <= repoRecord.durationMs - (releaseAtMs - checkoutAtMs));
    } finally {
      writeFileSync(released, "release");
      await pending;
      server.close();
      await Promise.all([supervisor.close(), requestLog.settle(), connLog.settle()]);
    }
  },
);

test("the declared agent executor is recorded so a request can be attributed to the agent that made it", async (t) => {
  const rootDir = tempRoot(t),
    server = openServerWithLog(rootDir);
  await handshake(server);
  // The CLI puts the declared executor inside payload.action for repo.task.read; that is the shape
  // the daemon attributes from, so it is the shape the log has to read.
  await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "repo.task.read",
    params: {
      repo: { repoId: "logged" },
      payload: {
        action: {
          kind: "task-show",
          taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          executor: { kind: "agent", id: "codex-worker" },
        },
      },
    },
  });
  server.close();
  await server.requestLog.settle();

  assert.deepEqual(readRecords(rootDir)[0].executor, { kind: "agent", id: "codex-worker" });
  assert.equal(readRecords(rootDir)[0].actor, "codex-worker");
});

test("actor falls back to the connection's session actor, the identity read-family requests carry", async (t) => {
  const rootDir = tempRoot(t);
  const log = openDaemonRequestLog({ resolveRootDir: () => rootDir });
  // Read-family payloads declare no executor; the CLI names the same session actor in hello.
  log.record(
    entry({
      method: "repo.agenda.read",
      command: "repo.agenda.read",
      auth: { transportKind: "unix-socket", sessionEnvironment: { HARNESS_ACTOR: "agent:runtime-session:runtime_1" } },
    }),
  );
  log.record(
    entry({
      opId: "op_declared",
      executor: { kind: "agent", id: "declared-worker" },
      auth: { transportKind: "unix-socket", sessionEnvironment: { HARNESS_ACTOR: "agent:runtime-session:runtime_1" } },
    }),
  );
  log.record(entry({ opId: "op_person" }));
  await log.settle();

  const records = readRecords(rootDir);
  assert.equal(records[0].actor, "runtime-session:runtime_1");
  assert.equal(records[1].actor, "declared-worker", "an action-declared executor wins over the session actor");
  assert.equal(records[2].actor, null, "a person's terminal session declares neither identity");
});

test("requests from one connection share a connection id", async (t) => {
  const rootDir = tempRoot(t),
    server = openServerWithLog(rootDir);
  await handshake(server);
  const payload = {
    repo: { repoId: "logged" },
    payload: { action: { kind: "task-show", taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" } },
  };
  await server.handle({ jsonrpc: "2.0", id: 2, method: "repo.task.read", params: payload });
  await server.handle({ jsonrpc: "2.0", id: 3, method: "repo.task.read", params: payload });
  server.close();
  await server.requestLog.settle();

  const records = readRecords(rootDir);
  assert.equal(records.length, 2);
  assert.equal(records[0].connectionId, records[1].connectionId);
  assert.ok(records[0].connectionId.length > 0);
});

test("a rejected request is recorded with its error code", async (t) => {
  const rootDir = tempRoot(t),
    host = stubHost(rootDir);
  const rejecting = {
    ...host,
    run: async () => ({
      outcome: "op_rejected" as const,
      opId: "rejected:task-show",
      code: "repo_unavailable",
      nextAction: "Attach the repository.",
    }),
  } as unknown as DaemonHost;
  const server = openServerWithLog(rootDir, rejecting);
  await handshake(server);
  await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "repo.task.read",
    params: {
      repo: { repoId: "logged" },
      payload: { action: { kind: "task-show", taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" } },
    },
  });
  server.close();
  await server.requestLog.settle();

  const records = readRecords(rootDir);
  assert.equal(records.length, 1);
  assert.equal(records[0].ok, false);
  assert.equal(records[0].code, "repo_unavailable");
  assert.equal(records[0].outcome, "op_rejected");
});

test("a rejected request records the daemon's failure message as its detail", async (t) => {
  const rootDir = tempRoot(t),
    host = stubHost(rootDir),
    message = "CI receipt cannot support completion: evidence executionId is not the current execution.";
  const rejecting = {
    ...host,
    run: async () => ({
      outcome: "op_rejected" as const,
      opId: "rejected:task-complete",
      code: "invalid_proof",
      origin: "daemon",
      evidence: "rejection:invalid_proof",
      diagnostic: { kind: "failure", code: "invalid_proof" },
      rejectionExplanation: message,
    }),
  } as unknown as DaemonHost;
  const server = openServerWithLog(rootDir, rejecting);
  await handshake(server);
  await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "repo.task.run",
    params: {
      repo: { repoId: "logged" },
      payload: { action: { kind: "task-complete", taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" } },
    },
  });
  server.close();
  await server.requestLog.settle();

  const records = readRecords(rootDir);
  assert.equal(records.length, 1);
  assert.equal(records[0].ok, false);
  assert.equal(records[0].detail, message);
});

test("a request that binds no repository is not recorded", async (t) => {
  const rootDir = tempRoot(t),
    server = openServerWithLog(rootDir);
  await handshake(server);
  await server.handle({ jsonrpc: "2.0", id: 2, method: "daemon.status", params: {} });
  server.close();
  await new Promise((resolve) => setImmediate(resolve));

  // protocol.hello and daemon.status have no repository whose local root could hold the record.
  assert.equal(readdirSync(rootDir).length, 0);
});

test("rotation never drops records: every request stays readable across generations", async (t) => {
  const rootDir = tempRoot(t);
  const log = openDaemonRequestLog({ resolveRootDir: () => rootDir, maxBytes: 512 });
  for (let index = 0; index < 120; index += 1) log.record(entry({ opId: `op_${index}` }));
  await log.settle();

  const logDir = path.dirname(daemonRequestLogPath(rootDir)),
    // Chain rotation keeps the live file newest; older content shifts to higher generations.
    generation = (name: string) => Number(/\.jsonl\.(\d+)$/u.exec(name)?.[1] ?? -1),
    files = readdirSync(logDir).sort((left, right) => generation(right) - generation(left)),
    opIds = files.flatMap((file) =>
      readFileSync(path.join(logDir, file), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => (JSON.parse(line) as DaemonRequestLogRecord).opId),
    );
  // The count-based ceiling this test replaces dropped the oldest files on every rotation; retention
  // is now age-based (next test), so a busy repository loses nothing within the retention window.
  assert.equal(files.length, 120);
  assert.deepEqual(
    opIds,
    Array.from({ length: 120 }, (_, index) => `op_${index}`),
  );
});

test("retention is age-based: files older than kept days are pruned on the next rotation", async (t) => {
  const rootDir = tempRoot(t),
    logDir = path.dirname(daemonRequestLogPath(rootDir));
  mkdirSync(logDir, { recursive: true });
  // Generations shift names on every rotation, so identity is asserted by content, not filename.
  const stale = path.join(logDir, "requests.jsonl.1"),
    fresh = path.join(logDir, "requests.jsonl.2");
  writeFileSync(stale, "stale-generation-marker\n", "utf8");
  writeFileSync(fresh, "fresh-generation-marker\n", "utf8");
  const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
  utimesSync(stale, eightDaysAgo, eightDaysAgo);
  const log = openDaemonRequestLog({ resolveRootDir: () => rootDir, maxBytes: 512 });
  for (let index = 0; index < 3; index += 1) log.record(entry({ opId: `op_${index}` }));
  await log.settle();

  const survivors = readdirSync(logDir)
    .map((name) => readFileSync(path.join(logDir, name), "utf8"))
    .join("");
  assert.ok(!survivors.includes("stale-generation-marker"), "the aged generation was pruned");
  assert.ok(survivors.includes("fresh-generation-marker"), "the fresh generation survived");
});

test("the first request preserves linked directories and refuses a linked live log", async (t) => {
  for (const entryName of [".harness", "requests", "requests.jsonl"]) {
    const skip =
      entryName === "requests.jsonl" && process.platform === "win32"
        ? "requires POSIX file-symbolic-link semantics"
        : false;
    await t.test(entryName, { skip }, async (t) => {
      const rootDir = tempRoot(t);
      const external = tempRoot(t);
      const externalLog = daemonRequestLogPath(external);
      const localLog = daemonRequestLogPath(rootDir);
      mkdirSync(path.dirname(externalLog), { recursive: true });
      const staleLog = `${externalLog}.1`;
      writeFileSync(staleLog, "other node's expired generation\n");
      writeFileSync(externalLog, "other node's current generation\n");
      const old = new Date(Date.now() - 8 * 86_400_000);
      utimesSync(staleLog, old, old);
      const link =
        entryName === ".harness"
          ? path.dirname(path.dirname(localLog))
          : entryName === "requests"
            ? path.dirname(localLog)
            : localLog;
      const target =
        entryName === ".harness"
          ? path.dirname(path.dirname(externalLog))
          : entryName === "requests"
            ? path.dirname(externalLog)
            : externalLog;
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(
        target,
        link,
        entryName === "requests.jsonl" ? "file" : process.platform === "win32" ? "junction" : "dir",
      );
      const failures: unknown[] = [];
      const log = openDaemonRequestLog({ resolveRootDir: () => rootDir, onFailure: (error) => failures.push(error) });
      log.record(entry({}));
      await log.settle();
      assert.equal(failures.length, 1, "first open must reject the link");
      assert.equal(readFileSync(staleLog, "utf8"), "other node's expired generation\n");
      assert.equal(readFileSync(externalLog, "utf8"), "other node's current generation\n");
    });
  }
});

test("a repository sink keeps one descriptor for many records and closes it on settle", async (t) => {
  const rootDir = tempRoot(t);
  const counts = { open: 0, write: 0, close: 0 };
  const log = openDaemonRequestLog({
    resolveRootDir: () => rootDir,
    openFile: async (...args) => {
      counts.open += 1;
      const handle = await openFile(...args);
      const write = handle.write.bind(handle),
        close = handle.close.bind(handle);
      handle.write = async (...writeArgs) => {
        counts.write += 1;
        return write(...writeArgs);
      };
      handle.close = async (...closeArgs) => {
        counts.close += 1;
        return close(...closeArgs);
      };
      return handle;
    },
  });
  for (let index = 0; index < 100; index += 1) log.record(entry({ opId: `op_${index}` }));
  await log.settle();

  assert.equal(counts.open, 1);
  assert.equal(counts.write, 100);
  assert.equal(counts.close, 1);
});

test("each repository's requests land in that repository's own log, and records after settle are dropped", async (t) => {
  const first = tempRoot(t),
    second = tempRoot(t),
    roots: Record<string, string> = { first, second };
  const log = openDaemonRequestLog({ resolveRootDir: (repoId) => roots[repoId] });
  log.record(entry({ repoId: "first", opId: "op_first" }));
  log.record(entry({ repoId: "second", opId: "op_second" }));
  await log.settle();
  log.record(entry({ repoId: "second", opId: "op_late" }));
  await log.settle();

  assert.deepEqual(
    readRecords(first).map(({ opId }) => opId),
    ["op_first"],
  );
  assert.deepEqual(
    readRecords(second).map(({ opId }) => opId),
    ["op_second"],
  );
});

test("a sink that cannot write neither throws nor keeps reporting", async (t) => {
  const rootDir = tempRoot(t);
  // A file where the log directory must be: mkdir fails for every record.
  mkdirSync(path.join(rootDir, ".harness"), { recursive: true });
  writeFileSync(path.join(rootDir, ".harness", "requests"), "not a directory", "utf8");
  const failures: unknown[] = [];
  const log = openDaemonRequestLog({ resolveRootDir: () => rootDir, onFailure: (error) => failures.push(error) });

  assert.doesNotThrow(() => {
    log.record(entry({}));
    log.record(entry({}));
    log.record(entry({}));
  });
  await log.settle();
  // Reported once, then silent: an observability sink must not become a log spammer either.
  assert.equal(failures.length, 1);
});

test("daemon lifecycle records are structured and roll before an unbounded next generation", (t) => {
  const userRoot = tempRoot(t),
    logPath = daemonLifecycleLogPath(userRoot, "availability");
  mkdirSync(path.dirname(logPath), { recursive: true });
  for (let generation = 0; generation < 3; generation += 1) {
    writeFileSync(logPath, `${"x".repeat(600)}\n`, "utf8");
    openDaemonLifecycleLog({
      userRoot,
      daemonId: "availability",
      maxBytes: 512,
      keptFiles: 2,
      now: () => new Date("2026-08-19T00:00:00.000Z"),
    }).record({
      event: "repo_attach_completed",
      repoId: `repo-${generation}`,
      durationMs: generation,
      attachIndex: generation + 1,
      attachTotal: 3,
    });
  }
  const records = readDaemonLifecycleRecords(userRoot, "availability"),
    latest = records.at(-1)!;
  assert.equal(latest.schema, "daemon-lifecycle/v1");
  assert.equal(latest.daemonId, "availability");
  assert.equal(latest.event, "repo_attach_completed");
  assert.equal(latest.repoId, "repo-2");
  assert.equal(latest.durationMs, 2);
  assert.equal(latest.at, "2026-08-19T00:00:00.000Z");
  assert.deepEqual(readdirSync(path.dirname(daemonLifecycleLogPath(userRoot, "availability"))).sort(), [
    "daemon-availability-lifecycle.jsonl",
    "daemon-availability-lifecycle.jsonl.1",
    "daemon-availability-lifecycle.jsonl.2",
  ]);
});

// The mixed-write defect: structured records and the child's raw stdio shared one inode, so the
// JSONL sink held lines no JSONL reader can parse. The sinks must never resolve to one path.
test("the structured lifecycle sink and the daemon stdio sink are separate files", (t) => {
  const userRoot = tempRoot(t);
  assert.notEqual(daemonLifecycleLogPath(userRoot, "split"), daemonStdioLogPath(userRoot, "split"));
  assert.equal(path.basename(daemonLifecycleLogPath(userRoot, "split")), "daemon-split-lifecycle.jsonl");
  assert.equal(path.basename(daemonStdioLogPath(userRoot, "split")), "daemon-split.log");
});

function entry(overrides: Partial<DaemonRequestLogEntry>): DaemonRequestLogEntry {
  return {
    method: "repo.task.read",
    repoId: "logged",
    command: "task-show",
    connectionId: "connection-1",
    auth: { transportKind: "unix-socket" },
    executor: null,
    ok: true,
    outcome: "applied",
    code: null,
    opId: "op_test",
    durationMs: 1,
    ...overrides,
  };
}

test("request logs attribute the verified token person rather than the registered BFF owner", async (t) => {
  const rootDir = tempRoot(t),
    log = openDaemonRequestLog({ resolveRootDir: () => rootDir });
  log.record(
    entry({
      auth: {
        transportKind: "fleet-tls",
        nodePrincipal: { nodeId: "shared-bff", personId: "person-owner" },
        oidcPrincipal: {
          personId: "person-request",
          subject: "subject-request",
          expiresAt: Date.now() + 60_000,
          accessToken: "never-logged",
          azp: "bff-client",
          scopes: [],
          authority: { url: "https://keycloak.test", realm: "tenant", clientId: "harness-center" },
          provider: createAuthorizationProvider({
            url: "https://keycloak.test",
            realm: "tenant",
            resourceServerClientId: "harness-center",
          }),
        },
      },
    }),
  );
  await log.settle();
  const record = readRecords(rootDir)[0];
  assert.equal(record.principalId, "person-request");
  assert.equal(JSON.stringify(record).includes("never-logged"), false);
});

test("retention prunes expired log files on sink open even without hitting rotation maxBytes", async (t) => {
  const rootDir = tempRoot(t),
    logDir = path.dirname(daemonRequestLogPath(rootDir)),
    stale = path.join(logDir, "requests.jsonl.1");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(stale, "stale-without-rotation\n", "utf8");
  const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
  utimesSync(stale, eightDaysAgo, eightDaysAgo);
  const log = openDaemonRequestLog({ resolveRootDir: () => rootDir });
  log.record(entry({ opId: "op_open_prune" }));
  await log.settle();
  assert.equal(existsSync(stale), false, "aged log file must be pruned on sink open");
});

test("repo.events.read sets wait:true only when waitMs > 0 over unix-socket", async (t) => {
  const rootDir = tempRoot(t),
    host = {
      ...stubHost(rootDir),
      read: async () => ({
        events: [],
        headRevision: 0,
        cursor: { repoId: "logged", workspaceRevision: 0, eventSequence: 0, generation: 1 },
      }),
      awaitRuntimeSessions: async () => ({ ok: true, status: "ready", outcome: "succeeded", exitCode: 0 }),
    } as unknown as DaemonHost,
    requestLog = openDaemonRequestLog({ resolveRootDir: () => rootDir }),
    connLog = openDaemonConnLog({ userRoot: rootDir, daemonId: "wait-probe", slowRequestMs: -1 }),
    traffic: Array<{ readonly method: string | null; readonly wait?: boolean }> = [],
    server = createJsonRpcProtocolServer({
      host,
      build: daemonBuildStamp(),
      authContext: {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: { ownerUid: 501, source: "unix-socket-filesystem-owner-boundary" },
      },
      emit: async () => undefined,
      recordRequest: requestLog.record,
      recordTraffic: (entry) => {
        traffic.push(entry);
        connLog.request(entry);
      },
    });
  await handshake(server);
  await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "repo.events.read",
    params: { repo: { repoId: "logged" }, payload: { afterRevision: 0, limit: 10, waitMs: 25_000 } },
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "repo.events.read",
    params: { repo: { repoId: "logged" }, payload: { afterRevision: 0, limit: 10, waitMs: 0 } },
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 4,
    method: "repo.events.read",
    params: { repo: { repoId: "logged" }, payload: { afterRevision: 0, limit: 10 } },
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 5,
    method: "repo.agentRuntime.sessions.await",
    params: { repo: { repoId: "logged" }, payload: { runtimeSessionIds: ["sess-1"] } },
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 6,
    method: "repo.task.read",
    params: {
      repo: { repoId: "logged" },
      payload: { action: { kind: "task-show", taskId: "task_01ARZ3NDEKTSV4RRFFQ69G5FAV" } },
    },
  });
  server.close();
  await Promise.all([requestLog.settle(), connLog.settle()]);

  const records = readRecords(rootDir);
  assert.deepEqual(
    records.map((r) => ({ method: r.method, wait: r.wait })),
    [
      { method: "repo.events.read", wait: true },
      { method: "repo.events.read", wait: false },
      { method: "repo.events.read", wait: false },
      { method: "repo.agentRuntime.sessions.await", wait: true },
      { method: "repo.task.read", wait: false },
    ],
  );
  const rpcTraffic = traffic.filter((entry) => entry.method !== "protocol.hello");
  assert.deepEqual(
    rpcTraffic.map((entry) => ({ method: entry.method, wait: entry.wait })),
    [
      { method: "repo.events.read", wait: true },
      { method: "repo.events.read", wait: false },
      { method: "repo.events.read", wait: false },
      { method: "repo.agentRuntime.sessions.await", wait: true },
      { method: "repo.task.read", wait: false },
    ],
  );
  const logsDir = path.join(rootDir, "logs"),
    connLines = readFileSync(path.join(logsDir, readdirSync(logsDir)[0]!), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event?: string; method?: string; wait?: boolean })
      .filter((line) => line.event === "request" && line.method !== "protocol.hello");
  assert.deepEqual(
    connLines.map((line) => ({ method: line.method, wait: line.wait === true })),
    [
      { method: "repo.events.read", wait: true },
      { method: "repo.events.read", wait: false },
      { method: "repo.events.read", wait: false },
      { method: "repo.agentRuntime.sessions.await", wait: true },
      { method: "repo.task.read", wait: false },
    ],
  );
});
