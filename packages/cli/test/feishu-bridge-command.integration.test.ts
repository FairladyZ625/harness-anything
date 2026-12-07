// harness-test-tier: integration
import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { main } from "../src/index.ts";
import { runFeishuBridgeCommand } from "../src/cli/feishu-bridge-command.ts";
import { runFeishuBridgeCommand as runManagedBridge } from "@harness-anything/daemon/internal/feishu-bridge-manager";

test("ha channel feishu init validates credentials and stores a private user configuration", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-feishu-config-"));
  t.after(() => removeTempRepository(userRoot));
  const priorSecret = process.env.FEISHU_APP_SECRET;
  const priorFetch = globalThis.fetch;
  process.env.FEISHU_APP_SECRET = "test-only-feishu-secret";
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: 0, tenant_access_token: "test-token", expire: 7_200 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const logs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...values: unknown[]) => logs.push(values.join(" "));
  console.error = (...values: unknown[]) => logs.push(values.join(" "));
  try {
    assert.equal(
      await runFeishuBridgeCommand(
        [
          "channel",
          "feishu",
          "init",
          "--app-id",
          "cli_test_id",
          "--chat-id",
          "oc_chat",
          "--repo",
          "main=.",
          "--allow-sender",
          "oc_chat=ou_user",
        ],
        { rootDir: process.cwd(), userRoot },
      ),
      0,
    );
    const check = (ensureSdk: () => Promise<unknown>) =>
      runManagedBridge(["channel", "feishu", "check"], {
        rootDir: process.cwd(),
        userRoot,
        bridgeAssets: path.resolve("tools"),
        ensureSdk,
      });
    assert.equal(await check(async () => undefined), 0);
    assert.match(logs.join("\n"), /subscribe to im\.message\.receive_v1/u);
    assert.equal(
      await check(async () => {
        throw Object.assign(new Error("fixture SDK absent"), { code: "ERR_MODULE_NOT_FOUND" });
      }),
      1,
    );
    assert.match(logs.join("\n"), /Optional @larksuiteoapi\/node-sdk is missing/u);
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 1, msg: "test-only-feishu-secret" }), { status: 200 });
    assert.equal(await check(async () => assert.fail("SDK check must follow credential validation")), 1);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    globalThis.fetch = priorFetch;
    if (priorSecret === undefined) delete process.env.FEISHU_APP_SECRET;
    else process.env.FEISHU_APP_SECRET = priorSecret;
  }
  const configPath = path.join(userRoot, "integrations", "feishu", "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    appSecret: string;
    allowedSenders: string[];
  };
  assert.equal(config.appSecret, "test-only-feishu-secret");
  assert.deepEqual(config.allowedSenders, ["oc_chat=ou_user"]);
  assert.equal(logs.join("\n").includes(config.appSecret), false);
  if (process.platform !== "win32") assert.equal(statSync(configPath).mode & 0o777, 0o600);
});

test("ha channel feishu init rejects malformed sender grants before saving configuration", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-feishu-invalid-config-"));
  t.after(() => removeTempRepository(userRoot));
  const priorSecret = process.env.FEISHU_APP_SECRET;
  process.env.FEISHU_APP_SECRET = "test-only-feishu-secret";
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...values: unknown[]) => errors.push(values.join(" "));
  try {
    assert.equal(
      await runFeishuBridgeCommand(
        [
          "channel",
          "feishu",
          "init",
          "--app-id",
          "cli_test_id",
          "--chat-id",
          "oc_chat",
          "--allow-sender",
          "oc_chat=not-an-open-id",
        ],
        { rootDir: process.cwd(), userRoot },
      ),
      2,
    );
  } finally {
    console.error = originalError;
    if (priorSecret === undefined) delete process.env.FEISHU_APP_SECRET;
    else process.env.FEISHU_APP_SECRET = priorSecret;
  }
  assert.match(errors.join("\n"), /exact <chat-id>=<open-id>/u);
  assert.equal(existsSync(path.join(userRoot, "integrations", "feishu", "config.json")), false);
});

test("ha channel feishu exposes the bridge help through the normal CLI entry point", async () => {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...values: unknown[]) => lines.push(values.join(" "));
  try {
    assert.equal(await main(["channel", "feishu", "--help"]), 0);
  } finally {
    console.log = originalLog;
  }
  assert.match(lines.join("\n"), /Usage: ha channel feishu/u);

  lines.length = 0;
  console.log = (...values: unknown[]) => lines.push(values.join(" "));
  try {
    assert.equal(await main(["channel", "--help"]), 0);
  } finally {
    console.log = originalLog;
  }
  assert.match(lines.join("\n"), /ha channel feishu --help/u);
});

test("ha channel feishu manages a detached bridge process across CLI invocations", async (t) => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "ha feishu managed-"));
  const rootDir = path.join(tempRoot, "workspace");
  const userRoot = path.join(tempRoot, "user-root");
  const toolsDir = path.join(rootDir, "tools");
  const integrationDir = path.join(userRoot, "integrations", "feishu");
  mkdirSync(toolsDir, { recursive: true });
  mkdirSync(integrationDir, { recursive: true });
  copyFileSync(
    new URL("../../../tools/feishu-ceo-bridge-worker.mjs", import.meta.url),
    path.join(toolsDir, "feishu-ceo-bridge-worker.mjs"),
  );
  const adapterPath = path.join(toolsDir, "feishu-ceo-bridge.mjs");
  writeFileSync(adapterPath, "export async function main() {}\n");
  writeFileSync(
    path.join(integrationDir, "config.json"),
    JSON.stringify({
      mode: "ws",
      appId: "cli_test_id",
      appSecret: "test_secret",
      chatId: "oc_chat",
      defaultRepo: "main",
      repos: { main: rootDir },
      allowedSenders: ["oc_chat=ou_user"],
    }),
  );
  const input = { rootDir, userRoot, bridgeAssets: toolsDir, ensureSdk: async () => undefined };
  const run = (verb: string) => runManagedBridge(["channel", "feishu", verb], input);
  const statePath = path.join(integrationDir, "bridge-state.json");
  const readState = () =>
    JSON.parse(readFileSync(statePath, "utf8")) as {
      pid: number;
      port: number;
      stoppedAt?: string;
    };
  t.after(async () => {
    try {
      if (existsSync(statePath)) await run("stop");
    } finally {
      removeTempRepository(tempRoot);
    }
  });

  assert.equal(await run("start"), 0);
  const first = readState();
  assert.equal(await run("status"), 0);
  assert.equal(await run("start"), 0);
  assert.equal(readState().pid, first.pid);

  assert.equal(await run("restart"), 0);
  const restarted = readState();
  assert.notEqual(restarted.pid, first.pid);
  const witness = createConnection({ host: "127.0.0.1", port: restarted.port });
  await once(witness, "connect", { signal: AbortSignal.timeout(3_000) });
  const signal = AbortSignal.timeout(3_000);
  const exited = new Promise<void>((resolve, reject) => {
    const timeout = () => witness.destroy(new Error("Bridge crash did not close the control connection."));
    signal.addEventListener("abort", timeout, { once: true });
    witness.once("error", (error: NodeJS.ErrnoException) => {
      // An abruptly terminated peer may reset the socket before the close event.
      if (error.code !== "ECONNRESET") reject(error);
    });
    witness.once("close", () => {
      signal.removeEventListener("abort", timeout);
      resolve();
    });
  });
  process.kill(restarted.pid, "SIGKILL");
  await exited;

  const statusLines: string[] = [];
  const originalLog = console.log;
  console.log = (...values: unknown[]) => statusLines.push(values.join(" "));
  try {
    assert.equal(await run("status"), 0);
  } finally {
    console.log = originalLog;
  }
  assert.match(statusLines.join("\n"), /exited unexpectedly/u);

  assert.equal(await run("start"), 0);
  assert.equal(await run("stop"), 0);
  assert.equal(typeof readState().stoppedAt, "string");
  assert.equal(await run("stop"), 0);

  writeFileSync(adapterPath, 'export function main() { throw new Error("fixture startup failure"); }\n');
  assert.equal(await run("start"), 1);
  assert.equal(typeof readState().stoppedAt, "string");
});
