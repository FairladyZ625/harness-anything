// Consolidated test case bodies for agent-runtime-read-model.integration.test.ts (Wave 11).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import {
  type AgentDefinitionSnapshot,
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
} from "@harness-anything/kernel";
import {
  waitForArrival,
  waitForDurableCondition,
  watchDirectoryArrival,
} from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { RuntimeInstanceConfig } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instances.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { dispatchStreamPath, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { runProcessExitAsync } from "../src/daemon-host/process-port.ts";
import {
  canonicalRoot,
  commandDescriptorForAction,
  daemonProtocolMethods,
  parseDaemonRpcParams,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import type { JsonObject, JsonRpcResponse } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import type { RuntimeProcess } from "../src/daemon-host/runtime-spawn-types.ts";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import {
  CLOUD_CODE_RESERVE_MICROS,
  costMicros,
  inputTokenEstimate,
  OUTPUT_CAP_TOKENS,
  quoteAgentRuntimeBudget,
  REQUEST_OVERHEAD_TOKENS,
} from "../src/daemon-host/runtime/cloud-dispatch-relay.ts";
import { serveJsonRpcStream } from "../src/daemon-host/transport/json-rpc-stream.ts";
import { modelPriceOf, modelPricingVersion } from "../src/runtime-engine/agent-runtime-model-pricing.ts";
import { observed } from "./agent-runtime-instance-environment.fixture.ts";
import { initIngressRepo, spawnCli } from "./fixtures/runtime-ingress.ts";
import { type FixtureDispatchPersistence, recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { grantTestPolicyGroups, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import { openBootstrappedRepoCell, registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";

type Wave11CaseFn = (t: TestContext) => void | Promise<void>;

export function createAgentRuntimeInstanceAuthProbeCases() {
  let case0!: Wave11CaseFn;
  let case1!: Wave11CaseFn;
  let case2!: Wave11CaseFn;
  let case3!: Wave11CaseFn;
  let case4!: Wave11CaseFn;
  let case5!: Wave11CaseFn;
  let case6!: Wave11CaseFn;
  let case7!: Wave11CaseFn;
  let case8!: Wave11CaseFn;
  let case9!: Wave11CaseFn;
  let case10!: Wave11CaseFn;
  let case11!: Wave11CaseFn;
  let case12!: Wave11CaseFn;
  let case13!: Wave11CaseFn;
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

  case0 = async (context) => {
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
        (await scenario.store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" })).instance
          ?.authState,
        "authenticated",
      );
      assert.deepEqual(
        scenario.requests.map(({ method, url }) => [method, url]),
        [["POST", "/v1/responses"]],
      );
    } finally {
      await scenario.close();
    }
  };

  case1 = async (context) => {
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
        (await scenario.store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" })).instance
          ?.authState,
        "authenticated",
      );
      assert.deepEqual(
        scenario.requests.map(({ method, url }) => [method, url]),
        [["POST", "/v1/responses"]],
      );
    } finally {
      await scenario.close();
    }
  };

  case2 = async (context) => {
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
        (await scenario.store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" })).instance
          ?.authState,
        "authenticated",
      );
      assert.equal(scenario.requests.length, 0);
    } finally {
      await scenario.close();
    }
  };

  case3 = async () => {
    const scenario = await makeScenario({ status: 200, body: { id: "response-fake", status: "completed" } });
    try {
      const dispatch = await runProviderCall(scenario),
        readiness = await scenario.store.authStatus("codex-probe");
      assert.equal(dispatch.exitCode, 0);
      assert.deepEqual(readiness, { status: "ready", code: null, hint: null, basis: "metadata" });
      assert.equal(
        (await scenario.store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" })).instance
          ?.authState,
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
  };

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

  {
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

    case4 = () => {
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
    };

    case5 = () => {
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
    };

    case6 = () => {
      for (const model of ["model-without-a-public-price", "toString", "constructor", "__proto__"])
        assert.throws(() => quoteAgentRuntimeBudget({ model, inputTokens: 1 }), { code: "MODEL_UNPRICED" }, model);
    };

    case7 = () => {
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
    };

    case8 = () => {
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
    };

    case9 = async () => {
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
    };

    case10 = async () => {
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
    };

    case11 = async () => {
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
    };

    case12 = async () => {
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
    };

    case13 = () => {
      const descriptor = daemonProtocolMethods.find((entry) => entry.method === "repo.agentRuntime.quote");
      assert.ok(descriptor);
      assert.equal(descriptor.requiresRepo, false);
      assert.equal("commandClass" in descriptor, false);
    };
  }
  return { case0, case1, case2, case3, case4, case5, case6, case7, case8, case9, case10, case11, case12, case13 };
}

export function createAskAgentAllowlistCases() {
  const scenarios = [
    {
      name: "the dispatched ask agent reaches only its allowlisted ledger queries through the real CLI",
      agentId: "ask-agent",
    },
    {
      name: "#4401 taskless explicit read-only without an Agent launches with a restricted credential",
      requested: "read-only",
    },
    {
      name: "#4401 taskless instance read-only without an Agent launches with a restricted credential",
      configured: "read-only",
    },
    { name: "#4401 ordinary taskless session retains repository writes under person RBAC", session: true },
  ] as const;
  // Read-only execution credentials are enforced by the daemon regardless of provider mode or Agent declaration.
  const runScenario = async (scenario: (typeof scenarios)[number], t: TestContext) => {
    const run = async (t) => {
      const parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-ask-allowlist-"))),
        root = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        repoId = "ask-allowlist",
        daemonId = "ask-allowlist-test",
        envPath = path.join(parent, "ask-env.json"),
        realm = await serveKeycloak();
      let stop = async (): Promise<void> => {};
      t.after(async () => {
        if (existsSync(parent)) writeFileSync(path.join(parent, "ask-finish"), "");
        await stop();
        await realm.close();
        removeTempRepository(parent);
      });
      initIngressRepo(root, process.getuid?.() ?? 0);
      execFileSync("git", ["-C", root, "update-ref", "refs/remotes/origin/main", "HEAD"]);
      realm.bind(userRoot);
      realm.keycloak.account("owner");
      realm.keycloak.permit("owner", repoId, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"));
      signInAt(userRoot, "owner");
      registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
      const executablePath = writeProviderExecutable(
        path.join(parent, "codex.mjs"),
        `
    import fs from "node:fs";
    import path from "node:path";
    if (process.argv[2] === "login" && process.argv[3] === "status") process.exit(0);
    fs.readFileSync(0, "utf8");
    const emit = (value) => console.log(JSON.stringify(value));
    emit({ type: "thread.started", thread_id: "provider-ask-session" });
    // The fake provider records the routing triple the real dispatcher injects; the sealed CLI
    // replays it and must not need the host registry to locate its repo.
    const keys = ["HARNESS_EXECUTION_CREDENTIAL", "HARNESS_EXECUTION_EXPIRES_AT", "HARNESS_TASK_BOUND", "HARNESS_DAEMON_ENDPOINT", "HARNESS_DAEMON_USER_ROOT", "HARNESS_DAEMON_ID", "HARNESS_DAEMON_REPO_ID", "HARNESS_CANONICAL_ROOT", "HARNESS_DAEMON_RELAY", "HARNESS_ACTOR"];
    const envPath = ${JSON.stringify(envPath)};
    fs.writeFileSync(envPath + ".tmp", JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k]]))));
    fs.renameSync(envPath + ".tmp", envPath);
    // The runtime's relay socket lives only while this worker host process does: stay alive
    // until the test releases the turn, so the real CLI inside the sandbox can reach the daemon.
    const finishPath = ${JSON.stringify(path.join(parent, "ask-finish"))};
    const finish = () => { if (!fs.existsSync(finishPath)) return;
      watcher.close();
      emit({ type: "item.completed", item: { id: "message", type: "agent_message", text: "问一句就答。" } });
      emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
    };
    const watcher = fs.watch(${JSON.stringify(parent)}, finish);
    finish();
  `,
      );
      const daemon = await startDaemon({
        daemonId,
        userRoot,
        buildSupersessionEnabled: false,
        runtimeDiscover: () => [
          {
            installationId: "codex-fixture",
            kindId: "codex",
            executablePath,
            version: "1.0",
            observedAt: new Date().toISOString(),
          },
        ],
      });
      assert.ok("stop" in daemon);
      stop = daemon.stop;
      const rpc = (method: string, params: JsonObject) =>
          requestDaemonJsonRpcAt(daemon.endpoint, method, params, 1000, 30_000),
        run = (action: JsonObject) => {
          const method = commandDescriptorForAction(String(action.kind)).method;
          const { kind: _kind, ...payload } = action;
          return rpc(method, {
            repo: { repoId },
            payload: ["repo.task.run", "repo.task.read", "repo.trace.read"].includes(method) ? { action } : payload,
          });
        };
      // Socket readiness and machine-level instance creation do not imply repository recovery is complete.
      await waitForDurableCondition(async () => {
        const status = await rpc("daemon.status", {});
        return (status.repos as { readonly repoId: string; readonly state: string }[]).some(
          (repo) => repo.repoId === repoId && repo.state === "attached",
        );
      });
      const instance = await rpc("daemon.runtimeInstance.create", {
        payload: {
          instanceId: "codex-ask",
          name: "Ask fixture",
          kindId: "codex",
          installationId: "codex-fixture",
          providerId: "openai",
          models: ["deepseek-flash"],
          permissionMode: scenario.configured ?? "bypass",
          authMode: "subscription",
        },
      });
      assert.equal(instance.ok, true, JSON.stringify(instance));
      const secretInstance = await rpc("daemon.runtimeInstance.create", {
        payload: {
          instanceId: "codex-secret-gateway",
          name: "Secret gateway fixture",
          kindId: "codex",
          installationId: "codex-fixture",
          providerId: "sub2api",
          models: ["gpt-6-sol"],
          permissionMode: "read-only",
          authMode: "api-key",
          credentialRef: "credential:v1:codex-secret-gateway",
          codex: {
            baseUrl: "https://gateway.example.invalid/v1",
            httpHeaders: { "X-Proxy-Route": "internal-sidecar-route" },
            credentialHeader: "X-Api-Secret",
          },
        },
      });
      assert.equal(secretInstance.ok, true, JSON.stringify(secretInstance));
      const settings = (await run({ kind: "settings-read" })) as {
        readonly outcome: string;
        readonly entityRevision: number;
        readonly settings: { readonly runtime?: { readonly allowedInstances?: readonly string[] } };
      };
      assert.equal(settings.outcome, "applied", JSON.stringify(settings));
      const allowed = await run({
        kind: "settings-update",
        runtimeAllowedInstances: [...(settings.settings.runtime?.allowedInstances ?? []), "codex-ask"],
        expectedVersion: settings.entityRevision,
      });
      assert.equal(allowed.outcome, "applied", JSON.stringify(allowed));

      const spawned = (await rpc("repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-ask",
          ...(scenario.agentId ? { agentId: scenario.agentId } : {}),
          ...(scenario.requested ? { permissionMode: scenario.requested } : {}),
          taskId: null,
          cwd: { scope: "repo-root" },
          prompt: "重构组怎么样了？",
          dispatchKey: "ask-allowlist",
        },
      })) as { readonly outcome: string; readonly runtimeSessionId?: string };
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));

      const env = await waitForArrival(
        () =>
          existsSync(envPath)
            ? (JSON.parse(readFileSync(envPath, "utf8")) as Record<string, string | undefined>)
            : null,
        watchDirectoryArrival(parent),
      );
      assert.match(String(env.HARNESS_EXECUTION_CREDENTIAL), /^harness-execution-dispatch_[a-z0-9]+:/u);
      assert.equal(env.HARNESS_TASK_BOUND, undefined);

      // The allowlisted queries answer through the real CLI; everything else — other reads and
      // every write — is refused by the daemon with the allowlist rejection, not by the prompt.
      const cli = async (args: readonly string[]) => {
        const response = await spawnCli(["--root", root, "--json", ...args], { ...process.env, ...env });
        return response;
      };
      // The thin CLI answers receipts on stdout whatever the outcome; assert on the receipt, not
      // the exit status.
      const receipt = (response: { readonly stdout: string }) =>
        JSON.parse(response.stdout.slice(response.stdout.indexOf("{"))) as { readonly ok: boolean };
      const agenda = await cli(["agenda"]);
      assert.equal(receipt(agenda).ok, true, `allowlisted agenda read failed: ${agenda.stderr}${agenda.stdout}`);
      const workList = await cli(["work", "list"]);
      assert.equal(receipt(workList).ok, true, `allowlisted work list failed: ${workList.stderr}${workList.stdout}`);
      const settleTurn = async (): Promise<void> => {
        writeFileSync(path.join(parent, "ask-finish"), "");
        if (!spawned.runtimeSessionId) return;
        await waitForArrival(async () => {
          const value = await rpc("repo.agentRuntime.sessions.read", {
            repo: { repoId },
            payload: { runtimeSessionId: spawned.runtimeSessionId },
          });
          const session = value.session as { readonly activity?: { readonly outcome?: string | null } } | undefined;
          return session?.activity?.outcome ? session : null;
        }, watchDirectoryArrival(parent));
      };
      if (scenario.session) {
        const write = await cli(["task", "create", "--title", "Ordinary session write control"]);
        assert.equal(receipt(write).ok, true, `ordinary session write failed: ${write.stderr}${write.stdout}`);
        await settleTurn();
        return;
      }
      // Sanitized read-only runtime instance list and repo-bound fleet status succeed through the real CLI
      const runtimeList = await cli(["runtime", "instance", "list"]);
      const runtimeListBody = receipt(runtimeList) as {
        readonly ok: boolean;
        readonly nodeId?: string;
        readonly instances?: readonly {
          readonly instanceId: string;
          readonly kindId: string;
          readonly providerId: string;
          readonly models: readonly string[];
          readonly enabled: boolean;
          readonly providerHealth?: { readonly status?: string };
        }[];
      };
      assert.equal(
        runtimeListBody.ok,
        true,
        `allowlisted runtime instance list failed: ${runtimeList.stderr}${runtimeList.stdout}`,
      );
      assert.ok(runtimeListBody.instances?.some((entry) => entry.instanceId === "codex-ask"));
      assert.ok(runtimeListBody.instances?.some((entry) => entry.instanceId === "codex-secret-gateway"));
      for (const forbidden of [
        "credential:v1:codex-secret-gateway",
        "gateway.example.invalid",
        "X-Proxy-Route",
        "internal-sidecar-route",
        "X-Api-Secret",
        "http_headers",
        "credential_header",
        "credentialRef",
        "executablePath",
        "codex.mjs",
        parent,
      ]) {
        assert.equal(
          `${runtimeList.stdout}${runtimeList.stderr}`.includes(forbidden),
          false,
          `runtime instance list must not leak ${forbidden}`,
        );
      }

      const fleetStatus = await cli(["daemon", "fleet", "status"]);
      const fleetStatusBody = receipt(fleetStatus) as {
        readonly ok: boolean;
        readonly schema?: string;
        readonly repoId?: string;
        readonly nodes?: readonly { readonly nodeId: string; readonly role: string }[];
      };
      assert.equal(
        fleetStatusBody.ok,
        true,
        `allowlisted daemon fleet status failed: ${fleetStatus.stderr}${fleetStatus.stdout}`,
      );
      assert.equal(fleetStatusBody.schema, "daemon.fleet-overview/v1");
      assert.equal(fleetStatusBody.repoId, repoId);
      assert.ok(fleetStatusBody.nodes?.some((node) => node.nodeId === "center" && node.role === "center"));
      assert.equal(
        `${fleetStatus.stdout}${fleetStatus.stderr}`.includes(parent),
        false,
        "daemon fleet status must not leak host paths",
      );

      const crossRepoFleet = await cli(["daemon", "fleet", "status", "--repo", "other-repo"]);
      assert.notEqual(receipt(crossRepoFleet).ok, true, "cross-repo fleet status must be refused");

      for (const [label, response] of [
        ["runtime instance probe", await cli(["runtime", "instance", "list", "--probe"])],
        ["runtime instance show", await cli(["runtime", "instance", "show", "codex-ask"])],
        ["runtime instance delete", await cli(["runtime", "instance", "delete", "codex-ask"])],
        ["outside allowlist read", await cli(["agent", "list"])],
        ["task creation", await cli(["task", "create", "--title", "Read-only task write attempt"])],
        [
          "task progress write",
          await cli(["task", "progress", "append", "task_4401_probe", "--text", "must be denied"]),
        ],
        ["document sync write", await cli(["doc", "sync", "--submit", "--path", "README.md"])],
        ["agent install write", await cli(["agent", "install", "--source", path.join(parent, "nope")])],
        ["ledger write", await cli(["settings", "update", "--runtime-allowed-instance", "codex-other"])],
      ]) {
        assert.match(
          `${response.stdout}${response.stderr}`,
          /execution_credential_rejected/u,
          `${label} must be refused by the daemon`,
        );
        assert.match(`${response.stdout}${response.stderr}`, /allowlisted ledger queries/u);
      }
      for (const [label, response] of [
        ["daemon status", await cli(["daemon", "status"])],
        [
          "fleet center start",
          await cli(["daemon", "fleet", "center", "start", "--port", "0", "--repo", repoId, "--quota-bytes", "1024"]),
        ],
      ]) {
        assert.match(
          `${response.stdout}${response.stderr}`,
          /execution_credential_rejected/u,
          `${label} must be refused`,
        );
      }
      // Release the provider turn so the runtime settles and the test daemon can stop cleanly.
      await settleTurn();
    };
    return run(t);
  };
  return { scenarios, runScenario };
}

export function createAskAgentConversationCases() {
  let case0!: Wave11CaseFn;
  // The ask-agent conversation slice: an unbound read-only agent dispatch carries an allowlist
  // execution credential, later rounds resume the same provider session, and the caller keeps
  // naming the first dispatch while the daemon follows the resume chain to the current leaf.
  case0 = async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-ask-conversation-")),
      root = path.join(parent, "repo"),
      providerSession = "provider-ask-session",
      repoId = workspaceId("ask-agent-conversation"),
      definition: AgentDefinitionSnapshot = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "codex-ask",
        installationId: "installation-codex",
        kindId: "codex",
        providerId: "openai",
        model: "deepseek-flash",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      };
    const launchRequests: { readonly prompt: string; readonly providerSessionId: string | undefined }[] = [],
      launchCredentials: readonly (string | undefined)[] = [];
    t.after(() => removeTempRepository(parent));
    mkdirSync(root, { recursive: true });
    for (const args of [
      ["init", "-q"],
      ["config", "user.name", "Ask Conversation Test"],
      ["config", "user.email", "ask@example.invalid"],
      ["commit", "--allow-empty", "-qm", "base"],
    ])
      execFileSync("git", ["-C", root, ...args]);
    grantTestPolicyGroups(["fixture"], "admin");
    const binding = withPolicyGroup(
      { actor: { principal: { personId: "fixture" }, executor: null }, source: "local" },
      "admin",
    );
    const cell = await openBootstrappedRepoCell({
      repoId,
      rootDir: canonicalRoot(root),
      ownerId: "fixture",
      runtimeDaemonRoute: {
        userRoot: path.join(parent, "user"),
        daemonId: "ask-agent-conversation",
        endpoint: path.join(parent, "user", "ask-agent-conversation.sock"),
      },
      runtimeInstances: () =>
        [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: definition.instanceId,
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "bypass",
            codex: {
              reasoningEffort: null,
              baseUrl: null,
              baseUrlConfigured: false,
              wire_api: null,
              requires_openai_auth: null,
              http_headers: null,
            },
            authMode: "subscription",
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ] as never,
      prepareRuntimeLaunch: async (_instanceId, request) => {
        launchRequests.push({ prompt: request.prompt, providerSessionId: request.providerSessionId });
        return {
          definition,
          installation: {
            installationId: definition.installationId,
            kindId: definition.kindId,
            executablePath: "/fixture/codex",
            version: "1.0.0",
            observedAt: "2026-10-17T00:00:00.000Z",
          },
          executablePath: "/fixture/codex",
          args: [
            "exec",
            "--json",
            "--sandbox",
            "read-only",
            "--model",
            definition.model,
            ...(request.providerSessionId ? ["resume", request.providerSessionId] : []),
            "-",
          ],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        };
      },
      runtimeLaunch: (prepared, persistence) => {
        launchCredentials.push(prepared.env.HARNESS_EXECUTION_CREDENTIAL);
        return askFakeProcess(
          prepared.prompt.includes("第一问")
            ? "第一轮答案：重构组有 3 项在进行。"
            : "第二轮：继续第一轮的结论，引用 provider-ask-session。",
          persistence,
        );
      },
    });
    try {
      // Settlement is observed from the daemon's own durable write — the dispatch stream's
      // terminal record — with the file watcher as the trigger; no wall-clock timer schedules
      // the observation (testing standard, dec_9B75595FC45E01DDFD0938FE95).
      const awaitSettled = async (dispatchId: string): Promise<void> => {
        const settled = () => readDispatchStream(root, dispatchId)?.terminalOutcome != null;
        if (settled()) return;
        const terminal = Promise.withResolvers<void>();
        const watcher = watch(path.dirname(dispatchStreamPath(root, dispatchId)), () => {
          if (settled()) terminal.resolve();
        });
        try {
          if (settled()) return;
          await terminal.promise;
        } finally {
          watcher.close();
        }
      };

      // Round one: the ordinary runtime spawn; the ask agent resolves from the bundled layer.
      const first = (await cell.spawnRuntime(
        {
          agentId: "ask-agent",
          cwd: { scope: "repo-root" },
          prompt: "第一问：重构组怎么样了？",
          dispatchKey: "ask-round-1",
        },
        binding,
      )) as { readonly dispatchId: string; readonly runtimeSessionId: string };
      const firstId = String(first.dispatchId);
      await awaitSettled(firstId);
      const firstStream = readDispatchStream(root, firstId);
      assert.ok(firstStream, "round-one dispatch stream exists");
      assert.equal(firstStream.providerSessionId, providerSession);
      assert.equal(firstStream.header.agentId, "ask-agent");
      assert.equal(firstStream.header.permissionMode, "read-only");

      // Round two: resuming the conversation continues the same provider session and links to
      // the round it continues; the launch carries a fresh allowlist credential.
      const second = (await cell.spawnRuntime(
        { dispatchId: firstId, prompt: "第二问：引用第一轮的结论", dispatchKey: "ask-round-2" },
        binding,
      )) as { readonly dispatchId: string; readonly runtimeSessionId: string };
      const secondId = String(second.dispatchId);
      await awaitSettled(secondId);
      const secondStream = readDispatchStream(root, secondId);
      assert.ok(secondStream, "round-two dispatch stream exists");
      assert.equal(secondStream.providerSessionId, providerSession);
      assert.equal(secondStream.header.resumedFromDispatchId, firstId);
      assert.equal(secondStream.header.permissionMode, "read-only");

      // Round three names the first dispatch again — the daemon follows the chain to the leaf
      // so the new round continues the second, not the exhausted first.
      const third = (await cell.spawnRuntime(
        { dispatchId: firstId, prompt: "第三问：还在吗", dispatchKey: "ask-round-3" },
        binding,
      )) as { readonly dispatchId: string; readonly runtimeSessionId: string };
      await awaitSettled(String(third.dispatchId));
      const thirdStream = readDispatchStream(root, String(third.dispatchId));
      assert.ok(thirdStream, "round-three dispatch stream exists");
      assert.equal(thirdStream.providerSessionId, providerSession);
      assert.equal(thirdStream.header.resumedFromDispatchId, secondId);

      // Every round launched against the same provider session, and each carried the
      // read-only execution credential minted for its own dispatch.
      assert.deepEqual(
        launchRequests.map((request) => request.providerSessionId ?? null),
        [null, providerSession, providerSession],
      );
      assert.equal(launchCredentials.length, 3);
      for (const [index, credential] of launchCredentials.entries())
        assert.match(
          String(credential),
          new RegExp(`^harness-execution-${String([first, second, third][index]!.dispatchId)}:`),
          `round ${index + 1} credential is scoped to its own dispatch`,
        );

      // The built-in agent's lifecycle stays closed even while the conversation used it.
      const retired = (await cell.run(
        { kind: "agent-retire", agentId: "ask-agent", reason: "replace" } as never,
        binding,
      )) as { readonly outcome: string; readonly code?: string };
      assert.equal(retired.outcome, "op_rejected");
      assert.equal(retired.code, "agent_system_builtin");
      const deleted = (await cell.run(
        { kind: "agent-delete", agentId: "ask-agent", reason: "replace", expectedVersion: 1 } as never,
        binding,
      )) as { readonly outcome: string; readonly code?: string };
      assert.equal(deleted.outcome, "op_rejected");
      assert.equal(deleted.code, "agent_system_builtin");
    } finally {
      await cell.close();
    }
  };

  /** A Codex-shaped fake that always binds the one conversation provider session and succeeds. */
  function askFakeProcess(answer: string, persistence: FixtureDispatchPersistence): RuntimeProcess {
    const pid = 2_147_483_646;
    let output: ((chunk: string) => void) | null = null,
      exit: ((code: number | null) => void) | null = null;
    recordStoppedFixtureContainment(persistence, pid);
    return {
      pid,
      onOutput: (listener) => {
        output = listener;
      },
      onErrorOutput: () => undefined,
      onExit: (listener) => {
        exit = listener;
        setImmediate(() => {
          const frames = [
            { type: "thread.started", thread_id: "provider-ask-session" },
            { type: "item.completed", item: { id: "message", type: "agent_message", text: answer } },
            { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
          ];
          output?.(`${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`);
          exit?.(0);
        });
      },
      terminate: () => undefined,
    };
  }
  return { case0 };
}
