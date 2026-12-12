// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { assertDaemonHello, daemonHelloParams } from "../src/daemon-host/client/daemon-hello.ts";
import { shape, validateShape } from "../src/daemon-host/protocol/daemon-protocol-results.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { createJsonRpcProtocolServer, addStructuredReceiptData } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { JsonRpcLineClient } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { PassThrough, Writable } from "node:stream";
import { daemonProtocolError as createProtocolError } from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";
import { validateDaemonProtocolError } from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";

// The hello schema of the previous release (98b51e9), frozen verbatim. The previous daemon is
// already running when a new CLI starts, so this is the object its closed validator sees: any new
// field is rejected with `unknown_field` before version negotiation can happen. Keep this copy
// until the 1.0 unary compatibility window closes (by 2026-12-04).
const previousHelloParams = shape({
  protocolVersion: shape({ major: "number", minor: "number" }),
  sessionEnvironment: "json?",
  executionCredential: "string?",
  reportStaleBuild: "boolean?",
  invokingCommand: "string?",
});

/** The previous release's hello handler: closed-schema validation, then its bare success reply. */
function previousDaemonHello(params: unknown): JsonObject {
  const errors = validateShape(params, previousHelloParams, "params");
  assert.deepEqual(errors, [], "the previous daemon must accept the current client's hello params");
  return { ok: true };
}

test("a current client completes hello against the frozen previous-release contract", () => {
  const params = daemonHelloParams({
      sessionEnvironment: { cwd: "/tmp/worktree" },
      invokingCommand: "task.list",
      reportStaleBuild: true,
    }),
    reply = previousDaemonHello(params);

  assert.equal(params.buildCommit, undefined, "a hello field with no daemon consumer must not be sent");
  assert.deepEqual(params.protocolVersion, { major: 1, minor: 0 });
  // The bare reply is exactly what the previous diagnostics worker returned; the main daemon shape
  // also reports the version. Both must be admitted without widening the window itself.
  assertDaemonHello(reply);
  assertDaemonHello({ ok: true, protocolVersion: currentDaemonProtocolVersion });
});

test("receipt data capability is opt-in and unavailable to the previous-version handshake", async () => {
  const server = createJsonRpcProtocolServer({
    host: {} as never,
    authContext: { transportKind: "unix-socket" },
    build: { loadedBuildId: null, commit: null, builtAt: null },
    emit: async () => undefined,
  });
  const call = async (id: number, params: JsonObject) => {
    const response = await server.handle({ jsonrpc: "2.0", id, method: "protocol.hello", params });
    assert.ok(response && "result" in response);
    return response.result as JsonObject;
  };
  try {
    const current = await call(1, {
        protocolVersion: currentDaemonProtocolVersion,
        capabilities: ["receipt.data/v1", "unsupported/v1"],
      }),
      previous = await call(2, { protocolVersion: { major: 1, minor: 0 }, capabilities: ["receipt.data/v1"] });
    assert.deepEqual(current.capabilities, ["receipt.data/v1"]);
    assert.deepEqual(previous.capabilities, []);
  } finally {
    server.close();
  }
  assert.deepEqual(
    addStructuredReceiptData({ evidence: '{"schema":"task-receipt/v1","count":2}' }),
    {
      evidence: '{"schema":"task-receipt/v1","count":2}',
      data: { schema: "receipt-data/v1", format: "json", value: { schema: "task-receipt/v1", count: 2 } },
    },
  );
  assert.deepEqual(addStructuredReceiptData({ evidence: "opaque:receipt" }), {
    evidence: "opaque:receipt",
    data: { schema: "receipt-data/v1", format: "text", value: "opaque:receipt" },
  });
  assert.deepEqual(
    validateDaemonProtocolError(addStructuredReceiptData(createProtocolError("task-run", "rejected", "No run."))),
    [],
  );
});

test("a capability hello retries with the legacy schema when an N-1 peer rejects the new field", async () => {
  const input = new PassThrough();
  const sent: JsonObject[] = [];
  const output = new Writable({
    write(chunk, _encoding, callback) {
      const request = JSON.parse(String(chunk)) as { id: number; params: JsonObject };
      sent.push(request.params);
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: Object.hasOwn(request.params, "capabilities")
            ? { ok: false, code: "unknown_field" }
            : { ok: true, protocolVersion: { major: 1, minor: 0 } },
        })}\n`,
      );
      callback();
    },
  });
  const client = new JsonRpcLineClient(input, output);
  try {
    const hello = await client.request("protocol.hello", { capabilities: ["receipt.data/v1"] });
    assert.equal(hello.ok, true);
    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.protocolVersion && (sent[0].protocolVersion as JsonObject).minor, 1);
    assert.equal(Object.hasOwn(sent[1]!, "capabilities"), false);
    assert.deepEqual(sent[1]?.protocolVersion, { major: 1, minor: 0 });
  } finally {
    client.close();
    input.destroy();
    output.destroy();
  }
});

test("a 1.0 hello admits unary calls and refuses stream attach before decoding old cursors", async () => {
  const { createJsonRpcProtocolServer } = await import("../src/daemon-host/protocol/json-rpc-server.ts");
  let attaches = 0;
  const server = createJsonRpcProtocolServer({
    host: {
      read: async () => ({ ok: true }),
      attach: async () => {
        attaches++;
        return {
          initial: { ok: false, code: "unsupported", runtimeSessionId: "runtime-a", hint: "unsupported" },
          detach: () => undefined,
          next: async () => null,
        };
      },
    } as never,
    authContext: { transportKind: "unix-socket" },
    build: { loadedBuildId: null, commit: null, builtAt: null },
    emit: async () => undefined,
  });
  const call = async (method: string, params: JsonObject = {}) => {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method, params });
    assert.ok(response && "result" in response);
    return response.result as JsonObject;
  };
  const repo = { repoId: "repo-a" },
    runtimeSessionId = "runtime-a";
  try {
    assert.equal((await call("protocol.hello", { protocolVersion: { major: 1, minor: 0 } })).ok, true);
    assert.equal((await call("repo.agentRuntime.sessions.read", { repo, payload: { runtimeSessionId } })).ok, true);
    const blocked = await call("repo.agentRuntime.attach", {
      repo,
      payload: { runtimeSessionId, afterCursor: "old:1" },
    });
    assert.equal(blocked.code, "protocol_upgrade_required");
    assert.match(String(blocked.rejectionExplanation), /matching CLI, GUI, and daemon releases/u);
    assert.equal(attaches, 0);
    assert.equal((await call("protocol.hello", { protocolVersion: currentDaemonProtocolVersion })).ok, true);
    assert.equal((await call("repo.agentRuntime.attach", { repo, payload: { runtimeSessionId } })).code, "unsupported");
    assert.equal(attaches, 1);
  } finally {
    server.close();
  }
});

test("the round trip still refuses a peer outside the current/previous window", () => {
  assert.throws(
    () =>
      assertDaemonHello({
        ok: true,
        protocolVersion: { major: currentDaemonProtocolVersion.major, minor: currentDaemonProtocolVersion.minor + 1 },
      }),
    (error: unknown) => (error as { readonly code?: string }).code === "incompatible_protocol_version",
  );
});

test("a daemon rejection keeps its own code instead of becoming a version mismatch", () => {
  assert.throws(
    () =>
      assertDaemonHello({
        ok: false,
        code: "unknown_field",
        rejectionExplanation: 'params contains an unknown field "buildCommit"',
      }),
    (error: unknown) => (error as { readonly code?: string }).code === "unknown_field",
  );
});

test("lifecycle reads require an advertised connection opt-in; previous peers keep their closed DTO", async () => {
  const { makeAgentRuntimeReadModel } = await import("../src/daemon-host/agent-runtime-read.ts"),
    { createJsonRpcProtocolServer } = await import("../src/daemon-host/protocol/json-rpc-server.ts"),
    { parseClientRpcResponse, parseDaemonReadResponse } = await import(
      "../src/daemon-host/protocol/daemon-result-validation.ts"
    );
  const session = {
    runtimeSessionId: "runtime-test",
    providerSessionId: null,
    instanceId: "worker",
    installationId: "installation-test",
    kindId: "codex",
    definitionSnapshotRef: "artifact:test",
    taskBindings: [],
    liveness: "live",
    outcome: null,
    exitCode: null,
    resultRef: null,
    lastObservedAt: "2026-11-12T00:00:00.000Z",
  };
  const projection = {
    readCut: () => ({ status: "ready", watermark: 2, sourceRevision: 2 }),
    readRuntimeSession: () => session,
    readRuntimeDispatch: () => null,
    readRuntimeInstallation: () => null,
    readRuntimeSessionEventsByType: () => [
      { type: "runtime_session_started", source: { kind: "node", nodeId: "edge-test" } },
    ],
    readDispatchLifecycle: () => ({ status: "pending", watermark: 1, sourceRevision: 2 }),
  };
  const current = makeAgentRuntimeReadModel({ projection: projection as never, store: {} as never }).session({
    runtimeSessionId: session.runtimeSessionId,
  });
  const server = createJsonRpcProtocolServer({
    host: { read: async () => current } as never,
    build: { loadedBuildId: null, commit: null, builtAt: null },
    authContext: { transportKind: "unix-socket" },
    emit: async () => undefined,
  });
  const call = async (method: string, params: JsonObject = {}) => {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method, params });
    assert.ok(response && "result" in response);
    return response.result as JsonObject;
  };
  const hello = await call("protocol.hello", daemonHelloParams());
  assert.ok((hello.methods as string[]).includes("protocol.dispatchLifecycle.enable"));
  const params = { repo: { repoId: "repo-test" }, payload: { runtimeSessionId: session.runtimeSessionId } };
  const previous = await call("repo.agentRuntime.sessions.read", params);
  assert.equal((previous.session as JsonObject).lifecycle, undefined);
  assert.equal((previous.session as JsonObject).nodeId, undefined);
  // Frozen previous closed shape: the actual prior decoder is also run in the task's cross-version probe.
  const previousFields = new Set([
    "runtimeSessionId",
    "providerSessionId",
    "instanceId",
    "installationId",
    "kindId",
    "definitionSnapshotRef",
    "definitionSnapshot",
    "definitionSnapshotPersisted",
    "liveness",
    "attachCapability",
    "streamCursor",
    "associations",
    "activity",
    "installationState",
    "installationError",
    "semanticState",
    "attemptChain",
    "metrics",
    "context",
  ]);
  assert.ok(Object.keys(previous.session as JsonObject).every((key) => previousFields.has(key)));
  assert.doesNotThrow(() => parseDaemonReadResponse("repo.agentRuntime.sessions.read", previous));
  assert.doesNotThrow(() => parseClientRpcResponse("repo.agentRuntime.sessions.read", previous));
  await call("protocol.dispatchLifecycle.enable");
  const next = await call("repo.agentRuntime.sessions.read", params);
  assert.deepEqual((next.session as JsonObject).lifecycle, current.session.lifecycle);
  assert.equal((next.session as JsonObject).nodeId, "edge-test");
  assert.doesNotThrow(() => parseDaemonReadResponse("repo.agentRuntime.sessions.read", next));
  assert.doesNotThrow(() => parseClientRpcResponse("repo.agentRuntime.sessions.read", next));
  const { PassThrough, Writable } = await import("node:stream"),
    { JsonRpcLineClient } = await import("../src/daemon-host/client/local-json-rpc-client.ts"),
    input = new PassThrough();
  const sent: string[] = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      const request = JSON.parse(String(chunk));
      sent.push(request.method);
      void server.handle(request).then((response) => {
        input.write(`${JSON.stringify(response)}\n`);
        done();
      }, done);
    },
  });
  const client = new JsonRpcLineClient(input, output);
  try {
    await client.request("protocol.hello", daemonHelloParams());
    const result = await client.request("repo.agentRuntime.sessions.read", params);
    assert.deepEqual((result.session as JsonObject).lifecycle, current.session.lifecycle);
    assert.deepEqual(sent, ["protocol.hello", "protocol.dispatchLifecycle.enable", "repo.agentRuntime.sessions.read"]);
  } finally {
    client.close();
  }
  await call("protocol.hello", daemonHelloParams());
  assert.equal(((await call("repo.agentRuntime.sessions.read", params)).session as JsonObject).lifecycle, undefined);
});

test("lifecycle negotiation retains hello admission until the business frame or disconnect", async () => {
  const { createJsonRpcProtocolServer } = await import("../src/daemon-host/protocol/json-rpc-server.ts");
  let draining = false,
    held = 0;
  const server = createJsonRpcProtocolServer({
    host: { read: async () => ({ ok: true }) } as never,
    build: { loadedBuildId: null, commit: null, builtAt: null },
    authContext: { transportKind: "unix-socket" },
    emit: async () => undefined,
    buildDraining: () => draining,
    onRequestStarted: () => held++,
    onRequestSettled: () => held--,
  });
  const call = async (method: string, params: JsonObject = {}) => {
    const response = await server.handle({ jsonrpc: "2.0", id: 1, method, params });
    assert.ok(response && "result" in response);
    return response.result as JsonObject;
  };
  try {
    await call("protocol.hello", daemonHelloParams());
    assert.equal(held, 1);
    draining = true;
    assert.equal((await call("protocol.dispatchLifecycle.enable")).ok, true);
    assert.equal(held, 1, "capability negotiation must retain the hello reservation");
    const params = { repo: { repoId: "repo-test" }, payload: { runtimeSessionId: "runtime-test" } };
    assert.equal((await call("repo.agentRuntime.sessions.read", params)).ok, true);
    assert.equal(held, 0, "the first business frame releases the exchange");
    assert.equal((await call("repo.agentRuntime.sessions.read", params)).code, "daemon_stopping");
    draining = false;
    await call("protocol.hello", daemonHelloParams());
    await call("protocol.dispatchLifecycle.enable");
    assert.equal(held, 1);
  } finally {
    server.close();
  }
  assert.equal(held, 0, "disconnect releases an abandoned negotiated exchange");
});
