// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RuntimeInstanceConfig } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instances.ts";
import { runProcessExitAsync } from "../src/daemon-host/process-port.ts";
import { observed } from "./agent-runtime-instance-environment.fixture.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import net from "node:net";
import {
  CLOUD_CODE_RESERVE_MICROS,
  OUTPUT_CAP_TOKENS,
  REQUEST_OVERHEAD_TOKENS,
  costMicros,
  inputTokenEstimate,
  quoteAgentRuntimeBudget,
} from "../src/daemon-host/runtime/cloud-dispatch-relay.ts";
import { modelPriceOf, modelPricingVersion } from "../src/runtime-engine/agent-runtime-model-pricing.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { daemonProtocolMethods, parseDaemonRpcParams } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { JsonObject, JsonRpcResponse } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { serveJsonRpcStream } from "../src/daemon-host/transport/json-rpc-stream.ts";

const fakeToken = "agt_code_fake_probe_token";

interface ProviderResponse {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
}

interface Scenario {
  readonly root: string;
  readonly server: Server;
  readonly requests: CapturedRequest[];
  readonly store: ReturnType<typeof openRuntimeInstanceStore>;
  readonly instanceRoot: string;
  close(): Promise<void>;
}

test("Codex authStatus stays read-only on custom gateway 401 without issuing active inference", async (context) => {
  const scenario = await makeScenario({
    status: 401,
    body: {
      error: {
        message: `Incorrect API key provided: ${fakeToken}`,
        type: "invalid_request_error",
        code: "invalid_api_key",
      },
    },
  });
  try {
    const dispatch = await runProviderCall(scenario),
      readiness = await scenario.store.authStatus("codex-probe");
    context.diagnostic(
      `fake provider returned HTTP 401 invalid_api_key; probe=${readiness.status}/${readiness.code ?? "null"}; dispatchExit=${dispatch.exitCode}`,
    );
    assert.equal(dispatch.exitCode, 1);
    assert.deepEqual(readiness, { status: "ready", code: null, hint: null, basis: "metadata" });
    assert.doesNotMatch(readiness.hint ?? "", /agt_code_fake_probe_token/u);
    assert.equal(
      (await scenario.store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" })).instance?.authState,
      "authenticated",
    );
    assert.deepEqual(
      scenario.requests.map(({ method, url }) => [method, url]),
      [["POST", "/v1/responses"]],
    );
  } finally {
    await scenario.close();
  }
});

test("Codex authStatus never overwrites ready status with runtime_quota_unavailable on 429", async (context) => {
  const scenario = await makeScenario({
    status: 429,
    body: {
      error: {
        message: "You exceeded your current quota.",
        type: "insufficient_quota",
        code: "insufficient_quota",
      },
    },
  });
  try {
    const dispatch = await runProviderCall(scenario),
      readiness = await scenario.store.authStatus("codex-probe");
    context.diagnostic(
      `fake provider returned HTTP 429 insufficient_quota; probe=${readiness.status}/${readiness.code ?? "null"}; dispatchExit=${dispatch.exitCode}`,
    );
    assert.equal(dispatch.exitCode, 1);
    assert.deepEqual(readiness, { status: "ready", code: null, hint: null, basis: "metadata" });
    assert.equal(
      (await scenario.store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" })).instance?.authState,
      "authenticated",
    );
    assert.deepEqual(
      scenario.requests.map(({ method, url }) => [method, url]),
      [["POST", "/v1/responses"]],
    );
  } finally {
    await scenario.close();
  }
});

test("Codex authStatus stays read-only on locally present refresh token without active exec", async (context) => {
  const scenario = await makeScenario(
    { status: 200, body: { id: "response-fake", status: "completed" } },
    "fake-invalid-refresh",
  );
  try {
    const dispatch = await runProviderCall(scenario),
      readiness = await scenario.store.authStatus("codex-probe");
    context.diagnostic(
      `fake Codex dispatch emitted turn.failed code=invalid_refresh_token; probe=${readiness.status}/${readiness.code ?? "null"}; dispatchExit=${dispatch.exitCode}`,
    );
    assert.equal(dispatch.exitCode, 1);
    assert.deepEqual(readiness, { status: "ready", code: null, hint: null, basis: "metadata" });
    assert.equal(
      (await scenario.store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" })).instance?.authState,
      "authenticated",
    );
    assert.equal(scenario.requests.length, 0);
  } finally {
    await scenario.close();
  }
});

test("Codex probe stays ready after a successful provider dispatch without extra inference calls", async () => {
  const scenario = await makeScenario({ status: 200, body: { id: "response-fake", status: "completed" } });
  try {
    const dispatch = await runProviderCall(scenario),
      readiness = await scenario.store.authStatus("codex-probe");
    assert.equal(dispatch.exitCode, 0);
    assert.deepEqual(readiness, { status: "ready", code: null, hint: null, basis: "metadata" });
    assert.equal(
      (await scenario.store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" })).instance?.authState,
      "authenticated",
    );
    assert.deepEqual(
      scenario.requests.map(({ method, url }) => [method, url]),
      [["POST", "/v1/responses"]],
    );
    assert.ok(scenario.requests.every(({ authorization }) => authorization === `Bearer ${fakeToken}`));
  } finally {
    await scenario.close();
  }
});

async function makeScenario(response: ProviderResponse, refreshToken = "fake-refresh-token"): Promise<Scenario> {
  const root = mkdtempSync(path.join(tmpdir(), "ha-codex-auth-probe-")),
    operatorHome = path.join(root, "operator-home"),
    operatorCodexHome = path.join(operatorHome, ".codex"),
    userRoot = path.join(root, "daemon-state"),
    instanceRoot = path.join(userRoot, "runtime-instances", "codex-probe"),
    requests: CapturedRequest[] = [];
  mkdirSync(operatorCodexHome, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(operatorCodexHome, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: fakeToken, refresh_token: refreshToken, id_token: "fake-id-token" },
      last_refresh: "2026-11-07T00:00:00.000Z",
    }),
    { mode: 0o600 },
  );
  const server = createServer((request, outgoing) => {
    requests.push({
      method: request.method ?? "",
      url: request.url ?? "",
      authorization: request.headers.authorization,
    });
    request.resume();
    request.on("end", () => {
      outgoing.writeHead(response.status, { "content-type": "application/json" });
      outgoing.end(JSON.stringify(response.body));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fake provider server has no TCP address");
  const providerUrl = `http://127.0.0.1:${String(address.port)}/v1`,
    executableScript = path.join(root, "codex-fake.mjs"),
    executablePath = writeProviderExecutable(executableScript, fakeCodexBody),
    installation = { ...observed, installationId: "codex-probe-installation", executablePath },
    sourceEnvironment: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: operatorHome,
      CODEX_HOME: operatorCodexHome,
      TMPDIR: root,
    },
    config: RuntimeInstanceConfig = {
      schemaVersion: 2,
      instanceId: "codex-probe",
      name: "Codex probe",
      kindId: "codex",
      installationId: installation.installationId,
      providerId: "codex_local_access",
      models: ["gpt-6-sol"],
      defaultModel: "gpt-6-sol",
      enabled: true,
      isolationState: "enforced",
      auth: { mode: "subscription" },
      codex: { baseUrl: providerUrl, wireApi: "responses", requiresOpenAiAuth: true },
    },
    store = openRuntimeInstanceStore({ userRoot, discover: () => [installation], env: sourceEnvironment });
  store.create(config);
  return {
    root,
    server,
    requests,
    store,
    instanceRoot,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      removeTempRepository(root);
    },
  };
}

async function runProviderCall(scenario: Scenario) {
  const launch = await scenario.store.prepareLaunch("codex-probe", {
    cwd: scenario.instanceRoot,
    prompt: "Reply with exactly READY. Do not use tools or inspect files.",
    permissionMode: "read-only",
  });
  return runProcessExitAsync(launch.executablePath, launch.args, launch.cwd, launch.env, `${launch.prompt}\n`);
}

const fakeCodexBody = `
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const codexHome = process.env.CODEX_HOME;
const auth = JSON.parse(readFileSync(codexHome + "/auth.json", "utf8"));
if (args[0] === "login" && args[1] === "status") {
  if (auth.tokens?.refresh_token) console.error("Logged in using ChatGPT");
  else process.exitCode = 1;
} else if (args[0] === "exec") {
  if (auth.tokens?.refresh_token === "fake-invalid-refresh") {
    console.log(JSON.stringify({ type: "turn.failed", error: { code: "invalid_refresh_token", message: "invalid_refresh_token" } }));
    process.exitCode = 1;
  } else {
    const config = readFileSync(codexHome + "/config.toml", "utf8");
    const baseUrl = /^base_url = "([^"\\n]+)"/mu.exec(config)?.[1];
    if (!baseUrl) throw new Error("generated provider config has no base_url");
    const response = await fetch(baseUrl.replace(/\\/$/u, "") + "/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + auth.tokens.access_token },
      body: JSON.stringify({ model: "gpt-6-sol", input: "probe" })
    });
    const body = await response.json();
    if (response.ok) console.log(JSON.stringify({ type: "turn.completed" }));
    else console.log(JSON.stringify({ type: "turn.failed", error: {
      http_status: response.status,
      code: body.error?.code,
      message: body.error?.message
    } }));
    process.exitCode = response.ok ? 0 : 1;
  }
} else process.exitCode = 2;
`;

describe("agent-runtime-quote", () => {
  function responseResult(response: JsonRpcResponse): JsonObject {
    assert.ok("result" in response, "daemon response must be a protocol result");
    return response.result as JsonObject;
  }

  function quoteServer(authContext: {
    readonly transportKind: "unix-socket" | "fleet-tls";
    readonly nodePrincipal?: { readonly nodeId: string; readonly personId: string };
  }) {
    return createJsonRpcProtocolServer({
      host: {} as never,
      build: daemonBuildStamp(),
      authContext,
      emit: async () => undefined,
    });
  }

  test("quotes token input from the daemon-owned price table", () => {
    const price = modelPriceOf("gpt-6.1-sol");
    assert.ok(price);
    const quote = quoteAgentRuntimeBudget({ model: "gpt-6.1-sol", inputTokens: 1_000, outputCapTokens: 100 });
    assert.deepEqual(quote, {
      ok: true,
      model: "gpt-6.1-sol",
      pricing: { ...price, version: modelPricingVersion },
      inputTokens: 1_000 + REQUEST_OVERHEAD_TOKENS,
      inputBytes: null,
      outputCapTokens: 100,
      codeRun: false,
      strategy: "single-request",
      reserveMicros: String(
        costMicros(price, {
          input: 1_000 + REQUEST_OVERHEAD_TOKENS,
          cachedInput: 0,
          output: 100,
        }),
      ),
    });
  });

  test("quotes byte input and applies the fixed code-run floor", () => {
    const price = modelPriceOf("GLM-5.3");
    assert.ok(price);
    const quote = quoteAgentRuntimeBudget({ model: "GLM-5.3", inputBytes: 5, outputCapTokens: 1, codeRun: true });
    const single = costMicros(price, {
      input: inputTokenEstimate(5) + REQUEST_OVERHEAD_TOKENS,
      cachedInput: 0,
      output: 1,
    });
    assert.equal(quote.inputBytes, 5);
    assert.equal(quote.inputTokens, inputTokenEstimate(5) + REQUEST_OVERHEAD_TOKENS);
    assert.equal(quote.codeRun, true);
    assert.equal(quote.strategy, "code-run-floor");
    assert.equal(quote.reserveMicros, String(Math.max(single, CLOUD_CODE_RESERVE_MICROS)));
    assert.equal(quote.pricing.cacheWritePerMillion, price.cacheWritePerMillion);
  });

  test("unknown models fail closed instead of producing a zero-price quote", () => {
    for (const model of ["model-without-a-public-price", "toString", "constructor", "__proto__"])
      assert.throws(() => quoteAgentRuntimeBudget({ model, inputTokens: 1 }), { code: "MODEL_UNPRICED" }, model);
  });

  test("quotes a provider tuple at the public DeepSeek rate while retaining the dispatched model ID", () => {
    const model = '["deepseek-official","Deepseek-V4.1-Flash"]',
      quote = quoteAgentRuntimeBudget({ model, inputTokens: 1_000_000, outputCapTokens: 100 });
    assert.equal(quote.model, model);
    assert.deepEqual(quote.pricing, {
      version: modelPricingVersion,
      inputPerMillion: 0.15,
      cacheReadPerMillion: 0.003,
      cacheWritePerMillion: 0.15,
      outputPerMillion: 0.6,
    });
    assert.equal(quote.reserveMicros, String(Math.ceil((1_000_000 + REQUEST_OVERHEAD_TOKENS) * 0.15 + 100 * 0.6)));
  });

  test("quote input validation requires exactly one estimate and bounds output", () => {
    const valid = parseDaemonRpcParams("repo.agentRuntime.quote", {
      model: "gpt-6.1-sol",
      inputBytes: 4,
      outputCapTokens: OUTPUT_CAP_TOKENS,
    });
    assert.equal(valid.ok, true);
    for (const params of [
      { model: "gpt-6.1-sol" },
      { model: "gpt-6.1-sol", inputTokens: 1, inputBytes: 2 },
      { model: "gpt-6.1-sol", inputTokens: -1 },
      { model: "gpt-6.1-sol", inputTokens: 1, outputCapTokens: OUTPUT_CAP_TOKENS + 1 },
    ]) {
      const parsed = parseDaemonRpcParams("repo.agentRuntime.quote", params);
      assert.equal(parsed.ok, false, JSON.stringify(params));
    }
  });

  test("quote is advertised by protocol.hello and served on the local socket contract", async () => {
    const server = quoteServer({ transportKind: "unix-socket" });
    try {
      const hello = await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      assert.ok(hello && !Array.isArray(hello));
      const helloResult = responseResult(hello);
      assert.equal(helloResult.ok, true);
      assert.ok(Array.isArray(helloResult.methods));
      assert.ok(helloResult.methods.includes("repo.agentRuntime.quote"));

      const response = await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "repo.agentRuntime.quote",
        params: { model: "gpt-6.1-sol", inputTokens: 10 },
      });
      assert.ok(response && !Array.isArray(response));
      const result = responseResult(response);
      assert.equal(result.ok, true);
      assert.equal(result.model, "gpt-6.1-sol");
      assert.equal(typeof result.reserveMicros, "string");
    } finally {
      server.close();
    }
  });

  test("quote rejects fleet TLS callers at the daemon ACL boundary", async () => {
    const server = quoteServer({
      transportKind: "fleet-tls",
      nodePrincipal: { nodeId: "edge-one", personId: "person-one" },
    });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "repo.agentRuntime.quote",
        params: { model: "gpt-6.1-sol", inputTokens: 10 },
      });
      assert.ok(response && !Array.isArray(response));
      const result = responseResult(response);
      assert.equal(result.ok, false);
      assert.equal(result.code, "local_transport_required");
    } finally {
      server.close();
    }
  });

  test("quote RPC treats prototype property names as unpriced models", async () => {
    const server = quoteServer({ transportKind: "unix-socket" });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      for (const model of ["toString", "constructor", "__proto__"]) {
        const response = await server.handle({
          jsonrpc: "2.0",
          id: model,
          method: "repo.agentRuntime.quote",
          params: { model, inputTokens: 1 },
        });
        assert.ok(response && !Array.isArray(response));
        const result = responseResult(response);
        assert.equal(result.ok, false, model);
        assert.equal(result.code, "MODEL_UNPRICED", model);
      }
    } finally {
      server.close();
    }
  });

  test("real local socket calls return priced and unpriced quote receipts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-agent-runtime-quote-")),
      // A path below the temp root is a Unix-domain address, not a writable socket on Windows;
      // use the platform's local endpoint there and keep the POSIX case unchanged.
      socketPath =
        process.platform === "win32"
          ? localUserDaemonEndpoint(path.join(root, "user"), "quote")
          : path.join(root, "daemon.sock"),
      listener = net.createServer((socket) => {
        serveJsonRpcStream({
          input: socket,
          output: socket,
          transportKind: "unix-socket",
          authContext: { transportKind: "unix-socket" },
          createProtocolServer: (authContext, emit, connectionId, signal) =>
            createJsonRpcProtocolServer({
              host: {} as never,
              build: daemonBuildStamp(),
              authContext: { ...authContext, connectionSignal: signal },
              emit,
              connectionId,
            }),
        });
      });
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(socketPath, resolve);
      });
      const priced = await requestDaemonJsonRpcAt(
          socketPath,
          "repo.agentRuntime.quote",
          { model: "gpt-6.1-sol", inputTokens: 10 },
          2_000,
        ),
        unpriced = await requestDaemonJsonRpcAt(
          socketPath,
          "repo.agentRuntime.quote",
          { model: "model-without-a-public-price", inputTokens: 10 },
          2_000,
        );
      assert.equal(priced.ok, true);
      assert.equal(priced.model, "gpt-6.1-sol");
      assert.equal(typeof priced.reserveMicros, "string");
      assert.equal(unpriced.ok, false);
      assert.equal(unpriced.code, "MODEL_UNPRICED");
    } finally {
      await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
      removeTempRepository(root);
    }
  });

  test("the quote descriptor is a no-repository read-only method", () => {
    const descriptor = daemonProtocolMethods.find((entry) => entry.method === "repo.agentRuntime.quote");
    assert.ok(descriptor);
    assert.equal(descriptor.requiresRepo, false);
    assert.equal("commandClass" in descriptor, false);
  });
});
