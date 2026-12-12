// harness-test-tier: fast
import { scopedRpcParams } from "@harness-anything/daemon/protocol";
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/client";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import { closeLocalGuiRpcConnections, createLocalGuiServiceBridge } from "../src/main/local-composition-root.ts";
import {
  DEFAULT_GUI_CONNECT_TIMEOUT_MS,
  DEFAULT_GUI_REQUEST_TIMEOUT_MS,
  guiRequestTimeouts,
} from "../src/main/gui-local-settings.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const cases = [
  {
    method: "daemon.runtimeInstance.create",
    payload: {
      instanceId: "test",
      kindId: "codex",
      name: "fixture",
      providerId: "openai",
      models: ["model"],
      defaultModel: "model",
      authMode: "subscription",
    },
    elapsed: 2_001,
  },
  { method: "daemon.runtimeInstance.list", payload: { all: true }, elapsed: 2_001 },
  { method: "daemon.runtimeInstance.update", payload: { instanceId: "test", enabled: false }, elapsed: 2_001 },
  { method: "daemon.runtimeInstance.update", payload: { instanceId: "test", enabled: true }, elapsed: 2_001 },
  { method: "daemon.runtimeInstance.update", payload: { instanceId: "test", name: "edited" }, elapsed: 2_001 },
  { method: "daemon.runtimeInstance.delete", payload: { instanceId: "test" }, elapsed: 2_001 },
  { method: "daemon.runtimeInstance.update", payload: { instanceId: "test", apiKey: "fixture-only" }, elapsed: 20_001 },
  {
    method: "daemon.runtimeInstance.update",
    payload: { instanceId: "test", apiKey: "fixture-only" },
    elapsed: 75_001,
    timeout: true,
  },
  { method: "daemon.runtimeInstance.show", payload: { instanceId: "test", probe: true }, elapsed: 2_001 },
  { method: "daemon.runtimeInstance.show", payload: { instanceId: "test" }, elapsed: 2_001, timeout: true },
  {
    method: "daemon.runtimeInstance.update",
    payload: { instanceId: "test", enabled: false },
    elapsed: 20_001,
    timeout: true,
  },
  {
    method: "daemon.runtimeInstance.update",
    payload: { instanceId: "test", enabled: false },
    elapsed: 2_001,
    error: true,
  },
] as const;

for (const scenario of cases) {
  test(`runtime bridge ${scenario.method} ${JSON.stringify(Object.keys(scenario.payload))} ${"timeout" in scenario ? "deadline" : "error" in scenario ? "RPC error" : "delayed receipt"}`, async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-runtime-deadline-")),
      daemonId = "runtime-deadline",
      socketPath = localUserDaemonEndpoint(parent, daemonId),
      previous = {
        root: process.env.HARNESS_DAEMON_USER_ROOT,
        id: process.env.HARNESS_DAEMON_ID,
        endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
      },
      seen: string[] = [];
    let reply!: (value: Record<string, unknown>) => void;
    const arrived = new Promise<void>((resolve) => {
      const server = net.createServer((socket) => {
        const lines = createInterface({ input: socket });
        lines.on("line", (line) => {
          const request = JSON.parse(line) as { id: number; method: string };
          if (request.method === "protocol.hello") {
            socket.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ...fixtureDaemonHello(), methods: ["protocol.hello", scenario.method] } })}\n`,
            );
          } else {
            seen.push(request.method);
            reply = (value) => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...value })}\n`);
            resolve();
          }
        });
      });
      t.after(async () => {
        await closeLocalGuiRpcConnections();
        await new Promise<void>((done) => server.close(() => done()));
        if (previous.root === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
        else process.env.HARNESS_DAEMON_USER_ROOT = previous.root;
        if (previous.id === undefined) delete process.env.HARNESS_DAEMON_ID;
        else process.env.HARNESS_DAEMON_ID = previous.id;
        if (previous.endpoint === undefined) delete process.env.HARNESS_DAEMON_ENDPOINT;
        else process.env.HARNESS_DAEMON_ENDPOINT = previous.endpoint;
        removeTempRepository(parent);
      });
      mkdirSync(path.dirname(socketPath), { recursive: true });
      server.listen(socketPath);
    });
    process.env.HARNESS_DAEMON_USER_ROOT = parent;
    process.env.HARNESS_DAEMON_ID = daemonId;
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const params = scopedRpcParams(scenario.method, scenario.payload);
    const pending = createLocalGuiServiceBridge().invoke(scenario.method, params);
    await Promise.race([
      arrived,
      pending.then((receipt) => assert.fail(`RPC completed before sending the request: ${JSON.stringify(receipt)}`)),
    ]);
    t.mock.timers.tick(scenario.elapsed);
    if (!("timeout" in scenario)) {
      reply(
        "error" in scenario
          ? { error: { code: -32001, message: "fixture update rejected" } }
          : {
              result: {
                ok: true,
                instances: [{ instanceId: "test", enabled: false }],
                instance: { instanceId: "test", enabled: false },
                deletedInstanceId: "test",
              },
            },
      );
    }
    const receipt = (await pending) as { ok: boolean; error?: { code: string; hint: string } };
    if ("timeout" in scenario) {
      assert.equal(receipt.ok, false);
      assert.equal(receipt.error?.code, "daemon_response_timeout");
      assert.match(receipt.error!.hint, /did not answer/);
    } else if ("error" in scenario) {
      assert.equal(receipt.ok, false);
      assert.equal(receipt.error?.code, "json_rpc_-32001");
      assert.match(receipt.error!.hint, /fixture update rejected/);
    } else assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.equal(seen.length, 1, "the bridge sends the operation once, including on timeout");
  });
}

test("a raised local gui.requestTimeoutMs governs the default read deadline, not the built-in 30s", async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-deadline-setting-")),
    daemonId = "gui-deadline-setting",
    socketPath = localUserDaemonEndpoint(parent, daemonId),
    previous = {
      root: process.env.HARNESS_DAEMON_USER_ROOT,
      id: process.env.HARNESS_DAEMON_ID,
      endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    };
  const arrived = new Promise<void>((resolve) => {
    const server = net.createServer((socket) => {
      const lines = createInterface({ input: socket });
      lines.on("line", (line) => {
        const request = JSON.parse(line) as { id: number; method: string };
        if (request.method === "protocol.hello") {
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ...fixtureDaemonHello(), methods: ["protocol.hello", "repo.tasks.list"] } })}\n`,
          );
        } else resolve();
      });
    });
    t.after(async () => {
      await closeLocalGuiRpcConnections();
      await new Promise<void>((done) => server.close(() => done()));
      if (previous.root === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
      else process.env.HARNESS_DAEMON_USER_ROOT = previous.root;
      if (previous.id === undefined) delete process.env.HARNESS_DAEMON_ID;
      else process.env.HARNESS_DAEMON_ID = previous.id;
      if (previous.endpoint === undefined) delete process.env.HARNESS_DAEMON_ENDPOINT;
      else process.env.HARNESS_DAEMON_ENDPOINT = previous.endpoint;
      removeTempRepository(parent);
    });
    mkdirSync(path.dirname(socketPath), { recursive: true });
    server.listen(socketPath);
  });
  // This machine's local settings raise the default answer deadline to 45 seconds.
  mkdirSync(path.join(parent, ".harness"), { recursive: true });
  writeFileSync(
    path.join(parent, ".harness/settings.local.json"),
    `${JSON.stringify({ schema: "settings-local/v1", locale: "en-US", gui: { connectTimeoutMs: 2000, requestTimeoutMs: 45_000 } })}\n`,
  );
  mkdirSync(path.join(parent, "harness"), { recursive: true });
  writeFileSync(path.join(parent, "harness", "harness.yaml"), "schema: harness-config/v1\n");
  writeDaemonRegistryRepo({
    userRoot: parent,
    canonicalRoot: parent,
    repoId: daemonId,
    displayName: daemonId,
    authoredBranch: "main",
  });
  process.env.HARNESS_DAEMON_USER_ROOT = parent;
  process.env.HARNESS_DAEMON_ID = daemonId;
  delete process.env.HARNESS_DAEMON_ENDPOINT;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Repository-scoped reads use the selected repo's settings file, so the deadline is read
  // from the repository the request names rather than from a process-startup root.
  const pending = Promise.resolve(
    createLocalGuiServiceBridge().invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", { repoId: daemonId })),
  );
  await arrived;
  // The old built-in 30s deadline passes without settling the request.
  t.mock.timers.tick(30_000);
  assert.equal(
    await Promise.race([pending.then(() => true), Promise.resolve(false)]),
    false,
    "the request outlived the old 30s default",
  );
  // The configured 45s deadline is what stops it.
  t.mock.timers.tick(15_000);
  const receipt = (await pending) as { ok: boolean; error?: { code: string } };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error?.code, "daemon_response_timeout");
});

test("guiRequestTimeouts: a root without settings.local.json reads the declared defaults", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gui-timeouts-absent-"));
  t.after(() => removeTempRepository(root));
  assert.deepEqual(guiRequestTimeouts(root), {
    connectTimeoutMs: DEFAULT_GUI_CONNECT_TIMEOUT_MS,
    requestTimeoutMs: DEFAULT_GUI_REQUEST_TIMEOUT_MS,
  });
});

test("guiRequestTimeouts: a corrupt settings.local.json fails naming the file instead of falling back", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gui-timeouts-corrupt-")),
    file = path.join(root, ".harness/settings.local.json");
  mkdirSync(path.join(root, ".harness"), { recursive: true });
  writeFileSync(file, "{ not json\n");
  t.after(() => removeTempRepository(root));
  assert.throws(() => guiRequestTimeouts(root), /settings\.local\.json is not valid JSON/u);
  assert.throws(() => guiRequestTimeouts(root), new RegExp(file.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
});

test("guiRequestTimeouts: valid JSON that is not a local settings document fails naming the file", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-gui-timeouts-wrongshape-")),
    file = path.join(root, ".harness/settings.local.json");
  mkdirSync(path.join(root, ".harness"), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ schema: "settings-local/v2", gui: { connectTimeoutMs: 1 } })}\n`);
  t.after(() => removeTempRepository(root));
  assert.throws(() => guiRequestTimeouts(root), /settings\.local\.json/u);
  assert.throws(() => guiRequestTimeouts(root), new RegExp(file.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
});

test("runtime bridge rejects malformed quota without echoing untrusted secret strings into GUI hints", async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-quota-scrub-")),
    daemonId = "gui-quota-scrub",
    socketPath = localUserDaemonEndpoint(parent, daemonId),
    previous = {
      root: process.env.HARNESS_DAEMON_USER_ROOT,
      id: process.env.HARNESS_DAEMON_ID,
      endpoint: process.env.HARNESS_DAEMON_ENDPOINT,
    },
    syntheticSecret = "sk-ant-oat01-must-not-echo-in-gui-hint-999";
  const server = net.createServer((socket) => {
    const lines = createInterface({ input: socket });
    lines.on("line", (line) => {
      const request = JSON.parse(line) as { id: number; method: string };
      if (request.method === "protocol.hello") {
        socket.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ...fixtureDaemonHello(), methods: ["protocol.hello", "daemon.runtimeInstance.show"] } })}\n`,
        );
      } else {
        socket.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              schema: "command-receipt/v2",
              ok: true,
              instance: {
                instanceId: "claude-main",
                quota: {
                  schemaVersion: 1,
                  plan: `Bearer ${syntheticSecret}`,
                  [syntheticSecret]: "bad",
                  windows: "invalid",
                },
              },
            },
          })}\n`,
        );
      }
    });
  });
  t.after(async () => {
    await closeLocalGuiRpcConnections();
    await new Promise<void>((done) => server.close(() => done()));
    if (previous.root === undefined) delete process.env.HARNESS_DAEMON_USER_ROOT;
    else process.env.HARNESS_DAEMON_USER_ROOT = previous.root;
    if (previous.id === undefined) delete process.env.HARNESS_DAEMON_ID;
    else process.env.HARNESS_DAEMON_ID = previous.id;
    if (previous.endpoint === undefined) delete process.env.HARNESS_DAEMON_ENDPOINT;
    else process.env.HARNESS_DAEMON_ENDPOINT = previous.endpoint;
    removeTempRepository(parent);
  });
  mkdirSync(path.dirname(socketPath), { recursive: true });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  process.env.HARNESS_DAEMON_USER_ROOT = parent;
  process.env.HARNESS_DAEMON_ID = daemonId;
  delete process.env.HARNESS_DAEMON_ENDPOINT;
  const receipt = (await createLocalGuiServiceBridge().invoke(
    "daemon.runtimeInstance.show",
    scopedRpcParams("daemon.runtimeInstance.show", { instanceId: "claude-main" }),
  )) as { readonly ok: boolean; readonly error?: { readonly code: string; readonly hint: string } };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error?.code, "gui_result_contract_mismatch");
  assert.match(receipt.error?.hint ?? "", /instance\.quota/u);
  assert.match(receipt.error?.hint ?? "", /actual='object'/u);
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(syntheticSecret, "u"));
});
