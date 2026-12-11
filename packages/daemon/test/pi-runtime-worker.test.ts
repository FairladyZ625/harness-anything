// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { discoverRuntimeInstallations, openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDispatchStream, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { launchNative } from "../src/daemon-host/runtime-spawn-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";

test(
  "Pi registers, probes and receives its prompt through EOF in the native worker",
  { timeout: 20_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-pi-worker-"));
    t.after(() => removeTempRepository(root));
    const executablePath = writeProviderExecutable(
      path.join(root, "pi"),
      `
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.9.1");
} else if (args.join(" ") === "--list-models google-ai-ultra") {
  console.log("provider model context\\ngoogle-ai-ultra gemini-test 128k");
} else if (args.join(" ") === "auth check --provider google-ai-ultra --json") {
  console.log(JSON.stringify({ status: "ready", provider: "google-ai-ultra", authType: "oauth" }));
} else {
  (async () => {
    let prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
    console.log(JSON.stringify({ type: "session", id: "pi-fixture" }));
    console.log(JSON.stringify({ type: "fixture_input", prompt, args }));
  })().catch((error) => { console.error(error); process.exitCode = 1; });
}
`,
    );
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    env.PATH = root;
    const installations = await discoverRuntimeInstallations({ env });
    const installation = installations.find(({ kindId }) => kindId === "pi");
    assert.ok(installation);
    assert.equal(installation.executablePath, realpathSync.native(executablePath));
    assert.deepEqual(installation.models, ["gemini-test"]);
    const store = openRuntimeInstanceStore({ userRoot: root, discover: () => [installation] });
    const instanceId = "pi-fixture",
      model = "gemini-test",
      prompt = "Read the entire prompt before replying.\nSecond line.",
      dispatchId = "dispatch_123456789012345679901239",
      runtimeSessionId = "runtime_123456789012345679901239";
    store.create({
      schemaVersion: 2,
      instanceId,
      name: "Pi fixture",
      kindId: "pi",
      installationId: installation.installationId,
      providerId: "google-ai-ultra",
      models: [model],
      defaultModel: model,
      enabled: true,
      isolationState: "operator-environment",
      auth: { mode: "subscription" },
    });
    assert.equal((await store.authStatus(instanceId)).status, "ready");
    await assert.rejects(store.prepareLaunch(instanceId, { cwd: root, prompt, permissionMode: "read-only" }), {
      code: "pi_permission_mode_unsupported",
    });
    const prepared = await store.prepareLaunch(instanceId, { cwd: root, prompt });
    openDispatchStream(root, {
      dispatchId,
      taskId: null,
      executionId: null,
      runtimeSessionId,
      instanceId,
      startedAt: new Date().toISOString(),
      dispatchOpId: "dispatch-op-pi-fixture",
      kindId: "pi",
      permissionMode: "bypass",
      binding: { actor: { principal: { personId: "operator" }, executor: null }, source: "local" },
      cwd: root,
      prompt,
      model,
      reasoningEffort: null,
      fast: false,
    });
    const worker = launchNative(prepared, { rootDir: root, dispatchId });
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        worker.onExit(resolve);
        t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true });
      });
      assert.equal(exitCode, 0);
      const frames = readDispatchStream(root, dispatchId)?.records.flatMap((record) =>
        record.kind === "provider_event" ? [record.event] : [],
      );
      assert.deepEqual(frames, [
        { type: "session", id: "pi-fixture" },
        { type: "fixture_input", prompt, args: prepared.args },
      ]);
    } finally {
      await worker.terminateTree?.();
    }
  },
);
