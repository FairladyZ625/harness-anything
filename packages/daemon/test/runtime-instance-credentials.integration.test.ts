// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import { scopedRpcParams } from "@harness-anything/daemon/protocol";
import { makeTaskEventReader } from "@harness-anything/storage";
import { waitForArrival } from "../../../tools/fixtures/event-arrival.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createLocalGuiServiceBridge } from "../../gui/src/main/local-composition-root.ts";
import { credentialPort, type CredentialPort } from "../src/daemon-host/agent-runtime-credential-port.ts";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instance-store.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import {
  assertRuntimeCredentialEndpoint,
  localUserDaemonEndpoint,
} from "../src/daemon-host/client/local-daemon-target.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { runtimeInstanceCredentialService } from "../src/daemon-host/runtime-instance-credentials.ts";
import { resolveRuntimeInstanceCandidates } from "../src/daemon-host/runtime-spawn-mission.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import { openRuntimeProviderHealthStore } from "../src/runtime-engine/runtime-provider-health.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { writeAcpProviderStub } from "./fixtures/acp-stub.ts";
import { eventuallyValue, git, initIngressRepo, rpc } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { revokeTestPolicyActions, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
  registerFixtureRuntimeInstance,
} from "./repo-settings.fixture.ts";

const keyA = "fixture-provider-key-a",
  keyB = "fixture-provider-key-b",
  keyC = "fixture-provider-key-c";
function vault() {
  const secrets = new Map<string, string>(),
    removed: string[] = [];
  let serial = 0;
  const port: CredentialPort = {
    issue: () => `credential:v1:fixture-${++serial}`,
    store: async (ref, secret) => {
      secrets.set(ref, secret);
    },
    resolve: async (ref) => {
      const secret = secrets.get(ref);
      if (!secret) throw new Error("missing fixture credential");
      return secret;
    },
    remove: async (ref) => {
      removed.push(ref);
      secrets.delete(ref);
    },
  };
  return { port, secrets, removed };
}
function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-credential-replacement-")),
    userRoot = path.join(root, "user");
  t.after(() => removeTempRepository(root));
  const executablePath = writeProviderExecutable(
    path.join(root, "provider.mjs"),
    `
import { readFileSync } from 'node:fs'; import path from 'node:path';
const config = process.env.CODEX_HOME ? readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8') : '';
const key = process.env.ANTHROPIC_API_KEY ?? /^\\s*experimental_bearer_token\\s*=\\s*"([^"\\n]+)"/mu.exec(config)?.[1];
process.stdout.write(key === '${keyA}' ? 'a' : key === '${keyB}' ? 'b' : key === '${keyC}' ? 'c' : 'unexpected');
`,
  );
  const installations = (["claude", "codex"] as const).map((kindId) => ({
    kindId,
    installationId: `${kindId}-fixture`,
    executablePath,
    // Claude's launch contract declares a CLI floor; a placeholder version cannot be shown
    // to meet it, so this fixture reports a real Claude build for that kind.
    version: kindId === "claude" ? "2.1.305 (Claude Code)" : "fixture",
    observedAt: "2026-10-02T00:00:00.000Z",
  }));
  const backend = vault(),
    store = openRuntimeInstanceStore({
      userRoot,
      discover: () => installations,
      env: { PATH: process.env.PATH },
      resolveCredential: backend.port.resolve,
    });
  return {
    root,
    userRoot,
    installations,
    backend,
    store,
    service: runtimeInstanceCredentialService(store, backend.port),
  };
}
function create(kindId: string, instanceId = kindId, apiKey = keyA) {
  return {
    kind: "runtime-instance-create",
    instanceId,
    name: instanceId,
    kindId,
    installationId: `${kindId}-fixture`,
    providerId: "fixture-provider",
    models: ["one", "two"],
    defaultModel: "two",
    [kindId]: { baseUrl: "https://example.test/v1" },
    authMode: "api-key",
    apiKey,
  };
}
async function consume(f: ReturnType<typeof fixture>, instanceId: string) {
  const prepared = await f.store.prepareLaunch(instanceId, { cwd: f.root, prompt: "fixture" });
  assert.doesNotMatch(
    JSON.stringify({ args: prepared.args, definition: prepared.definition }),
    /fixture-provider-key-[abc]/u,
  );
  return execFileSync(prepared.executablePath, prepared.args, { env: prepared.env, encoding: "utf8" });
}

for (const kindId of ["claude", "codex"])
  test(`${kindId} replacement preserves metadata, removes the retired item and reaches a real fake-provider process`, async (t) => {
    const f = fixture(t);
    try {
      await f.service.command(create(kindId));
      assert.equal(await consume(f, kindId), "a");
      const before = f.store.read(kindId)!;
      const unchanged = await f.service.command({
        kind: "runtime-instance-update",
        instanceId: kindId,
        name: before.name,
      });
      assert.equal(unchanged.credentialChanged, undefined);
      assert.equal(await consume(f, kindId), "a");
      const receipt = await f.service.command({ kind: "runtime-instance-update", instanceId: kindId, apiKey: keyB });
      assert.equal(receipt.credentialChanged, true);
      assert.equal(await consume(f, kindId), "b");
      const after = f.store.read(kindId)!;
      assert.deepEqual({ ...after, auth: before.auth }, before);
      assert.notDeepEqual(after.auth, before.auth);
      assert.doesNotMatch(JSON.stringify(receipt), /fixture-provider-key-[abc]|credentialRef/u);
      assert.doesNotMatch(
        readFileSync(path.join(f.userRoot, "runtime-instances.json"), "utf8"),
        /fixture-provider-key-[abc]/u,
      );
      assert.equal(f.backend.secrets.size, 1);
      assert.equal(f.backend.removed.length, 1);
    } finally {
      removeTempRepository(f.root);
    }
  });

test("invalid keys, subscription mode, failed vault and rejected metadata preserve the prior credential", async (t) => {
  const f = fixture(t);
  try {
    await f.service.command(create("claude"));
    const before = f.store.read("claude"),
      bytes = readFileSync(path.join(f.userRoot, "runtime-instances.json"), "utf8");
    for (const apiKey of ["", "   ", "line\nline", "nul\u0000key", false, "x".repeat(1281)])
      await assert.rejects(f.service.command({ kind: "runtime-instance-update", instanceId: "claude", apiKey }), {
        code: "invalid_api_key",
      });
    await assert.rejects(
      f.service.command({
        kind: "runtime-instance-update",
        instanceId: "claude",
        defaultModel: "missing",
        apiKey: keyB,
      }),
      { code: "invalid_runtime_model" },
    );
    const failing = runtimeInstanceCredentialService(f.store, {
      ...f.backend.port,
      store: async () => {
        throw Object.assign(new Error("fixture vault unavailable"), { code: "runtime_credential_unavailable" });
      },
    });
    await assert.rejects(failing.command({ kind: "runtime-instance-update", instanceId: "claude", apiKey: keyB }), {
      code: "runtime_credential_unavailable",
    });
    const subscription = { ...create("codex", "subscription"), authMode: "subscription" };
    const { apiKey: _key, ...metadata } = subscription;
    await f.service.command(metadata);
    await assert.rejects(
      f.service.command({ kind: "runtime-instance-update", instanceId: "subscription", apiKey: keyB }),
      { code: "runtime_auth_mode_mismatch" },
    );
    assert.deepEqual(f.store.read("claude"), before);
    assert.ok(bytes.includes("credential:v1:"));
    assert.equal(await consume(f, "claude"), "a");
    assert.equal(f.backend.secrets.size, 1);
  } finally {
    removeTempRepository(f.root);
  }
});

test("daemon FIFO orders simultaneous replacements and metadata updates; shared references remain usable", async (t) => {
  const f = fixture(t);
  try {
    await f.service.command(create("claude"));
    const original = f.store.read("claude")!;
    f.store.create({
      ...original,
      instanceId: "other",
      name: "other",
      hostingCredentialRefsByRepo:
        original.auth.mode === "api-key" ? { "other-repo": { github: original.auth.credentialRef } } : undefined,
    });
    let entered!: () => void, release!: () => void;
    const storing = new Promise<void>((resolve) => {
        entered = resolve;
      }),
      blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
    const ordered = runtimeInstanceCredentialService(f.store, {
      ...f.backend.port,
      store: async (ref, secret) => {
        if (secret === keyB) {
          entered();
          await blocked;
        }
        await f.backend.port.store(ref, secret);
      },
    });
    const first = ordered.command({ kind: "runtime-instance-update", instanceId: "claude", apiKey: keyB });
    await storing;
    const metadata = ordered.command({ kind: "runtime-instance-update", instanceId: "claude", name: "edited" });
    const second = ordered.command({ kind: "runtime-instance-update", instanceId: "claude", apiKey: keyC });
    assert.equal(await consume(f, "claude"), "a");
    release();
    await Promise.all([first, metadata, second]);
    assert.equal(f.store.read("claude")?.name, "edited");
    assert.equal(await consume(f, "claude"), "c");
    assert.equal(await consume(f, "other"), "a");
    assert.equal(f.backend.secrets.size, 2);
    assert.equal(f.backend.removed.length, 1);
  } finally {
    removeTempRepository(f.root);
  }
});

test("native remove commands stay reference-scoped and bare remote credential endpoints are rejected", async () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const commands: unknown[] = [];
    await credentialPort(platform, async (command) => {
      commands.push(command);
      return "";
    }).remove("credential:v1:fixture-key");
    assert.equal(commands.length, 1);
    assert.doesNotMatch(JSON.stringify(commands), /fixture-provider-key-[abc]/u);
    assert.match(JSON.stringify(commands), platform === "win32" ? /EncodedCommand/u : /clear|delete-generic-password/u);
  }
  for (const endpoint of ["/tmp/fixture.sock", "tcp://127.0.0.1:9999", "tcp://[::1]:9999", "tcp://localhost:9999"])
    assert.doesNotThrow(() => assertRuntimeCredentialEndpoint(endpoint));
  for (const endpoint of ["tcp://example.test:9999", "tcp://192.0.2.1:9999", "tcp://127.evil.test:9999"])
    assert.throws(() => assertRuntimeCredentialEndpoint(endpoint), { code: "runtime_credential_transport_unsafe" });
});

test("a launch already resolving the old item finishes before replacement cleanup", async (t) => {
  const f = fixture(t);
  let entered!: () => void, release!: () => void;
  const resolving = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
  const store = openRuntimeInstanceStore({
    userRoot: f.userRoot,
    discover: () => f.installations,
    resolveCredential: async (reference) => {
      const secret = await f.backend.port.resolve(reference);
      if (secret === keyA) {
        entered();
        await blocked;
      }
      return await f.backend.port.resolve(reference);
    },
  });
  const service = runtimeInstanceCredentialService(store, f.backend.port);
  try {
    await service.command(create("claude"));
    const starting = service.prepareLaunch("claude", { cwd: f.root, prompt: "fixture" });
    await resolving;
    const replacing = service.command({ kind: "runtime-instance-update", instanceId: "claude", apiKey: keyB });
    assert.equal(f.backend.removed.length, 0);
    release();
    const prepared = await starting;
    await replacing;
    assert.equal(execFileSync(prepared.executablePath, prepared.args, { env: prepared.env, encoding: "utf8" }), "a");
    assert.equal(await consume(f, "claude"), "b");
  } finally {
    release();
    removeTempRepository(f.root);
  }
});

test("readback failure rolls back and retired-item cleanup failure reports successful replacement", async (t) => {
  const f = fixture(t);
  try {
    await f.service.command(create("claude"));
    const current = f.store.read("claude")!,
      reference = current.auth.mode === "api-key" ? current.auth.credentialRef : "";
    const unreadable = runtimeInstanceCredentialService(f.store, {
      ...f.backend.port,
      resolve: async (ref) => (ref === reference ? keyA : "mismatch"),
    });
    await assert.rejects(unreadable.command({ kind: "runtime-instance-update", instanceId: "claude", apiKey: keyB }), {
      code: "runtime_credential_unavailable",
    });
    assert.deepEqual(f.store.read("claude"), current);
    assert.deepEqual([...f.backend.secrets.values()], [keyA]);
    const retained = runtimeInstanceCredentialService(f.store, {
      ...f.backend.port,
      remove: async () => {
        throw new Error("fixture cleanup denied");
      },
    });
    const receipt = await retained.command({ kind: "runtime-instance-update", instanceId: "claude", apiKey: keyB });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.credentialCleanup, "retained");
    assert.doesNotMatch(JSON.stringify(receipt), /fixture-provider-key-[abc]|credentialRef/u);
    assert.equal(await consume(f, "claude"), "b");
  } finally {
    removeTempRepository(f.root);
  }
});

test("real CLI stdin and GUI registry IPC bridge replace through the same isolated daemon", async (t) => {
  const f = fixture(t),
    daemonId = "credential-cli-gui",
    endpoint = localUserDaemonEndpoint(f.userRoot, daemonId);
  const host = await openDaemonHost({
    daemonId,
    userRoot: f.userRoot,
    runtimeCredentialPort: f.backend.port,
    runtimeDiscover: () => f.installations,
    runtimeEnv: { PATH: process.env.PATH },
  });
  const transport = createUnixSocketTransportServer({
    daemonId,
    socketPath: endpoint,
    createProtocolServer: (authContext, emit) =>
      createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
  });
  await transport.start();
  const previous = {
    root: process.env.HARNESS_DAEMON_USER_ROOT,
    id: process.env.HARNESS_DAEMON_ID,
    endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
  };
  process.env.HARNESS_DAEMON_USER_ROOT = f.userRoot;
  process.env.HARNESS_DAEMON_ID = daemonId;
  delete process.env.HARNESS_DAEMON_ENDPOINT;
  try {
    const gui = createLocalGuiServiceBridge();
    const { kind: _kind, ...payload } = create("claude");
    const created = (await gui.invoke(
      "daemon.runtimeInstance.create",
      scopedRpcParams("daemon.runtimeInstance.create", payload),
    )) as Record<string, unknown>;
    assert.equal(created.ok, true, JSON.stringify(created));
    const cliArgs = [
      path.resolve("packages/cli/src/index.ts"),
      "runtime",
      "instance",
      "update",
      "claude",
      "--api-key-stdin",
      "--json",
    ];
    assert.doesNotMatch(JSON.stringify(cliArgs), /fixture-provider-key-[abc]/u);
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, cliArgs, {
        cwd: f.root,
        env: { ...process.env, HARNESS_DAEMON_USER_ROOT: f.userRoot, HARNESS_DAEMON_ID: daemonId },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 ? resolve(stdout) : reject(new Error(`fixture CLI exit ${code}: ${stdout} ${stderr}`)),
      );
      child.stdin.end(`${keyB}\n`);
    });
    const receipt = JSON.parse(output);
    assert.equal(receipt.credentialChanged, true);
    assert.doesNotMatch(output, /fixture-provider-key-[abc]/u);
    const updated = (await gui.invoke(
      "daemon.runtimeInstance.update",
      scopedRpcParams("daemon.runtimeInstance.update", { instanceId: "claude", apiKey: keyC }),
    )) as Record<string, unknown>;
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.doesNotMatch(JSON.stringify(updated), /fixture-provider-key-[abc]/u);
    const metadata = JSON.parse(readFileSync(path.join(f.userRoot, "runtime-instances.json"), "utf8"));
    assert.equal(await f.backend.port.resolve(metadata.instances[0].auth.credentialRef), keyC);
    assert.equal(metadata.instances[0].defaultModel, "two");
    assert.doesNotMatch(JSON.stringify(metadata), /fixture-provider-key-[abc]/u);
    assert.equal(await consume(f, "claude"), "c");
  } finally {
    await transport.stop();
    await host.close();
    for (const [name, value] of [
      ["HARNESS_DAEMON_USER_ROOT", previous.root],
      ["HARNESS_DAEMON_ID", previous.id],
      ["HARNESS_DAEMON_ENDPOINT", previous.endpoint],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    removeTempRepository(f.root);
  }
});

test("hosting ref rebinds through a live daemon are immediately visible to attached repository ports", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-live-hosting-rebind-")),
    userRoot = path.join(parent, "user"),
    rootDir = path.join(parent, "repo");
  const backend = vault();
  await backend.port.store("credential:v1:before", "fixture-before");
  await backend.port.store("credential:v1:after", "fixture-after");
  rosterRepo(rootDir, "repo-a");
  registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId: "repo-a", userRoot, createConvenienceLinks: false });
  let prepare: Parameters<typeof openRepoCell>[0]["prepareDaemonGitEnvironment"];
  const installation = {
    installationId: "codex-hosting",
    kindId: "codex",
    executablePath: "/fixture/codex",
    version: "1.0.0",
    observedAt: "2026-11-05T00:00:00.000Z",
  } as const;
  const host = await openDaemonHost({
    userRoot,
    daemonId: "hosting-rebind",
    runtimeCredentialPort: backend.port,
    runtimeDiscover: () => [installation],
    runtimeGithubToken: async () => null,
    openCell: async (input) => {
      prepare = input.prepareDaemonGitEnvironment;
      return openRepoCell(input);
    },
  });
  try {
    await host.attachmentsSettled();
    await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "shared",
        name: "Shared",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "subscription",
      },
      auth,
    );
    assert.ok(prepare, "a real attached cell retains the daemon's credential port");
    const bind = (repoId: string, credentialRef: string) =>
      host.runtimeInstance(
        "daemon.runtimeInstance.hostingCredential.set",
        { instanceId: "shared", repoId, provider: "github", credentialRef },
        auth,
      );
    await bind("repo-a", "credential:v1:before");
    assert.equal((await prepare("shared", "github", "repo-a"))?.GH_TOKEN, "fixture-before");
    await bind("repo-a", "credential:v1:after");
    assert.equal((await prepare("shared", "github", "repo-a"))?.GH_TOKEN, "fixture-after");
    assert.equal(await prepare("shared", "github", "repo-b"), null);
    await host.runtimeInstance(
      "daemon.runtimeInstance.hostingCredential.unset",
      { instanceId: "shared", repoId: "repo-a", provider: "github" },
      auth,
    );
    assert.equal(await prepare("shared", "github", "repo-a"), null);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

// Consolidated verbatim from packages/daemon/test/runtime-subscription-quota-rework.integration.test.ts
describe("runtime-subscription-quota-rework", () => {
  interface LoopbackStub {
    readonly baseUrl: string;
    readonly requests: Array<{
      readonly url: string;
      readonly headers: Record<string, string | string[] | undefined>;
    }>;
    close(): Promise<void>;
  }

  async function startLoopback(
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  ): Promise<LoopbackStub> {
    const requests: LoopbackStub["requests"] = [];
    const server: Server = createServer((req, res) => {
      requests.push({ url: req.url ?? "/", headers: req.headers });
      void handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
      baseUrl: `http://127.0.0.1:${address.port}`,
      requests,
      close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
    };
  }

  function pinnedFetch(server: LoopbackStub, requestedUrls: string[]): typeof fetch {
    return (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(raw);
      const parsed = new URL(raw);
      return fetch(`${server.baseUrl}${parsed.pathname}${parsed.search}`, init);
    };
  }

  function witness(
    kindId: RuntimeInstallationWitness["kindId"],
    executablePath: string,
    version: string,
  ): RuntimeInstallationWitness {
    return {
      installationId: `${kindId}-install`,
      kindId,
      executablePath,
      version,
      observedAt: "2026-11-21T00:00:00.000Z",
    };
  }

  test("QUOTA-09 & QUOTA-16: Codex app-server stages ephemeral CODEX_HOME (zero auth.json mutation) and authoritative recovery of 7d shortens block to 5h for immediate re-entry", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-quota-09-16-codex-")),
      userRoot = path.join(root, "user"),
      bin = path.join(root, "bin"),
      modeFile = path.join(root, "mode.txt"),
      stagedDirLog = path.join(root, "staged-dirs.jsonl"),
      reset5h = "2026-11-21T15:00:00.000Z",
      reset7d = "2026-11-28T00:00:00.000Z";
    mkdirSync(bin, { recursive: true });
    writeFileSync(modeFile, "expired");
    let refreshConsumed = false;
    const server = await startLoopback((req, res) => {
      if (req.method === "POST" && req.url === "/oauth/token") {
        res.writeHead(refreshConsumed ? 401 : 200);
        refreshConsumed = true;
      } else {
        res.writeHead(401);
      }
      res.end();
    });
    const codexBin = writeProviderExecutable(
      path.join(bin, "codex"),
      `
      const fs = require("node:fs");
      const path = require("node:path");
      const readline = require("node:readline");
      const args = process.argv.slice(2);
      const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
      if (args[0] === "login" && args[1] === "status") {
        console.log("Logged in");
        process.exit(0);
      }
      if (args[0] === "app-server") {
        const rl = readline.createInterface({ input: process.stdin });
        rl.on("line", async (line) => {
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "codex-stub" } } }));
          } else if (msg.method === "model/list") {
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [{ model: "gpt-6-sol", isDefault: true }], nextCursor: null } }));
          } else if (msg.method === "account/rateLimits/read") {
            const codexHome = process.env.CODEX_HOME ?? path.join(process.env.HOME ?? "", ".codex");
            const authPath = path.join(codexHome, "auth.json");
            const existing = fs.existsSync(authPath) ? JSON.parse(fs.readFileSync(authPath, "utf8")) : null;
            if (!existing || existing.tokens?.access_token !== "codex-real-unmutated-token") {
              process.exit(41);
            }
            if (mode === "expired") {
              if (existing.tokens.refresh_token) {
                await fetch(${JSON.stringify(server.baseUrl + "/oauth/token")}, {
                  method: "POST", body: existing.tokens.refresh_token
                });
              }
              console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "expired" } }));
              return;
            }
            fs.writeFileSync(authPath, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "MUTATED-BY-APP-SERVER" } }));
            fs.appendFileSync(${JSON.stringify(stagedDirLog)}, JSON.stringify({ home: process.env.HOME, codexHome }) + "\\n");
            console.log(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                rateLimits: {
                  planType: "plus",
                  primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: ${JSON.stringify(reset5h)} },
                  secondary: {
                    usedPercent: mode === "both-zero" ? 100 : 40,
                    windowDurationMins: 10080,
                    resetsAt: ${JSON.stringify(reset7d)}
                  }
                }
              }
            }));
          }
        });
        return;
      }
      process.exit(2);
    `,
    );
    try {
      let clock = "2026-11-21T10:00:00.000Z";
      const health = openRuntimeProviderHealthStore(userRoot);
      const store = openRuntimeInstanceStore({
        userRoot,
        platform: "darwin",
        env: { PATH: bin, HOME: path.join(root, "operator-home") },
        discover: () => [witness("codex", codexBin, "0.165.0")],
        providerHealth: health,
        now: () => clock,
        quotaFetch: pinnedFetch(server, []),
      });
      store.command({
        kind: "runtime-instance-create",
        instanceId: "codex-isolated",
        name: "Codex Isolated",
        kindId: "codex",
        installationId: "codex-install",
        providerId: "openai",
        models: ["gpt-6-sol"],
        authMode: "subscription",
        credentialSource: "instance",
        isolationState: "enforced",
      });
      const realCodexHome = path.join(userRoot, "runtime-instances", "codex-isolated", "home", ".codex");
      const realAuthPath = path.join(realCodexHome, "auth.json");
      const originalAuthBody = JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "codex-real-unmutated-token", refresh_token: "codex-refresh-v1" },
      });
      writeFileSync(realAuthPath, originalAuthBody, { mode: 0o600 });
      const statBefore = statSync(realAuthPath);

      const expired = await store.command({ kind: "runtime-instance-show", instanceId: "codex-isolated", probe: true });
      const expiredInstance = expired.instance as {
        readonly quota?: unknown;
        readonly authReadiness: { readonly status: string };
      };
      assert.equal(refreshConsumed, false, "background probing consumed the issuer's one-time refresh token");
      assert.equal(expiredInstance.quota, undefined);
      assert.equal(expiredInstance.authReadiness.status, "ready");

      // 1. Both 5h and 7d are exhausted -> quotaExhaustedUntil is the later 7d reset.
      writeFileSync(modeFile, "both-zero");
      await store.command({ kind: "runtime-instance-show", instanceId: "codex-isolated", probe: true });
      assert.equal(health.get("codex-isolated").quotaExhaustedUntil, reset7d);

      // QUOTA-16: Real auth.json contents, mtime, and inode stayed completely untouched despite app-server write!
      assert.equal(readFileSync(realAuthPath, "utf8"), originalAuthBody);
      const statAfter1 = statSync(realAuthPath);
      assert.equal(statAfter1.mtimeMs, statBefore.mtimeMs);
      assert.equal(statAfter1.ino, statBefore.ino);

      // Also add an independent transport 503 cooldown (12:00) to confirm it is preserved independently.
      health.recordFailure({
        instanceId: "codex-isolated",
        reason: "HTTP 503",
        occurredAt: "2026-11-21T10:05:00.000Z",
        cooldownBaseSeconds: 7200,
      });
      assert.equal(health.get("codex-isolated").cooldownUntil, "2026-11-21T12:05:00.000Z");

      // 2. QUOTA-09: Full authoritative probe reports 7d recovered (60% remaining) while 5h is still 0% (15:00).
      //    quotaExhaustedUntil MUST shorten to 15:00 while preserving transport cooldownUntil (12:05)!
      clock = "2026-11-21T10:10:00.000Z";
      writeFileSync(modeFile, "7d-recovered");
      await store.command({ kind: "runtime-instance-show", instanceId: "codex-isolated", probe: true });
      assert.equal(health.get("codex-isolated").quotaExhaustedUntil, reset5h);
      assert.equal(health.get("codex-isolated").cooldownUntil, "2026-11-21T12:05:00.000Z");
      assert.equal(health.get("codex-isolated").reason, "HTTP 503");

      // Before 15:00 -> still excluded; at 15:01 (right after 5h reset, long before old 7d reset!) -> IMMEDIATELY re-admitted!
      assert.throws(
        () =>
          resolveRuntimeInstanceCandidates({
            agent: null,
            sessions: [],
            allowedInstanceIds: ["codex-isolated"],
            instances: store.listPublic(),
            health: health.list(),
            now: "2026-11-21T14:59:00.000Z",
            runtimeKind: "codex",
          }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime_model_not_ready",
      );
      assert.deepEqual(
        resolveRuntimeInstanceCandidates({
          agent: null,
          sessions: [],
          allowedInstanceIds: ["codex-isolated"],
          instances: store.listPublic(),
          health: health.list(),
          now: "2026-11-21T15:01:00.000Z",
          runtimeKind: "codex",
        }),
        ["codex-isolated"],
      );

      // Verify all staged ephemeral directories were distinct from realCodexHome and cleaned up in finally.
      const stagedRuns = readFileSync(stagedDirLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { readonly home: string; readonly codexHome: string });
      assert.equal(stagedRuns.length, 2);
      for (const run of stagedRuns) {
        assert.notEqual(run.codexHome, realCodexHome);
        assert.equal(existsSync(run.home), false, `ephemeral Codex probe home was not cleaned up: ${run.home}`);
      }
      const statAfter2 = statSync(realAuthPath);
      assert.equal(readFileSync(realAuthPath, "utf8"), originalAuthBody);
      assert.equal(statAfter2.mtimeMs, statBefore.mtimeMs);
      assert.equal(statAfter2.ino, statBefore.ino);
    } finally {
      await server.close();
      removeTempRepository(root);
    }
  });

  test("QUOTA-18: External account switch outside Harness never inherits old account 7d exhaustion (Claude file swap & Copilot gh token swap)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-quota-18-switch-")),
      userRoot = path.join(root, "user"),
      bin = path.join(root, "bin"),
      claudeDir = path.join(root, "claude-config"),
      requestedUrls: string[] = [];
    mkdirSync(bin, { recursive: true });
    mkdirSync(claudeDir, { recursive: true, mode: 0o700 });

    let claudeResponseMode: "account-a-7d-zero" | "partial-5h-healthy" = "account-a-7d-zero";
    let copilotMode: "account-a-exhausted" | "account-b-partial-healthy" | "mid-probe-swap" = "account-a-exhausted";
    let copilotGhToken = "gho_copilot_account_a_111111111";
    let releaseMidProbe: (() => void) | null = null;
    let midProbeStarted: (() => void) | null = null;
    const midProbeStartedPromise = new Promise<void>((resolve) => {
      midProbeStarted = resolve;
    });

    const server = await startLoopback(async (req, res) => {
      if (req.url === "/api/oauth/usage") {
        res.writeHead(200, { "content-type": "application/json" });
        if (claudeResponseMode === "account-a-7d-zero") {
          res.end(
            JSON.stringify({
              five_hour: { utilization: 25, resets_at: "2026-11-21T15:00:00.000Z" },
              seven_day: { utilization: 100, resets_at: "2026-11-28T00:00:00.000Z" },
            }),
          );
        } else {
          // Partial response containing ONLY healthy 5h (7d omitted).
          res.end(
            JSON.stringify({
              five_hour: { utilization: 10, resets_at: "2026-11-21T15:00:00.000Z" },
            }),
          );
        }
        return;
      }
      if (req.url === "/copilot_internal/user") {
        if (copilotMode === "mid-probe-swap") {
          midProbeStarted?.();
          await new Promise<void>((resolve) => {
            releaseMidProbe = resolve;
          });
        }
        res.writeHead(200, { "content-type": "application/json" });
        if (copilotMode === "account-a-exhausted" || copilotMode === "mid-probe-swap") {
          res.end(
            JSON.stringify({
              copilot_plan: "individual_pro",
              quota_reset_date_utc: "2026-12-01T00:00:00.000Z",
              quota_snapshots: {
                premium_interactions: { percent_remaining: 0, remaining: 0, entitlement: 300, unlimited: false },
                chat: { percent_remaining: 100, unlimited: true },
              },
            }),
          );
        } else {
          // Account B returns only healthy chat window (omitting premium_interactions).
          res.end(
            JSON.stringify({
              copilot_plan: "individual_pro",
              quota_reset_date_utc: "2026-12-01T00:00:00.000Z",
              quota_snapshots: {
                chat: { percent_remaining: 100, unlimited: true },
              },
            }),
          );
        }
        return;
      }
      if (req.url === "/user") {
        const id = req.headers.authorization === "token gho_copilot_account_a_111111111" ? 101 : 102;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const claudeBin = writeProviderExecutable(
      path.join(bin, "claude"),
      `
      const args = process.argv.slice(2);
      if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
      if (args.includes("--print")) {
        console.log(JSON.stringify({ type: "control_response", response: { request_id: "models", subtype: "success", response: { models: [{ value: "claude-opus-5-5" }] } } }));
        process.exit(0);
      }
      process.exit(0);
    `,
    );
    const copilotBin = writeProviderExecutable(path.join(bin, "copilot"), `console.log("copilot 1.0.0");\n`);

    try {
      const health = openRuntimeProviderHealthStore(userRoot);
      const store = openRuntimeInstanceStore({
        userRoot,
        platform: "darwin",
        env: { PATH: bin, HOME: path.join(root, "home"), CLAUDE_CONFIG_DIR: claudeDir },
        discover: () => [witness("claude", claudeBin, "2.1.300"), witness("copilot", copilotBin, "1.0.0")],
        providerHealth: health,
        resolveGithubToken: async () => copilotGhToken,
        now: () => "2026-11-21T10:00:00.000Z",
        quotaFetch: pinnedFetch(server, requestedUrls),
      });

      // --- Part A: Claude external credential switch ---
      writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accountUuid: "account-a", accessToken: "sk-ant-oat01-account-a-token" } }),
        { mode: 0o600 },
      );
      store.command({
        kind: "runtime-instance-create",
        instanceId: "claude-ext-switch",
        name: "Claude Ext Switch",
        kindId: "claude",
        installationId: "claude-install",
        providerId: "anthropic",
        models: ["claude-opus-5-5"],
        authMode: "subscription",
        credentialSource: "operator",
        isolationState: "operator-environment",
      });

      // 1. Account A probed with 7d=0 -> persisted and blocks health until Nov 28.
      await store.command({ kind: "runtime-instance-show", instanceId: "claude-ext-switch", probe: true });
      assert.equal(health.get("claude-ext-switch").quotaExhaustedUntil, "2026-11-28T00:00:00.000Z");

      // 2. SAME account receives partial 5h-only healthy response -> MUST still preserve Account A's 7d=0!
      claudeResponseMode = "partial-5h-healthy";
      writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: { accountUuid: "account-a", accessToken: "sk-ant-oat01-account-a-refreshed" },
        }),
      );
      const sameAccountPartial = await store.command({
        kind: "runtime-instance-show",
        instanceId: "claude-ext-switch",
        probe: true,
      });
      const sameQuota = (sameAccountPartial.instance as Record<string, unknown>).quota as {
        readonly windows: ReadonlyArray<{ readonly id: string; readonly remainingFraction: number }>;
      };
      assert.equal(
        sameQuota.windows.some((w) => w.id === "seven_day" && w.remainingFraction === 0),
        true,
      );
      assert.equal(health.get("claude-ext-switch").quotaExhaustedUntil, "2026-11-28T00:00:00.000Z");

      // 3. Operator switches to Account B OUTSIDE Harness (no login terminal, no instance update),
      //    then runs explicit probe returning partial 5h-only healthy response -> MUST NOT inherit Account A's 7d=0!
      writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accountUuid: "account-b", accessToken: "sk-ant-oat01-account-b-token" } }),
        { mode: 0o600 },
      );
      const switchedAccountPartial = await store.command({
        kind: "runtime-instance-show",
        instanceId: "claude-ext-switch",
        probe: true,
      });
      const switchedQuota = (switchedAccountPartial.instance as Record<string, unknown>).quota as {
        readonly windows: ReadonlyArray<{ readonly id: string; readonly remainingFraction: number }>;
      };
      assert.deepEqual(
        switchedQuota.windows.map((w) => w.id),
        ["five_hour"],
      );
      assert.equal(health.get("claude-ext-switch").quotaExhaustedUntil, null);
      // Internal fingerprint MUST NEVER leak onto public DTO!
      assert.equal("quotaAccountFingerprint" in (switchedAccountPartial.instance as Record<string, unknown>), false);

      const writeOpaqueClaudeCredentials = (accessToken: string) =>
        writeFileSync(path.join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken } }));
      const probeClaude = () =>
        store.command({ kind: "runtime-instance-show", instanceId: "claude-ext-switch", probe: true });
      const opaqueTokenA = "sk-ant-oat01-opaque-account-a";
      writeOpaqueClaudeCredentials(opaqueTokenA);
      claudeResponseMode = "account-a-7d-zero";
      await probeClaude();
      const claudeWeeklyReset = "2026-11-28T00:00:00.000Z";
      assert.equal(health.get("claude-ext-switch").quotaExhaustedUntil, claudeWeeklyReset);

      claudeResponseMode = "partial-5h-healthy";
      const opaqueSame = await probeClaude();
      const opaqueSameQuota = (opaqueSame.instance as Record<string, unknown>).quota as typeof sameQuota;
      assert.deepEqual(
        opaqueSameQuota.windows.map((w) => w.id),
        ["five_hour", "seven_day"],
      );
      assert.equal(health.get("claude-ext-switch").quotaExhaustedUntil, claudeWeeklyReset);

      writeOpaqueClaudeCredentials("sk-ant-oat01-opaque-account-b");
      const opaqueSwitched = await probeClaude();
      const opaqueSwitchedQuota = (opaqueSwitched.instance as Record<string, unknown>).quota as typeof sameQuota;
      assert.deepEqual(
        opaqueSwitchedQuota.windows.map((w) => w.id),
        ["five_hour"],
        "opaque token B inherited token A's weekly window",
      );
      assert.equal(health.get("claude-ext-switch").quotaExhaustedUntil, null);
      assert.equal("quotaAccountFingerprint" in (opaqueSwitched.instance as Record<string, unknown>), false);

      // --- Part B: Copilot gh resolver token switch (between probes & mid-probe!) ---
      store.command({
        kind: "runtime-instance-create",
        instanceId: "copilot-gh-switch",
        name: "Copilot GH Switch",
        kindId: "copilot",
        installationId: "copilot-install",
        providerId: "github",
        models: ["gpt-5"],
        authMode: "subscription",
        credentialSource: "operator",
        isolationState: "operator-environment",
      });

      // 1. Copilot Account A (via gh token resolver) is exhausted until Dec 1.
      await store.command({ kind: "runtime-instance-show", instanceId: "copilot-gh-switch", probe: true });
      assert.equal(health.get("copilot-gh-switch").quotaExhaustedUntil, "2026-12-01T00:00:00.000Z");

      // 2. External `gh auth login` swaps resolved token to Account B -> partial healthy response MUST NOT inherit Account A's exhaustion!
      copilotGhToken = "gho_copilot_account_b_222222222";
      copilotMode = "account-b-partial-healthy";
      const copilotB = await store.command({
        kind: "runtime-instance-show",
        instanceId: "copilot-gh-switch",
        probe: true,
      });
      const copilotBQuota = (copilotB.instance as Record<string, unknown>).quota as {
        readonly windows: ReadonlyArray<{ readonly id: string }>;
      };
      assert.deepEqual(
        copilotBQuota.windows.map((w) => w.id),
        ["chat"],
      );
      assert.equal(health.get("copilot-gh-switch").quotaExhaustedUntil, null);

      // 3. Mid-probe `gh` token swap MUST be fenced out by currentProbeCommit (`runtime_instance_probe_stale`)!
      copilotMode = "mid-probe-swap";
      const inFlight = store.authStatus("copilot-gh-switch");
      await midProbeStartedPromise;
      copilotGhToken = "gho_copilot_account_c_333333333";
      releaseMidProbe?.();
      await assert.rejects(
        inFlight,
        (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime_instance_probe_stale",
      );
      assert.equal(health.get("copilot-gh-switch").quotaExhaustedUntil, null);
    } finally {
      await server.close();
      removeTempRepository(root);
    }
  });

  test("QUOTA-19: Copilot CLI native plaintext OAuth tokens in config.json honor account ownership and fail closed on mismatch/ambiguity", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-quota-19-copilot-config-")),
      userRoot = path.join(root, "user"),
      bin = path.join(root, "bin"),
      requestedUrls: string[] = [];
    mkdirSync(bin, { recursive: true });
    const server = await startLoopback((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          copilot_plan: "individual_pro",
          quota_reset_date_utc: "2026-12-01T00:00:00.000Z",
          quota_snapshots: {
            premium_interactions: { percent_remaining: 62, remaining: 186, entitlement: 300, unlimited: false },
          },
        }),
      );
    });
    const copilotBin = writeProviderExecutable(path.join(bin, "copilot"), `console.log("copilot 1.0.0");\n`);
    const createPayload = {
      kind: "runtime-instance-create",
      kindId: "copilot",
      installationId: "copilot-install",
      providerId: "github",
      models: ["gpt-5"],
      authMode: "subscription",
      credentialSource: "operator",
      isolationState: "operator-environment",
    };

    try {
      // 1. Positive: config.json ONLY (no env token, no gh token, no hosts.json, no apps.json).
      //    Active user `bob` selects `https://github.com:bob` token even when `alice` is also listed.
      const positiveHome = path.join(root, "copilot-config-only-positive");
      mkdirSync(positiveHome, { recursive: true, mode: 0o700 });
      writeFileSync(
        path.join(positiveHome, "config.json"),
        JSON.stringify({
          last_logged_in_user: { host: "https://github.com", login: "bob" },
          logged_in_users: [
            { host: "https://github.com", login: "alice" },
            { host: "https://github.com", login: "bob" },
          ],
          copilot_tokens: {
            "https://github.com:alice": "gho_config_alice_token_111",
            "https://github.com:bob": "gho_config_bob_token_222",
          },
        }),
        { mode: 0o600 },
      );
      const storePos = openRuntimeInstanceStore({
        userRoot: path.join(userRoot, "pos"),
        platform: "linux",
        env: { PATH: bin, HOME: path.join(root, "empty-home"), COPILOT_HOME: positiveHome },
        discover: () => [witness("copilot", copilotBin, "1.0.0")],
        resolveGithubToken: async () => null,
        now: () => "2026-11-21T10:00:00.000Z",
        quotaFetch: pinnedFetch(server, requestedUrls),
      });
      storePos.command({ ...createPayload, instanceId: "copilot-cfg-pos", name: "Copilot Config Positive" });
      const posRes = await storePos.command({
        kind: "runtime-instance-show",
        instanceId: "copilot-cfg-pos",
        probe: true,
      });
      assert.equal(requestedUrls.at(-1), "https://api.github.com/copilot_internal/user");
      assert.equal(server.requests.at(-1)?.headers.authorization, "token gho_config_bob_token_222");
      const posQuota = (posRes.instance as Record<string, unknown>).quota as {
        readonly plan: string | null;
        readonly windows: ReadonlyArray<{ readonly remainingFraction: number }>;
      };
      assert.equal(posQuota.plan, "individual_pro");
      assert.equal(posQuota.windows[0]?.remainingFraction, 0.62);
      assert.doesNotMatch(JSON.stringify(posRes), /gho_config_bob_token_222|gho_config_alice_token_111/u);

      // 2. Negative (mismatched account): active user `charlie` has no token in config.json -> fail closed!
      const mismatchHome = path.join(root, "copilot-config-mismatch");
      mkdirSync(mismatchHome, { recursive: true, mode: 0o700 });
      writeFileSync(
        path.join(mismatchHome, "config.json"),
        JSON.stringify({
          last_logged_in_user: { host: "https://github.com", login: "charlie" },
          copilot_tokens: {
            "https://github.com:alice": "gho_config_alice_token_111",
            "https://github.com:bob": "gho_config_bob_token_222",
          },
        }),
        { mode: 0o600 },
      );
      const reqsBeforeMismatch = requestedUrls.length;
      const storeMismatch = openRuntimeInstanceStore({
        userRoot: path.join(userRoot, "mismatch"),
        platform: "linux",
        env: { PATH: bin, HOME: path.join(root, "empty-home"), COPILOT_HOME: mismatchHome },
        discover: () => [witness("copilot", copilotBin, "1.0.0")],
        resolveGithubToken: async () => null,
        now: () => "2026-11-21T10:00:00.000Z",
        quotaFetch: pinnedFetch(server, requestedUrls),
      });
      storeMismatch.command({ ...createPayload, instanceId: "copilot-cfg-mismatch", name: "Copilot Config Mismatch" });
      const mismatchRes = await storeMismatch.command({
        kind: "runtime-instance-show",
        instanceId: "copilot-cfg-mismatch",
        probe: true,
      });
      assert.equal((mismatchRes.instance as Record<string, unknown>).quota, undefined);
      assert.equal(requestedUrls.length, reqsBeforeMismatch);

      // 3. Negative (ambiguous multi-user without active user): fail closed!
      const ambiguousHome = path.join(root, "copilot-config-ambiguous");
      mkdirSync(ambiguousHome, { recursive: true, mode: 0o700 });
      writeFileSync(
        path.join(ambiguousHome, "config.json"),
        JSON.stringify({
          copilot_tokens: {
            "https://github.com:alice": "gho_config_alice_token_111",
            "https://github.com:bob": "gho_config_bob_token_222",
          },
        }),
        { mode: 0o600 },
      );
      const storeAmbiguous = openRuntimeInstanceStore({
        userRoot: path.join(userRoot, "ambiguous"),
        platform: "linux",
        env: { PATH: bin, HOME: path.join(root, "empty-home"), COPILOT_HOME: ambiguousHome },
        discover: () => [witness("copilot", copilotBin, "1.0.0")],
        resolveGithubToken: async () => null,
        now: () => "2026-11-21T10:00:00.000Z",
        quotaFetch: pinnedFetch(server, requestedUrls),
      });
      storeAmbiguous.command({ ...createPayload, instanceId: "copilot-cfg-ambig", name: "Copilot Config Ambiguous" });
      const ambigRes = await storeAmbiguous.command({
        kind: "runtime-instance-show",
        instanceId: "copilot-cfg-ambig",
        probe: true,
      });
      assert.equal((ambigRes.instance as Record<string, unknown>).quota, undefined);
      assert.equal(requestedUrls.length, reqsBeforeMismatch);
    } finally {
      await server.close();
      removeTempRepository(root);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/runtime-spawn-provider-ingress-acp.integration.test.ts
describe("runtime-spawn-provider-ingress-acp", () => {
  const repoId = "runtime-acp-ingress",
    uid = process.getuid?.() ?? 0,
    auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: {
        ownerUid: uid,
        source: "unix-socket-filesystem-owner-boundary",
      },
    } as const;

  async function withAcpDaemon(
    runtimeEnv: NodeJS.ProcessEnv,
    body: (input: {
      readonly host: Awaited<ReturnType<typeof openDaemonHost>>;
      readonly root: string;
      readonly capture: string;
      readonly executablePath: string;
    }) => Promise<void>,
  ): Promise<void> {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-acp-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      fakeHome = path.join(parent, "home"),
      capture = path.join(parent, "acp-capture.jsonl"),
      executablePath = writeAcpProviderStub(path.join(parent, "devin-stub"), capture);
    mkdirSync(path.join(fakeHome, ".local/share/devin"), { recursive: true });
    writeFileSync(
      path.join(fakeHome, ".local/share/devin/credentials.toml"),
      'windsurf_api_key = "test-subscription-key"\n',
    );
    writeFileSync(capture, "");
    initIngressRepo(root, uid);
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    const installation = {
        installationId: "installation-devin",
        kindId: "devin" as const,
        executablePath,
        version: "3000.10.21",
        observedAt: "2026-09-15T00:00:00.000Z",
      },
      host = await openDaemonHost({
        daemonId: "runtime-acp-ingress",
        userRoot,
        runtimeDiscover: () => [installation],
        runtimeEnv: { ...runtimeEnv, HOME: fakeHome },
      });
    await host.attachmentsSettled();
    try {
      await registerFixtureRuntimeInstance(host, repoId, auth, {
        instanceId: "devin-provider",
        name: "devin provider",
        kindId: "devin",
        installationId: "installation-devin",
        providerId: "devin",
        models: ["swe", "exit-before-session"],
        permissionMode: "bypass",
        authMode: "subscription",
      });
      await body({ host, root, capture, executablePath });
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  }

  async function spawnSettled(
    host: Awaited<ReturnType<typeof openDaemonHost>>,
    root: string,
    payload: { readonly prompt: string; readonly model?: string; readonly dispatchKey: string },
  ) {
    const receipt = await rpc(host, auth, "repo.agentRuntime.spawn", {
      repo: { repoId },
      payload: {
        runtimeInstanceId: "devin-provider",
        cwd: { scope: "repo-root" },
        taskId: null,
        ...payload,
      },
    });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const read = await eventuallyValue(async () => {
        const value = await rpc(host, auth, "repo.agentRuntime.sessions.read", {
          repo: { repoId },
          payload: { runtimeSessionId: receipt.runtimeSessionId },
        });
        return (value.session as { activity?: { outcome?: unknown } } | undefined)?.activity?.outcome ? value : null;
      }),
      records = await eventuallyValue(() => {
        const lines = readDispatchStream(root, String(receipt.dispatchId))?.records ?? [];
        return lines.some((record) => record.kind === "attempt_outcome") ? lines : null;
      });
    // Local terminal evidence is readable before canonical publication finishes.
    // Settlement assertions must wait for the canonical event itself.
    const reader = makeTaskEventReader({ repoId, rootDir: root }),
      readOutcome = () =>
        reader
          .read()
          .events.find(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === receipt.runtimeSessionId,
          ) ?? null,
      outcome = await eventuallyValue(readOutcome);
    assert.equal(outcome.type, "runtime_session_outcome_observed");
    if (outcome.type === "runtime_session_outcome_observed") {
      assert.equal(outcome.payload.outcome, (read.session as { activity: { outcome: unknown } }).activity.outcome);
      assert.equal(outcome.payload.exitCode, (read.session as { activity: { exitCode: unknown } }).activity.exitCode);
      assert.equal(
        outcome.payload.resultRef,
        (read.session as { activity: { resultRef: unknown } }).activity.resultRef,
      );
    }
    return { receipt, read, records, outcome };
  }

  function streamOrder(records: readonly Record<string, unknown>[]): string[] {
    return records.flatMap((record) =>
      record.kind === "provider_event"
        ? [String((record.event as Record<string, unknown>).type)]
        : record.kind === "process_exit" || record.kind === "attempt_outcome"
          ? [String(record.kind)]
          : [],
    );
  }

  test("daemon ingress drives an ACP provider through the worker host", { timeout: 300_000 }, async () => {
    await withAcpDaemon(process.env, async ({ host, root, capture }) => {
      const { receipt, read, outcome } = await spawnSettled(host, root, {
        prompt: "do work",
        dispatchKey: "devin-acp-ingress",
      });
      assert.equal((read.session as Record<string, unknown>).providerSessionId, "devin-acp-session");
      assert.equal(
        (read.session as { activity: { outcome: unknown; exitCode: unknown } }).activity.outcome,
        "succeeded",
      );
      assert.equal((read.session as { activity: { exitCode: unknown } }).activity.exitCode, 0);
      assert.equal((read.result as Record<string, unknown>).text, "devin live content");
      const stream = await eventuallyValue(() => {
        const content = JSON.stringify(readDispatchStream(root, String(receipt.dispatchId)));
        return content.includes('"acp.result"') ? content : null;
      });
      assert.match(stream, /"type":"acp\.session"/u);
      assert.match(stream, /"models":\["swe-2-medium","swe-2-high"\]/u);
      assert.match(stream, /"currentModelId":"swe-2-medium"/u);
      assert.match(stream, /"sessionUpdate":"tool_call"/u);
      assert.match(stream, /"stopReason":"end_turn"/u);
      assert.equal(outcome.type, "runtime_session_outcome_observed");
      const captured = readFileSync(capture, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      // The ACP host supplied the subscription credential and applied the bypass mode.
      assert.deepEqual(
        captured.find((entry) => entry.apiKey !== undefined),
        {
          apiKey: "test-subscription-key",
          methodId: "devin-browser",
        },
      );
      assert.deepEqual(
        captured.find((entry) => entry.mode !== undefined),
        { mode: "bypass" },
      );
    });
  });

  test("an ACP provider that exits 0 before its turn completes settles as failed", { timeout: 300_000 }, async () => {
    await withAcpDaemon(process.env, async ({ host, root }) => {
      const beforeSession = await spawnSettled(host, root, {
        prompt: "do work",
        model: "exit-before-session",
        dispatchKey: "devin-acp-exit-before-session",
      });
      assert.equal((beforeSession.read.session as Record<string, unknown>).providerSessionId, null);
      assert.deepEqual(
        (beforeSession.read.session as { activity: Record<string, unknown> }).activity.outcome,
        "failed",
      );
      assert.deepEqual(streamOrder(beforeSession.records), ["acp.error", "process_exit", "attempt_outcome"]);
      assert.equal(beforeSession.records.find((record) => record.kind === "process_exit")?.exitCode, 0);
      assert.equal(
        beforeSession.records.find((record) => record.kind === "attempt_outcome")?.classification,
        "provider_fault",
      );

      const midPrompt = await spawnSettled(host, root, {
        prompt: "exit-mid-prompt",
        dispatchKey: "devin-acp-exit-mid-prompt",
      });
      assert.equal((midPrompt.read.session as Record<string, unknown>).providerSessionId, "devin-acp-session");
      assert.deepEqual((midPrompt.read.session as { activity: Record<string, unknown> }).activity.outcome, "failed");
      assert.deepEqual(streamOrder(midPrompt.records), [
        "acp.session",
        "acp.mode",
        "acp.update",
        "acp.error",
        "process_exit",
        "attempt_outcome",
      ]);
      assert.equal(midPrompt.records.find((record) => record.kind === "attempt_outcome")?.classification, "gate_red");
    });
  });

  test(
    "the worker host does not bind the ACP provider to the editor host the daemon inherited",
    { timeout: 300_000 },
    async () => {
      // A daemon started from a Windsurf terminal inherits WINDSURF_EXT_HOST_PID; once that editor process
      // is gone, devin's ACP server exits 0 before answering session/new.
      const editorHostPid = spawnSync(process.execPath, ["-e", ""]).pid;
      await withAcpDaemon({ ...process.env, WINDSURF_EXT_HOST_PID: String(editorHostPid) }, async ({ host, root }) => {
        const { read, records } = await spawnSettled(host, root, {
          prompt: "do work",
          dispatchKey: "devin-acp-editor-host",
        });
        assert.equal((read.session as Record<string, unknown>).providerSessionId, "devin-acp-session");
        assert.equal((read.session as { activity: Record<string, unknown> }).activity.outcome, "succeeded");
        assert.equal((read.result as Record<string, unknown>).text, "devin live content");
        assert.equal(streamOrder(records).at(-3), "acp.result");
      });
    },
  );

  test(
    "a registered ACP executable removed before spawn reports its failure before process exit",
    { timeout: 300_000 },
    async () => {
      await withAcpDaemon(process.env, async ({ host, root, executablePath }) => {
        rmSync(executablePath);
        const { read, records } = await spawnSettled(host, root, {
          prompt: "do work",
          dispatchKey: "devin-acp-missing-executable",
        });
        assert.equal((read.session as { activity: { outcome: unknown } }).activity.outcome, "failed");
        assert.deepEqual(streamOrder(records), ["acp.error", "process_exit", "attempt_outcome"]);
        assert.equal(records.find((record) => record.kind === "process_exit")?.exitCode, null);
        assert.equal(records.find((record) => record.kind === "attempt_outcome")?.classification, "provider_fault");
      });
    },
  );
});

// Consolidated verbatim from packages/daemon/test/runtime-auth-ingress.integration.test.ts
describe("runtime-auth-ingress", () => {
  // The provider stub models an interactive CLI: `login` prompts on the terminal, waits for the
  // person to type a token, and only then writes credentials into the isolated CODEX_HOME; the
  // readiness probe checks login status and performs a minimal provider request from that same
  // state root. No credential ever exists outside the stub's prompted flow and isolated state root.
  const stubBody = `const fs = require("node:fs");
const args = process.argv.slice(2);
const authFile = (process.env.CODEX_HOME ?? "") + "/auth.json";
if (args[0] === "login" && args[1] === "status") process.exit(fs.existsSync(authFile) ? 0 : 1);
if (args[0] === "logout") { if (fs.existsSync(authFile)) fs.unlinkSync(authFile); console.log("Signed out."); process.exit(0); }
if (args[0] === "login") {
  console.log("Paste the operator sign-in token:");
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { buffer += chunk; if (!buffer.includes("\\n")) return; const token = buffer.trim(); fs.mkdirSync(process.env.CODEX_HOME ?? "", { recursive: true }); fs.writeFileSync(authFile, JSON.stringify({ token })); console.log("Signed in as " + token + "."); process.exit(0); });
  process.stdin.resume();
  return;
}
if (args[0] === "exec") {
  if (!fs.existsSync(authFile)) {
    console.log(JSON.stringify({ type: "turn.failed", error: { code: "invalid_refresh_token" } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ type: "turn.completed" }));
  process.exit(0);
}
process.exit(9);
`;
  test("daemon ingress spawns interactive sign-in terminals on the isolated state root", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-ingress-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      executablePath = writeProviderExecutable(path.join(parent, "codex-signin-stub"), stubBody),
      repoId = "runtime-auth-ingress",
      uid = process.getuid?.() ?? 0;
    const frameWaiters = new Set<() => void>();
    const eventually = (check: () => boolean | Promise<boolean>): Promise<void> =>
      waitForArrival(
        async () => ((await check()) ? true : null),
        (arrive) => {
          frameWaiters.add(arrive);
          return () => frameWaiters.delete(arrive);
        },
      );
    const installation: RuntimeInstallationWitness = {
      installationId: "installation-codex-signin",
      kindId: "codex",
      executablePath,
      version: "1.0.0",
      observedAt: "2026-08-19T00:00:00.000Z",
    };
    initIngressRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
    } as const;
    const host = await openDaemonHost({
      daemonId: "runtime-auth-ingress",
      userRoot,
      runtimeDiscover: () => [installation],
      runtimeEnv: {
        HOME: path.join(parent, "operator-home"),
        PATH: process.env.PATH ?? "",
        ...(process.platform === "win32"
          ? {
              SYSTEMROOT: process.env.SystemRoot ?? process.env.SYSTEMROOT,
              SYSTEMDRIVE: process.env.SystemDrive ?? process.env.SYSTEMDRIVE,
              COMSPEC: process.env.ComSpec ?? process.env.COMSPEC,
              PATHEXT: process.env.PATHEXT,
            }
          : {}),
      },
    });
    await host.attachmentsSettled();
    const stateRoot = path.join(userRoot, "runtime-instances", "codex-signin"),
      authFile = path.join(stateRoot, "home", ".codex", "auth.json");
    try {
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-signin",
          name: "Codex Sign-in",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          isolationState: "enforced",
          authMode: "subscription",
        },
        auth,
      );
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-keyed",
          name: "Codex Keyed",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          authMode: "api-key",
          credentialRef: "credential:v1:codex-keyed",
        },
        auth,
      );
      await t.test("before sign-in the readiness probe reports the subscription gap", async () => {
        const shown = await rpc(host, auth, "daemon.runtimeInstance.show", {
          payload: { instanceId: "codex-signin", probe: true },
        });
        assert.deepEqual((shown.instance as Record<string, unknown>).authReadiness, {
          status: "not-ready",
          code: "runtime_subscription_required",
          hint: "Provider subscription authentication is unavailable in this instance state root.",
        });
      });
      await t.test(
        "api-key instances cannot use provider-native sign-in and unknown operations are refused",
        async () => {
          const mismatch = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
            repo: { repoId },
            payload: { instanceId: "codex-keyed", idempotencyKey: "keyed-login-once" },
          });
          assert.equal(mismatch.ok, false);
          assert.equal(mismatch.code, "runtime_auth_mode_mismatch");
          await assert.rejects(
            host.runtimeInstanceAuth(
              repoId,
              "repo.runtimeInstance.auth.reauth",
              { instanceId: "codex-signin", idempotencyKey: "reauth-once" },
              auth,
            ),
            (error: unknown) => error instanceof Error && "code" in error && error.code === "unsupported_command",
          );
        },
      );
      for (const [idempotencyKey, token] of [
        ["login-first-once", "first-operator-token"],
        ["login-refresh-once", "second-operator-token"],
      ] as const) {
        await t.test("login runs the prompted flow on a daemon-owned PTY", async () => {
          const spawned = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
            repo: { repoId },
            payload: { instanceId: "codex-signin", idempotencyKey },
          });
          assert.equal(spawned.ok, true, JSON.stringify(spawned));
          assert.equal(spawned.outcome, "applied");
          assert.match(String(spawned.sessionId), /^terminal_/u);
          assert.equal(spawned.state, "running");
          assert.equal(JSON.stringify(spawned).includes(token), false);
          const replay = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
            repo: { repoId },
            payload: { instanceId: "codex-signin", idempotencyKey },
          });
          assert.equal(replay.sessionId, spawned.sessionId);
          // QUOTA-07: Concurrent login for the same instance with a distinct idempotencyKey is rejected
          // cleanly without invalidating the active terminal's account cut.
          const concurrent = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
            repo: { repoId },
            payload: { instanceId: "codex-signin", idempotencyKey: `${idempotencyKey}-concurrent` },
          });
          assert.equal(concurrent.ok, false);
          assert.equal(concurrent.code, "runtime_auth_in_progress");
          const frames: Record<string, unknown>[] = [],
            attached = await rpcTerminalAttach(host, auth, repoId, String(spawned.sessionId), frames, frameWaiters);
          try {
            await eventually(async () => terminalOutput(frames).includes("Paste the operator sign-in token:"));
            const ack = await rpc(host, auth, "repo.terminal.input", {
              repo: { repoId },
              payload: {
                sessionId: spawned.sessionId,
                daemonGeneration: attached.daemonGeneration,
                clientSeq: 1,
                utf8: `${token}\n`,
              },
            });
            assert.equal(ack.ok, true);
            await eventually(async () => terminalOutput(frames).includes(`Signed in as ${token}.`));
            await eventually(async () => frames.some((frame) => frame.kind === "exit"));
          } finally {
            attached.close();
          }
          assert.equal(JSON.parse(readFileSync(authFile, "utf8")).token, token);
          // QUOTA-07: Immediately after terminal exit (BEFORE any active probe), pure read show/list and health
          // must have settled cleanly (never stuck in runtime_auth_in_progress after an idempotent replay!).
          const pureShow = await rpc(host, auth, "daemon.runtimeInstance.show", {
            payload: { instanceId: "codex-signin" },
          });
          const pureInstance = pureShow.instance as Record<string, unknown>;
          assert.equal(
            (pureInstance.authReadiness as Record<string, unknown>).code,
            "runtime_auth_not_checked",
            `expected pure show after idempotent replay + exit to clear runtime_auth_in_progress, got ${JSON.stringify(pureInstance.authReadiness)}`,
          );
          assert.equal(pureInstance.quota, undefined);
          const pureHealth = pureInstance.providerHealth as Record<string, unknown>;
          assert.equal(pureHealth.cooldownUntil, null);
          assert.equal(pureHealth.quotaExhaustedUntil, null);
          const pureList = await rpc(host, auth, "daemon.runtimeInstance.list", { payload: { all: true } });
          const listedRow = (pureList.instances as Array<Record<string, unknown>>).find(
            (row) => row.instanceId === "codex-signin",
          );
          assert.equal(
            (listedRow?.authReadiness as Record<string, unknown> | undefined)?.code,
            "runtime_auth_not_checked",
          );
          // Replaying the same idempotencyKey AFTER exit must return the exited receipt without re-entering auth_in_progress.
          const postExitReplay = await rpc(host, auth, "repo.runtimeInstance.auth.login", {
            repo: { repoId },
            payload: { instanceId: "codex-signin", idempotencyKey },
          });
          assert.equal(postExitReplay.sessionId, spawned.sessionId);
          const pureShowAfterPostReplay = await rpc(host, auth, "daemon.runtimeInstance.show", {
            payload: { instanceId: "codex-signin" },
          });
          assert.equal(
            ((pureShowAfterPostReplay.instance as Record<string, unknown>).authReadiness as Record<string, unknown>)
              .code,
            "runtime_auth_not_checked",
          );
          const shown = await rpc(host, auth, "daemon.runtimeInstance.show", {
            payload: { instanceId: "codex-signin", probe: true },
          });
          assert.deepEqual((shown.instance as Record<string, unknown>).authReadiness, {
            status: "ready",
            code: null,
            hint: null,
            basis: "metadata",
          });
        });
      }
      await t.test("logout clears the isolated credentials and readiness reverts", async () => {
        const spawned = await rpc(host, auth, "repo.runtimeInstance.auth.logout", {
          repo: { repoId },
          payload: { instanceId: "codex-signin", idempotencyKey: "logout-once" },
        });
        assert.equal(spawned.ok, true, JSON.stringify(spawned));
        const frames: Record<string, unknown>[] = [],
          attached = await rpcTerminalAttach(host, auth, repoId, String(spawned.sessionId), frames, frameWaiters);
        try {
          await eventually(async () => frames.some((frame) => frame.kind === "exit"));
        } finally {
          attached.close();
        }
        assert.equal(terminalOutput(frames).includes("Signed out."), true);
        const shown = await rpc(host, auth, "daemon.runtimeInstance.show", {
          payload: { instanceId: "codex-signin", probe: true },
        });
        assert.equal(
          ((shown.instance as Record<string, unknown>).authReadiness as Record<string, unknown>).code,
          "runtime_subscription_required",
        );
      });
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });
  test("denied runtime auth leaves no installation witness or instance state", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-denied-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      executablePath = writeProviderExecutable(path.join(parent, "codex-signin-stub"), stubBody),
      repoId = "runtime-auth-denied",
      uid = process.getuid?.() ?? 0;
    const installation: RuntimeInstallationWitness = {
      installationId: "installation-codex-signin",
      kindId: "codex",
      executablePath,
      version: "1.0.0",
      observedAt: "2026-08-19T00:00:00.000Z",
    };
    initIngressRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    revokeTestPolicyActions("owner", repoId, ["runtime-instance-login", "runtime-instance-logout"]);
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
    } as const;
    const host = await openDaemonHost({
        daemonId: "runtime-auth-denied",
        userRoot,
        runtimeDiscover: () => [installation],
        runtimeEnv: {
          HOME: path.join(parent, "operator-home"),
          PATH: process.env.PATH ?? "",
          ...(process.platform === "win32"
            ? {
                SYSTEMROOT: process.env.SystemRoot ?? process.env.SYSTEMROOT,
                SYSTEMDRIVE: process.env.SystemDrive ?? process.env.SYSTEMDRIVE,
                COMSPEC: process.env.ComSpec ?? process.env.COMSPEC,
                PATHEXT: process.env.PATHEXT,
              }
            : {}),
        },
      }),
      installationsFile = path.join(userRoot, "runtime-installations.json"),
      stateRoot = path.join(userRoot, "runtime-instances", "codex-denied");
    await host.attachmentsSettled();
    try {
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-denied",
          name: "Codex Denied",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          authMode: "subscription",
          isolationState: "operator-environment",
        },
        auth,
      );
      // Instance creation witnesses installations by design; start from the never-recorded state
      // so a denied auth call cannot hide a rewrite behind a pre-existing record.
      rmSync(installationsFile, { force: true });
      assert.equal(existsSync(installationsFile), false);
      assert.equal(existsSync(stateRoot), false);
      for (const [method, idempotencyKey] of [
        ["repo.runtimeInstance.auth.login", "denied-login-once"],
        ["repo.runtimeInstance.auth.logout", "denied-logout-once"],
      ] as const) {
        const denied = await rpc(host, auth, method, {
          repo: { repoId },
          payload: { instanceId: "codex-denied", idempotencyKey },
        });
        assert.equal(denied.ok, false, JSON.stringify(denied));
        assert.equal(denied.code, "authorization_denied");
        assert.equal(existsSync(installationsFile), false, `${method} recorded an installation witness`);
        assert.equal(existsSync(stateRoot), false, `${method} created an instance state root`);
      }
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });
  function initIngressRepo(root: string, uid: number): void {
    cloneGoldenGitRepo(root, { variant: "ingress" });
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: runtime-auth-ingress\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    writeFileSync(
      path.join(root, "harness/people.yaml"),
      `${JSON.stringify({ schema: "harness-people/v1", people: [{ personId: "owner", displayName: "Owner", roles: ["owner"], credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(uid) }] }], roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write"] }] }, null, 2)}\n`,
    );
    git(root, "add", "harness");
    git(root, "commit", "-qm", "fixture people");
  }
  async function rpcTerminalAttach(
    host: Awaited<ReturnType<typeof openDaemonHost>>,
    auth: Parameters<Awaited<ReturnType<typeof openDaemonHost>>["run"]>[2],
    repoId: string,
    sessionId: string,
    frames: Record<string, unknown>[],
    frameWaiters: Set<() => void>,
  ): Promise<{ readonly close: () => void; readonly daemonGeneration: number }> {
    const server = createJsonRpcProtocolServer({
      host,
      build: daemonBuildStamp(),
      authContext: auth,
      emit: async (_method, params) => {
        frames.push(params);
        for (const wake of frameWaiters) wake();
      },
    });
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "protocol.hello",
      params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
    });
    const response = await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "repo.terminal.attach",
      params: { repo: { repoId }, payload: { sessionId, afterSeq: 0 } },
    });
    assert.ok(response && !Array.isArray(response) && "result" in response);
    const initial = response.result as { ok: boolean; daemonGeneration: number };
    assert.equal(initial.ok, true, JSON.stringify(response));
    return { close: server.close, daemonGeneration: initial.daemonGeneration };
  }

  function terminalOutput(frames: readonly Record<string, unknown>[]): string {
    return frames
      .filter((frame) => frame.kind === "output" && typeof frame.utf8 === "string")
      .map((frame) => frame.utf8)
      .join("");
  }
});
