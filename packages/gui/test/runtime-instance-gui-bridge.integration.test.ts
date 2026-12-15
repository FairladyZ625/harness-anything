// harness-test-tier: integration
import test, { describe } from "node:test";
import { scopedRpcParams, type RuntimeInstanceSummary } from "@harness-anything/daemon/protocol";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import {
  type RuntimeInstallationWitness,
  localUserDaemonEndpoint,
  openDaemonHost,
  createJsonRpcProtocolServer,
  createUnixSocketTransportServer,
  requestDaemonJsonRpcAt,
  readDaemonPid,
  startDaemon,
  type RunningDaemon,
} from "@harness-anything/daemon/client";
import { writeProviderExecutable } from "../../daemon/test/fixtures/runtime-stub.ts";
import { createLocalGuiServiceBridge } from "../src/main/local-composition-root.ts";
import { addLocalMainControls } from "../src/main/local-main-controls.ts";
import { buildRuntimeInstanceUpdatePayload, runtimeInstanceEditForm } from "../src/renderer/runtime-instance-form.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { signInPolicyTestUser } from "../../daemon/test/keycloak-policy.fixtures.ts";
import {
  createLocalGuiServiceBridge as __s1_createLocalGuiServiceBridge,
  createLocalGuiServiceBridge as __s2_createLocalGuiServiceBridge,
} from "../src/index.ts";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { startGuiResidentDaemonFixture } from "../test-support/resident-daemon.mjs";
import { pathToFileURL } from "node:url";
import electronPath from "electron";
import { resolveE2EProbeElectronForTest } from "../../../tools/e2e-probe.mjs";

describe("runtime-instance-gui-bridge.integration.test.ts", () => {
  test("GUI registry bridge lists, creates, updates, deletes, and probes a runtime instance", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-runtime-instance-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      daemonId = "gui-runtime-instance";
    mkdirSync(rootDir, { recursive: true });
    const executablePath = writeProviderExecutable(
      path.join(parent, "codex-runtime-stub"),
      `const args = process.argv.slice(2);\nif (args[0] === "login" && args[1] === "status") process.exit(0);\nif (args[0] === "exec") { console.log(JSON.stringify({ type: "turn.completed" })); process.exit(0); }\nprocess.exit(args[0] === "--version" ? 0 : 9);\n`,
    );
    const installation: RuntimeInstallationWitness = {
        installationId: "installation-gui-runtime-a",
        kindId: "codex",
        executablePath,
        version: "1.0.0",
        observedAt: "2026-08-23T00:00:00.000Z",
      },
      replacementInstallation: RuntimeInstallationWitness = {
        ...installation,
        installationId: "installation-gui-runtime-b",
        version: "1.1.0",
      },
      claudeInstallation: RuntimeInstallationWitness = {
        installationId: "installation-gui-runtime-claude",
        kindId: "claude",
        executablePath,
        version: "2.1.305 (Claude Code)",
        observedAt: "2026-08-23T00:00:00.000Z",
      },
      agyInstallation: RuntimeInstallationWitness = {
        installationId: "installation-gui-runtime-agy",
        kindId: "agy",
        executablePath,
        version: "1.0.0",
        observedAt: "2026-08-23T00:00:00.000Z",
      };
    const endpoint = localUserDaemonEndpoint(userRoot, daemonId),
      host = await openDaemonHost({
        daemonId,
        userRoot,
        endpoint,
        runtimeDiscover: () => [installation, replacementInstallation, claudeInstallation, agyInstallation],
        runtimeEnv: { HOME: path.join(parent, "operator-home"), PATH: process.env.PATH ?? "" },
      });
    const transport = createUnixSocketTransportServer({
      daemonId,
      socketPath: endpoint,
      createProtocolServer: (authContext, emit) =>
        createJsonRpcProtocolServer({ host, build: { commit: null }, authContext, emit }),
    });
    const previous = { userRoot: process.env.HARNESS_DAEMON_USER_ROOT, daemonId: process.env.HARNESS_DAEMON_ID };
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    await transport.start();
    try {
      const base = createLocalGuiServiceBridge(),
        bridge = addLocalMainControls({
          bridge: base,
          target: async () => ({ repoId: "unused", socketPath: endpoint, userRoot, daemonId }),
        });
      const before = (await bridge.invoke(
        "daemon.runtimeInstance.list",
        scopedRpcParams("daemon.runtimeInstance.list", { all: true }),
      )) as RuntimeReceipt;
      assert.deepEqual(before.instances, []);
      assert.equal(typeof before.nodeId, "string");
      const created = (await bridge.invoke(
        "daemon.runtimeInstance.create",
        scopedRpcParams("daemon.runtimeInstance.create", {
          instanceId: "codex-gui",
          name: "Codex GUI",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["model-a", "model-b"],
          defaultModel: "model-a",
          codex: { reasoningEffort: "high" },
          authMode: "subscription",
        }),
      )) as RuntimeReceipt;
      assert.equal(created.instance?.instanceId, "codex-gui", JSON.stringify(created));
      const listed = (await bridge.invoke(
        "daemon.runtimeInstance.list",
        scopedRpcParams("daemon.runtimeInstance.list", { all: true }),
      )) as RuntimeReceipt;
      assert.deepEqual(
        listed.instances?.map(({ instanceId }) => instanceId),
        ["codex-gui"],
      );
      const shown = (await bridge.invoke(
        "daemon.runtimeInstance.show",
        scopedRpcParams("daemon.runtimeInstance.show", { instanceId: "codex-gui" }),
      )) as RuntimeReceipt;
      assert.equal(shown.instance?.enabled, true, JSON.stringify(shown));
      const updated = (await bridge.invoke(
        "daemon.runtimeInstance.update",
        scopedRpcParams("daemon.runtimeInstance.update", {
          instanceId: "codex-gui",
          name: "Codex GUI edited",
          installationId: replacementInstallation.installationId,
          models: ["model-b", "model-c"],
          defaultModel: "model-c",
        }),
      )) as RuntimeReceipt;
      assert.deepEqual(
        updated.instance && {
          name: updated.instance.name,
          installationId: updated.instance.installationId,
          models: updated.instance.models,
          defaultModel: updated.instance.defaultModel,
        },
        {
          name: "Codex GUI edited",
          installationId: replacementInstallation.installationId,
          models: ["model-b", "model-c"],
          defaultModel: "model-c",
        },
        JSON.stringify(updated),
      );
      const relisted = (await bridge.invoke(
        "daemon.runtimeInstance.list",
        scopedRpcParams("daemon.runtimeInstance.list", { all: true }),
      )) as RuntimeReceipt;
      assert.deepEqual(
        relisted.instances?.map((entry) => ({
          name: entry.name,
          installationId: entry.installationId,
          models: entry.models,
          defaultModel: entry.defaultModel,
        })),
        [
          {
            name: "Codex GUI edited",
            installationId: replacementInstallation.installationId,
            models: ["model-b", "model-c"],
            defaultModel: "model-c",
          },
        ],
        JSON.stringify(relisted),
      );
      const apiCreated = (await base.invoke(
        "daemon.runtimeInstance.create",
        scopedRpcParams("daemon.runtimeInstance.create", {
          instanceId: "claude-api-gui",
          name: "Claude API GUI",
          kindId: "claude",
          installationId: claudeInstallation.installationId,
          providerId: "anthropic",
          models: ["sonnet", "opus"],
          defaultModel: "opus",
          claude: { baseUrl: "https://example.test/" },
          authMode: "api-key",
          credentialRef: "credential:v1:fake-gui-model-save",
        }),
      )) as RuntimeReceipt;
      assert.equal(apiCreated.ok, true, JSON.stringify(apiCreated));
      const apiBefore = apiCreated.instance as RuntimeInstanceSummary,
        payload = buildRuntimeInstanceUpdatePayload(apiBefore.instanceId, {
          ...runtimeInstanceEditForm(apiBefore),
          models: ["fable", "sonnet", "opus"],
        }),
        apiUpdated = (await bridge.invoke(
          "daemon.runtimeInstance.update",
          scopedRpcParams("daemon.runtimeInstance.update", payload),
        )) as RuntimeReceipt;
      assert.equal(apiUpdated.ok, true, JSON.stringify(apiUpdated));
      assert.deepEqual(apiUpdated.instance?.models, ["fable", "sonnet", "opus"]);
      assert.equal(apiUpdated.instance?.defaultModel, "opus");
      const apiAfter = apiUpdated.instance as RuntimeInstanceSummary;
      assert.equal(apiAfter.authMode, apiBefore.authMode);
      assert.equal(apiAfter.providerId, apiBefore.providerId);
      assert.deepEqual(apiAfter.configuration, apiBefore.configuration);
      console.info(`GUI_API_MODEL_SAVE ${JSON.stringify({ payload, ok: apiUpdated.ok, models: apiAfter.models })}`);
      await bridge.invoke(
        "daemon.runtimeInstance.delete",
        scopedRpcParams("daemon.runtimeInstance.delete", { instanceId: apiBefore.instanceId }),
      );
      // Claude effort end to end: the create payload stores it, the update write path
      // replaces it and an explicit empty value clears it, and both read back through
      // the same bridge the GUI renderer uses.
      const claudeCreated = (await bridge.invoke(
        "daemon.runtimeInstance.create",
        scopedRpcParams("daemon.runtimeInstance.create", {
          instanceId: "claude-gui",
          name: "Claude GUI",
          kindId: "claude",
          installationId: claudeInstallation.installationId,
          providerId: "anthropic",
          models: ["claude-fable-5"],
          defaultModel: "claude-fable-5",
          claude: { effort: "high" },
          authMode: "subscription",
        }),
      )) as RuntimeReceipt;
      assert.equal(claudeCreated.instance?.configuration?.effort, "high", JSON.stringify(claudeCreated));
      const claudeShown = (await bridge.invoke(
        "daemon.runtimeInstance.show",
        scopedRpcParams("daemon.runtimeInstance.show", { instanceId: "claude-gui" }),
      )) as RuntimeReceipt;
      assert.equal(claudeShown.instance?.configuration?.effort, "high", JSON.stringify(claudeShown));
      const claudeUpdated = (await bridge.invoke(
        "daemon.runtimeInstance.update",
        scopedRpcParams("daemon.runtimeInstance.update", {
          instanceId: "claude-gui",
          effort: "max",
        }),
      )) as RuntimeReceipt;
      assert.equal(claudeUpdated.instance?.configuration?.effort, "max", JSON.stringify(claudeUpdated));
      const claudeCleared = (await bridge.invoke(
        "daemon.runtimeInstance.update",
        scopedRpcParams("daemon.runtimeInstance.update", {
          instanceId: "claude-gui",
          effort: "",
        }),
      )) as RuntimeReceipt;
      assert.equal(claudeCleared.instance?.configuration?.effort ?? null, null, JSON.stringify(claudeCleared));
      const claudeDeleted = (await bridge.invoke(
        "daemon.runtimeInstance.delete",
        scopedRpcParams("daemon.runtimeInstance.delete", {
          instanceId: "claude-gui",
        }),
      )) as RuntimeReceipt;
      assert.equal(claudeDeleted.deletedInstanceId, "claude-gui", JSON.stringify(claudeDeleted));
      // Codex and agy effort ride the same declaration-driven update write path under their
      // own configuration keys, and an explicit empty value clears each back to its default.
      const codexEffortUpdated = (await bridge.invoke(
        "daemon.runtimeInstance.update",
        scopedRpcParams("daemon.runtimeInstance.update", {
          instanceId: "codex-gui",
          effort: "xhigh",
        }),
      )) as RuntimeReceipt;
      assert.equal(
        codexEffortUpdated.instance?.configuration?.reasoningEffort,
        "xhigh",
        JSON.stringify(codexEffortUpdated),
      );
      const codexEffortCleared = (await bridge.invoke(
        "daemon.runtimeInstance.update",
        scopedRpcParams("daemon.runtimeInstance.update", {
          instanceId: "codex-gui",
          effort: "",
        }),
      )) as RuntimeReceipt;
      assert.equal(
        codexEffortCleared.instance?.configuration?.reasoningEffort ?? null,
        null,
        JSON.stringify(codexEffortCleared),
      );
      const agyCreated = (await bridge.invoke(
        "daemon.runtimeInstance.create",
        scopedRpcParams("daemon.runtimeInstance.create", {
          instanceId: "agy-gui",
          name: "AGY GUI",
          kindId: "agy",
          installationId: agyInstallation.installationId,
          providerId: "google",
          models: ["gemini-3.1-pro-low"],
          defaultModel: "gemini-3.1-pro-low",
          agy: { effort: "high" },
          authMode: "subscription",
        }),
      )) as RuntimeReceipt;
      assert.equal(agyCreated.instance?.configuration?.effort, "high", JSON.stringify(agyCreated));
      const agyEffortUpdated = (await bridge.invoke(
        "daemon.runtimeInstance.update",
        scopedRpcParams("daemon.runtimeInstance.update", {
          instanceId: "agy-gui",
          effort: "low",
        }),
      )) as RuntimeReceipt;
      assert.equal(agyEffortUpdated.instance?.configuration?.effort, "low", JSON.stringify(agyEffortUpdated));
      const agyEffortCleared = (await bridge.invoke(
        "daemon.runtimeInstance.update",
        scopedRpcParams("daemon.runtimeInstance.update", {
          instanceId: "agy-gui",
          effort: "",
        }),
      )) as RuntimeReceipt;
      assert.equal(agyEffortCleared.instance?.configuration?.effort ?? null, null, JSON.stringify(agyEffortCleared));
      const agyDeleted = (await bridge.invoke(
        "daemon.runtimeInstance.delete",
        scopedRpcParams("daemon.runtimeInstance.delete", {
          instanceId: "agy-gui",
        }),
      )) as RuntimeReceipt;
      assert.equal(agyDeleted.deletedInstanceId, "agy-gui", JSON.stringify(agyDeleted));
      const probed = (await bridge.invoke(
        "daemon.runtimeInstance.show",
        scopedRpcParams("daemon.runtimeInstance.show", {
          instanceId: "codex-gui",
          probe: true,
        }),
      )) as RuntimeReceipt;
      assert.equal(probed.instance?.authReadiness?.status, "ready", JSON.stringify(probed));
      assert.equal(probed.instance?.authReadiness?.basis, "metadata", JSON.stringify(probed));
      const deleted = (await bridge.invoke(
        "daemon.runtimeInstance.delete",
        scopedRpcParams("daemon.runtimeInstance.delete", { instanceId: "codex-gui" }),
      )) as RuntimeReceipt;
      assert.equal(deleted.deletedInstanceId, "codex-gui", JSON.stringify(deleted));
      const after = (await bridge.invoke(
        "daemon.runtimeInstance.list",
        scopedRpcParams("daemon.runtimeInstance.list", { all: true }),
      )) as RuntimeReceipt;
      assert.deepEqual(after.instances, []);
      console.info(
        `GUI_RUNTIME_INSTANCE_BEHAVIOR ${JSON.stringify({ listed: true, created: created.instance?.instanceId, shown: shown.instance?.instanceId, updatedName: updated.instance?.name, updatedInstallation: updated.instance?.installationId, updatedModels: updated.instance?.models, updatedDefaultModel: updated.instance?.defaultModel, relisted: relisted.instances?.[0]?.name, claudeEffortCreated: claudeCreated.instance?.configuration?.effort, claudeEffortUpdated: claudeUpdated.instance?.configuration?.effort, claudeEffortCleared: claudeCleared.instance?.configuration?.effort ?? null, codexEffortUpdated: codexEffortUpdated.instance?.configuration?.reasoningEffort, codexEffortCleared: codexEffortCleared.instance?.configuration?.reasoningEffort ?? null, agyEffortCreated: agyCreated.instance?.configuration?.effort, agyEffortUpdated: agyEffortUpdated.instance?.configuration?.effort, agyEffortCleared: agyEffortCleared.instance?.configuration?.effort ?? null, probed: probed.instance?.authReadiness?.status, deleted: deleted.deletedInstanceId })}`,
      );
    } finally {
      await transport.stop();
      await host.close();
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previous.userRoot);
      restoreEnv("HARNESS_DAEMON_ID", previous.daemonId);
      removeTempRepository(parent);
    }
  });

  interface RuntimeReceipt {
    readonly ok?: boolean;
    readonly instances?: ReadonlyArray<{
      readonly instanceId: string;
      readonly name?: string;
      readonly installationId?: string;
      readonly models?: readonly string[];
      readonly defaultModel?: string;
    }>;
    readonly instance?: {
      readonly instanceId: string;
      readonly enabled: boolean;
      readonly name?: string;
      readonly installationId?: string;
      readonly models?: readonly string[];
      readonly defaultModel?: string;
      readonly configuration?: { readonly effort?: string | null; readonly reasoningEffort?: string | null };
      readonly authReadiness?: { readonly status: string; readonly basis?: string };
    };
    readonly deletedInstanceId?: string;
  }
  function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("daemon-autostart-bridge.test.ts", () => {
  const createLocalGuiServiceBridge = __s1_createLocalGuiServiceBridge;

  interface Failure {
    readonly ok: boolean;
    readonly error?: { readonly code: string };
  }

  function resident(daemon: Awaited<ReturnType<typeof startDaemon>>): RunningDaemon {
    if (!("stop" in daemon))
      throw new Error(
        `startDaemon deferred to incumbent pid ${String(daemon.pid)} in a fixture that expects a fresh daemon`,
      );
    return daemon;
  }

  test("GUI bridge is attach-only even when its first request finds no daemon", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-first-attach-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      daemonId = "gui-first-attach";
    const previous = process.env.HARNESS_DAEMON_USER_ROOT,
      previousId = process.env.HARNESS_DAEMON_ID,
      previousEndpoint = process.env.HARNESS_DAEMON_ENDPOINT,
      previousTmp = process.env.TMPDIR;
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    process.env.TMPDIR = "/tmp";
    signInPolicyTestUser(userRoot, "person-gui", [daemonId], "admin");
    const daemon = resident(await startDaemon({ daemonId, userRoot }));
    try {
      assert.equal(
        (
          await requestDaemonJsonRpcAt(
            daemon.endpoint,
            "daemon.repo.bootstrap",
            { rootDir, repoId: "gui-first-attach", personId: "person-gui", displayName: "GUI Attach" },
            1_000,
          )
        ).ok,
        true,
      );
      await daemon.stop();
      const failure = (await createLocalGuiServiceBridge().invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", {
          repoId: "gui-first-attach",
        }),
      )) as Failure;
      assert.equal(failure.ok, false);
      assert.equal(failure.error?.code, "daemon_unavailable");
      assert.equal(readDaemonPid(userRoot, daemonId), null, "a first GUI request must not spawn a daemon");
    } finally {
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previous);
      restoreEnv("HARNESS_DAEMON_ID", previousId);
      restoreEnv("HARNESS_DAEMON_ENDPOINT", previousEndpoint);
      restoreEnv("TMPDIR", previousTmp);
      await daemon.stop().catch(() => undefined);
      removeTempRepository(parent);
    }
  });

  test("GUI bridge reuses a resident daemon and does not respawn it after an explicit stop", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-resident-attach-")),
      rootDir = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      daemonId = "gui-resident-attach";
    const previous = process.env.HARNESS_DAEMON_USER_ROOT,
      previousId = process.env.HARNESS_DAEMON_ID,
      previousEndpoint = process.env.HARNESS_DAEMON_ENDPOINT,
      previousTmp = process.env.TMPDIR;
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    process.env.TMPDIR = "/tmp";
    signInPolicyTestUser(userRoot, "person-gui", [daemonId], "admin");
    const daemon = resident(await startDaemon({ daemonId, userRoot }));
    try {
      assert.equal(
        (
          await requestDaemonJsonRpcAt(
            daemon.endpoint,
            "daemon.repo.bootstrap",
            { rootDir, repoId: "gui-resident-attach", personId: "person-gui", displayName: "GUI Attach" },
            1_000,
          )
        ).ok,
        true,
      );
      const bridge = createLocalGuiServiceBridge(),
        beforePid = readDaemonPid(userRoot, daemonId);
      assert.ok(beforePid);
      assert.equal(
        (await bridge.invoke("repo.tasks.list", scopedRpcParams("repo.tasks.list", { repoId: "gui-resident-attach" })))
          .ok,
        true,
      );
      assert.equal(readDaemonPid(userRoot, daemonId), beforePid, "attaching must not replace the resident generation");
      await daemon.stop();
      const stopped = (await bridge.invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", { repoId: "gui-resident-attach" }),
      )) as Failure;
      assert.equal(stopped.ok, false);
      assert.equal(stopped.error?.code, "daemon_unavailable");
      assert.equal(
        readDaemonPid(userRoot, daemonId),
        null,
        "a stopped daemon must remain stopped while the GUI is open",
      );
    } finally {
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previous);
      restoreEnv("HARNESS_DAEMON_ID", previousId);
      restoreEnv("HARNESS_DAEMON_ENDPOINT", previousEndpoint);
      restoreEnv("TMPDIR", previousTmp);
      await daemon.stop().catch(() => undefined);
      removeTempRepository(parent);
    }
  });

  function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("daemon-host-root-guard.test.ts", () => {
  const createLocalGuiServiceBridge = __s2_createLocalGuiServiceBridge;

  test("GUI worktree stays attach-only when absent then reuses a canonical resident", async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-gui-host-root-")),
      rootDir = path.join(parent, "repo"),
      worktree = path.join(rootDir, ".worktrees", "feature"),
      userRoot = path.join(parent, "user"),
      daemonId = "gui-host-root",
      previousRoot = process.env.HARNESS_DAEMON_USER_ROOT,
      previousId = process.env.HARNESS_DAEMON_ID,
      previousEndpoint = process.env.HARNESS_DAEMON_ENDPOINT,
      previousTmp = process.env.TMPDIR;
    process.env.HARNESS_DAEMON_USER_ROOT = userRoot;
    process.env.HARNESS_DAEMON_ID = daemonId;
    delete process.env.HARNESS_DAEMON_ENDPOINT;
    process.env.TMPDIR = "/tmp";
    signInPolicyTestUser(userRoot, "person-gui", [daemonId], "admin");
    const daemon = resident(await startDaemon({ daemonId, userRoot }));
    try {
      const bootstrapped = await requestDaemonJsonRpcAt(
        daemon.endpoint,
        "daemon.repo.bootstrap",
        { rootDir, repoId: "gui-host-root", personId: "person-gui", displayName: "GUI Host Root" },
        1_000,
      );
      assert.equal(bootstrapped.ok, true, JSON.stringify(bootstrapped));
      mkdirSync(path.join(rootDir, ".git", "worktrees", "feature"), { recursive: true });
      mkdirSync(worktree, { recursive: true });
      writeFileSync(path.join(worktree, ".git"), "gitdir: ../../.git/worktrees/feature\n", "utf8");
      writeFileSync(path.join(rootDir, ".git", "worktrees", "feature", "commondir"), "../..\n", "utf8");

      const canonical = await createLocalGuiServiceBridge().invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", { repoId: "gui-host-root" }),
      );
      assert.equal(canonical.ok, true, JSON.stringify(canonical));
      const canonicalPid = readDaemonPid(userRoot, daemonId);
      assert.ok(canonicalPid, "the operator-started canonical resident must be reachable");
      const reused = await createLocalGuiServiceBridge().invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", { repoId: "gui-host-root" }),
      );
      assert.equal(reused.ok, true, JSON.stringify(reused));
      assert.equal(readDaemonPid(userRoot, daemonId), canonicalPid, "the worktree must reuse the canonical resident");
      await daemon.stop();
      const refusal = (await createLocalGuiServiceBridge().invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", {
          repoId: "gui-host-root",
        }),
      )) as Failure;
      assert.equal(refusal.error?.code, "daemon_unavailable", JSON.stringify(refusal));
      assert.equal(readDaemonPid(userRoot, daemonId), null, "the worktree must not claim the daemon slot");
      context.diagnostic(
        `operator-started canonical pid=${canonicalPid}; worktree reused it; post-stop refusal=${refusal.error?.code}`,
      );
    } finally {
      restoreEnv("HARNESS_DAEMON_USER_ROOT", previousRoot);
      restoreEnv("HARNESS_DAEMON_ID", previousId);
      restoreEnv("HARNESS_DAEMON_ENDPOINT", previousEndpoint);
      restoreEnv("TMPDIR", previousTmp);
      await daemon.stop().catch(() => undefined);
      removeTempRepository(parent);
    }
  });

  interface Failure {
    readonly error?: { readonly code: string };
  }

  function resident(daemon: Awaited<ReturnType<typeof startDaemon>>): RunningDaemon {
    if (!Reflect.has(daemon, "stop")) throw new Error(`fixture unexpectedly deferred to pid ${String(daemon.pid)}`);
    return daemon as RunningDaemon;
  }

  function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("repository-read-failure.integration.test.ts", () => {
  async function taskList(rootDir: string, env: NodeJS.ProcessEnv) {
    const child = spawn(
      process.execPath,
      [path.resolve("packages/cli/src/index.ts"), "--root", rootDir, "task", "list", "--json"],
      { env },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.ok(stdout.trim(), stderr);
    return { exit, receipt: JSON.parse(stdout) };
  }

  test("CLI query-only task list and GUI reads reject an unavailable canonical repository", async () => {
    const fixture = await startGuiResidentDaemonFixture({
      task: { taskId: "task_read_failure", title: "Read failure", presetId: "docs-task" },
      beforeRestart: async (rootDir: string) => {
        const db = new DatabaseSync(path.join(rootDir, ".harness/store/generations/3/ledger.sqlite"));
        try {
          const row = db
            .prepare(
              "SELECT revision, event_json FROM event WHERE json_extract(event_json, '$.schema') = 'task-bootstrap-event/v1'",
            )
            .get() as { revision: number; event_json: string };
          assert.ok(row, "fixture must corrupt a real task bootstrap event");
          const event = JSON.parse(row.event_json);
          event.eventId = "";
          db.prepare("UPDATE event SET event_json = ? WHERE revision = ?").run(JSON.stringify(event), row.revision);
        } finally {
          db.close();
        }
        removeTempRepository(path.join(rootDir, ".harness/cache"));
      },
    });
    const previous = { ...process.env };
    try {
      Object.assign(process.env, fixture.env);
      const cli = await taskList(fixture.rootDir, { ...process.env });
      const status = await requestDaemonJsonRpcAt(fixture.endpoint, "daemon.status", {});
      assert.equal((status.repos as { state: string }[])[0]!.state, "unavailable");
      assert.equal((status.repos as { projectionReadable: boolean }[])[0]!.projectionReadable, false);
      assert.notEqual(cli.exit, 0, JSON.stringify(cli.receipt));
      assert.equal(cli.receipt.ok, false);
      assert.equal(cli.receipt.code, "repo_unavailable");
      assert.match(JSON.stringify(cli.receipt), /task bootstrap event identity is invalid/);
      assert.equal(cli.receipt.rows, undefined);
      const gui = await createLocalGuiServiceBridge().invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", { repoId: fixture.repoId }),
      );
      assert.equal(gui.ok, false);
      assert.equal(gui.code, "repo_unavailable");
      assert.match(JSON.stringify(gui), /task bootstrap event identity is invalid/);
    } finally {
      for (const key of Object.keys(fixture.env)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await fixture.stop();
    }
  });

  test("a genuinely empty canonical repository succeeds through CLI and GUI", async () => {
    const fixture = await startGuiResidentDaemonFixture();
    const previous = { ...process.env };
    try {
      Object.assign(process.env, fixture.env);
      const cli = await taskList(fixture.rootDir, { ...process.env });
      assert.equal(cli.exit, 0);
      assert.equal(cli.receipt.ok, true);
      assert.deepEqual(cli.receipt.rows, []);
      const gui = await createLocalGuiServiceBridge().invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", { repoId: fixture.repoId }),
      );
      assert.equal(gui.ok, true);
      assert.deepEqual(gui.rows, []);
      assert.deepEqual(gui.invalidRows, []);
    } finally {
      for (const key of Object.keys(fixture.env)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await fixture.stop();
    }
  });

  test("CLI and GUI preserve authorization refusal for an attached repository", async () => {
    const fixture = await startGuiResidentDaemonFixture();
    const previous = { ...process.env };
    try {
      fixture.keycloak.account("person-denied");
      signInAt(fixture.userRoot, "person-denied", []);
      Object.assign(process.env, fixture.env);
      const cli = await taskList(fixture.rootDir, { ...process.env });
      assert.notEqual(cli.exit, 0);
      assert.equal(cli.receipt.ok, false);
      assert.equal(cli.receipt.code, "authorization_denied");
      assert.equal(cli.receipt.rows, undefined);
      const gui = await createLocalGuiServiceBridge().invoke(
        "repo.tasks.list",
        scopedRpcParams("repo.tasks.list", { repoId: fixture.repoId }),
      );
      assert.equal(gui.ok, false);
      assert.equal(gui.code, "authorization_denied");
      assert.equal(gui.rows, undefined);
    } finally {
      for (const key of Object.keys(fixture.env)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await fixture.stop();
    }
  });
});

describe("gui-upgrade-profile-migration.integration.test.ts", () => {
  const workspaceRoot = path.resolve(import.meta.dirname, "../../..");

  function spawnElectronRunner(runnerPath: string, appDataDir: string, phase: string): string {
    const env = { ...process.env, APPDATA: appDataDir, HA_TEST_APPDATA: appDataDir, HA_TEST_PHASE: phase };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.HARNESS_EXECUTION_CREDENTIAL;
    const result = spawnSync(
      electronPath as unknown as string,
      [runnerPath, "--no-sandbox", "--headless", "--disable-gpu", "--disable-dev-shm-usage"],
      {
        cwd: workspaceRoot,
        env,
        encoding: "utf8",
        timeout: 45_000,
      },
    );
    assert.equal(result.status, 0, `Phase ${phase} exited ${result.status}: ${result.stderr}\n${result.stdout}`);
    const marker = "HA_MIGRATION_RESULT=";
    const line = result.stdout.split(/\r?\n/u).find((entry) => entry.startsWith(marker));
    assert.ok(line, `Missing ${marker} in stdout for ${phase}: ${result.stdout}\n${result.stderr}`);
    return line.slice(marker.length);
  }

  function writeUpgradeRunner(
    runnerPath: string,
    options: {
      readonly legacyItems: ReadonlyArray<readonly [string, string]>;
      readonly newerTargetItems?: ReadonlyArray<readonly [string, string]>;
      readonly partialFailureItems?: ReadonlyArray<readonly [string, string]>;
      readonly deleteAfterUpgradeKey: string;
      readonly markerFileName: string;
    },
  ): void {
    const channelUrl = pathToFileURL(path.join(workspaceRoot, "packages/gui/src/main/gui-launch-channel.ts")).href;
    const migrationUrl = pathToFileURL(
      path.join(workspaceRoot, "packages/gui/src/main/legacy-profile-migration.ts"),
    ).href;
    const windowConfigUrl = pathToFileURL(path.join(workspaceRoot, "packages/gui/src/main/window-config.ts")).href;

    writeFileSync(
      runnerPath,
      `
  import { app, BrowserWindow, session } from "electron";
  import { existsSync } from "node:fs";
  import path from "node:path";
  import { applyGuiAppIdentity } from ${JSON.stringify(channelUrl)};
  import { migrateLegacyElectronProfile } from ${JSON.stringify(migrationUrl)};
  import { storageMigrationShimPath } from ${JSON.stringify(windowConfigUrl)};

  const appDataDir = process.env.HA_TEST_APPDATA;
  const phase = process.env.HA_TEST_PHASE;
  const legacyItems = ${JSON.stringify(options.legacyItems)};
  const newerTargetItems = ${JSON.stringify(options.newerTargetItems ?? [])};
  const partialFailureItems = ${JSON.stringify(options.partialFailureItems ?? [])};
  const deleteAfterUpgradeKey = ${JSON.stringify(options.deleteAfterUpgradeKey)};
  const markerFileName = ${JSON.stringify(options.markerFileName)};
  let interceptMigrationWrite = phase === "partial_failure_launch";

  app.setActivationPolicy?.("accessory");
  app.setPath("appData", appDataDir);
  app.on("window-all-closed", () => {});

  app.on("web-contents-created", (_event, contents) => {
    if (interceptMigrationWrite && contents.session === session.defaultSession) {
      const origExec = contents.executeJavaScript.bind(contents);
      contents.executeJavaScript = async () => {
        await origExec(
          "((items) => { for (const [k, v] of items) { if (localStorage.getItem(k) === null) localStorage.setItem(k, v); } })(" +
            JSON.stringify(partialFailureItems) +
            ")",
        );
        throw new Error("Injected partial-write migration interruption");
      };
    }
  });

  async function writeLocalStorageItems(targetSession, items) {
    const win = new BrowserWindow({
      show: false,
      focusable: false,
      webPreferences: {
        offscreen: true,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        ...(targetSession ? { session: targetSession } : {}),
      },
    });
    await win.loadFile(storageMigrationShimPath());
    await win.webContents.executeJavaScript(
      "((items) => { for (const [k, v] of items) localStorage.setItem(k, v); })(" + JSON.stringify(items) + ")",
    );
    await (targetSession ?? session.defaultSession).flushStorageData();
    win.close();
  }

  async function readAllLocalStorage(targetSession) {
    const win = new BrowserWindow({
      show: false,
      focusable: false,
      webPreferences: {
        offscreen: true,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        ...(targetSession ? { session: targetSession } : {}),
      },
    });
    await win.loadFile(storageMigrationShimPath());
    const dump = await win.webContents.executeJavaScript(\`(() => {
      const out = {};
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k !== null) out[k] = localStorage.getItem(k);
      }
      return out;
    })()\`);
    win.close();
    return dump;
  }

  async function deleteLocalStorageKey(key) {
    const win = new BrowserWindow({
      show: false,
      focusable: false,
      webPreferences: { offscreen: true, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
    });
    await win.loadFile(storageMigrationShimPath());
    await win.webContents.executeJavaScript("localStorage.removeItem(" + JSON.stringify(key) + ")");
    await session.defaultSession.flushStorageData();
    win.close();
  }

  async function runPhase() {
    if (phase === "seed_legacy") {
      app.setPath("userData", path.join(appDataDir, "Electron"));
      await app.whenReady();
      await writeLocalStorageItems(undefined, legacyItems);
      console.log("HA_MIGRATION_RESULT=" + JSON.stringify({ seeded: true }));
      app.exit(0);
      return;
    }

    applyGuiAppIdentity(app, process.platform, process.env);
    await app.whenReady();
    const userData = app.getPath("userData");

    if (phase === "seed_target_newer") {
      await writeLocalStorageItems(undefined, newerTargetItems);
      console.log("HA_MIGRATION_RESULT=" + JSON.stringify({ userData, seededTarget: true }));
      app.exit(0);
      return;
    }

    if (phase === "partial_failure_launch") {
      let rejected = false;
      let errorMessage = "";
      try {
        await migrateLegacyElectronProfile();
      } catch (error) {
        rejected = true;
        errorMessage = error instanceof Error ? error.message : String(error);
      } finally {
        interceptMigrationWrite = false;
      }
      await session.defaultSession.flushStorageData();
      const dump = await readAllLocalStorage(undefined);
      console.log(
        "HA_MIGRATION_RESULT=" +
          JSON.stringify({
            userData,
            rejected,
            errorMessage,
            targetDbExists: existsSync(path.join(userData, "Local Storage", "leveldb")),
            markerExists: existsSync(path.join(userData, markerFileName)),
            dump,
          }),
      );
      app.exit(0);
      return;
    }

    const migrationResult = await migrateLegacyElectronProfile();
    const dump = await readAllLocalStorage(undefined);
    if (phase === "upgrade_launch_1" || phase === "restart_recovery") {
      await deleteLocalStorageKey(deleteAfterUpgradeKey);
    }
    console.log(
      "HA_MIGRATION_RESULT=" +
        JSON.stringify({
          userData,
          migrationResult,
          markerExists: existsSync(path.join(userData, markerFileName)),
          dump,
        }),
    );
    app.exit(0);
  }

  runPhase().catch((err) => {
    console.error(err);
    app.exit(1);
  });
  `,
      "utf8",
    );
  }

  test(
    "F3 integration: real Chromium profile upgrade migrates pre-existing favorites and terminal layouts once while excluding third-party Electron data",
    { timeout: 120_000 },
    async (t) => {
      const runtime = resolveE2EProbeElectronForTest(workspaceRoot);
      if (!runtime.available) {
        t.skip(runtime.reason ?? "Electron runtime unavailable.");
        return;
      }
      t.after(runtime.close);

      const tempRoot = mkdtempSync(path.join(os.tmpdir(), "ha-upgrade-mig-"));
      t.after(() => removeTempRepository(tempRoot));

      const appDataDir = path.join(tempRoot, "AppData");
      const legacyDir = path.join(appDataDir, "Electron");
      const targetDir = path.join(appDataDir, "Harness Anything");
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(path.join(legacyDir, "third-party-marker.txt"), "keep-in-electron-dir", "utf8");

      const runnerPath = path.join(tempRoot, "runner.mjs");
      const favoritesKey = "harness:gui:favorites:repo-upgrade";
      const favoritesVal = JSON.stringify(["task_alpha", "task_beta"]);
      const terminalLayoutKey = "harness:gui:terminal-layout";
      const terminalLayoutVal = JSON.stringify({
        version: 1,
        repos: { "repo-upgrade": { activeGroupId: "group-1", groups: [] } },
      });

      writeUpgradeRunner(runnerPath, {
        legacyItems: [
          [favoritesKey, favoritesVal],
          [terminalLayoutKey, terminalLayoutVal],
          ["other-app:auth-token", "must-not-migrate"],
        ],
        deleteAfterUpgradeKey: favoritesKey,
        markerFileName: "legacy-profile-migration.json",
      });

      const seeded = JSON.parse(spawnElectronRunner(runnerPath, appDataDir, "seed_legacy")) as { seeded: boolean };
      assert.equal(seeded.seeded, true);
      writeFileSync(path.join(legacyDir, "Cookies"), "third-party-cookie-blob", "utf8");

      const launch1 = JSON.parse(spawnElectronRunner(runnerPath, appDataDir, "upgrade_launch_1")) as {
        userData: string;
        migrationResult: { status: string; copiedCount: number };
        markerExists: boolean;
        dump: Record<string, string>;
      };
      assert.equal(path.resolve(launch1.userData), path.resolve(targetDir));
      assert.deepEqual(launch1.migrationResult, { status: "migrated", copiedCount: 2 });
      assert.equal(launch1.markerExists, true);
      assert.equal(launch1.dump[favoritesKey], favoritesVal);
      assert.equal(launch1.dump[terminalLayoutKey], terminalLayoutVal);
      assert.equal(launch1.dump["other-app:auth-token"], undefined);
      assert.equal(existsSync(path.join(targetDir, "third-party-marker.txt")), false);
      if (existsSync(path.join(targetDir, "Cookies"))) {
        assert.notEqual(readFileSync(path.join(targetDir, "Cookies"), "utf8"), "third-party-cookie-blob");
      }

      // Second launch must be idempotent: user removal of favorites stays deleted and is not re-copied from legacy Electron dir.
      const launch2 = JSON.parse(spawnElectronRunner(runnerPath, appDataDir, "upgrade_launch_2")) as {
        userData: string;
        migrationResult: { status: string; copiedCount: number };
        dump: Record<string, string>;
      };
      assert.deepEqual(launch2.migrationResult, { status: "skipped", copiedCount: 0 });
      assert.equal(launch2.dump[favoritesKey], undefined);
      assert.equal(launch2.dump[terminalLayoutKey], terminalLayoutVal);
      assert.equal(launch2.dump["other-app:auth-token"], undefined);
      assert.equal(readFileSync(path.join(legacyDir, "third-party-marker.txt"), "utf8"), "keep-in-electron-dir");
    },
  );

  test(
    "F3 integration: partial Chromium migration exposes error, recovers missing keys on restart without clobbering newer keys, and preserves post-completion deletes",
    { timeout: 120_000 },
    async (t) => {
      const runtime = resolveE2EProbeElectronForTest(workspaceRoot);
      if (!runtime.available) {
        t.skip(runtime.reason ?? "Electron runtime unavailable.");
        return;
      }
      t.after(runtime.close);

      const tempRoot = mkdtempSync(path.join(os.tmpdir(), "ha-upgrade-mig-retry-"));
      t.after(() => removeTempRepository(tempRoot));

      const appDataDir = path.join(tempRoot, "AppData");
      const targetDir = path.join(appDataDir, "Harness Anything");
      const runnerPath = path.join(tempRoot, "runner.mjs");

      const favoritesKey = "harness:gui:favorites:repo-retry";
      const favoritesLegacyVal = JSON.stringify(["task_legacy"]);
      const favoritesNewerVal = JSON.stringify(["task_newer_override"]);
      const partialKey = "harness:gui:recent-repo";
      const partialVal = "repo-legacy-partial";
      const terminalLayoutKey = "harness:gui:terminal-layout";
      const terminalLayoutVal = JSON.stringify({
        version: 1,
        repos: { "repo-retry": { activeGroupId: "group-recovered", groups: [] } },
      });

      writeUpgradeRunner(runnerPath, {
        legacyItems: [
          [favoritesKey, favoritesLegacyVal],
          [partialKey, partialVal],
          [terminalLayoutKey, terminalLayoutVal],
          ["other-app:auth-token", "must-not-migrate"],
        ],
        newerTargetItems: [[favoritesKey, favoritesNewerVal]],
        partialFailureItems: [[partialKey, partialVal]],
        deleteAfterUpgradeKey: partialKey,
        markerFileName: "legacy-profile-migration.json",
      });

      const seeded = JSON.parse(spawnElectronRunner(runnerPath, appDataDir, "seed_legacy")) as { seeded: boolean };
      assert.equal(seeded.seeded, true);

      const seededTarget = JSON.parse(spawnElectronRunner(runnerPath, appDataDir, "seed_target_newer")) as {
        seededTarget: boolean;
      };
      assert.equal(seededTarget.seededTarget, true);

      // Partial write throws during migration: failure must be exposed, target DB remains intact,
      // no completion marker may be written, and partial/newer data stays safe for recovery.
      const failedLaunch = JSON.parse(spawnElectronRunner(runnerPath, appDataDir, "partial_failure_launch")) as {
        rejected: boolean;
        errorMessage: string;
        targetDbExists: boolean;
        markerExists: boolean;
        dump: Record<string, string>;
      };
      assert.equal(failedLaunch.rejected, true);
      assert.match(failedLaunch.errorMessage, /Injected partial-write migration interruption/u);
      assert.equal(failedLaunch.targetDbExists, true);
      assert.equal(failedLaunch.markerExists, false);
      assert.equal(failedLaunch.dump[favoritesKey], favoritesNewerVal);
      assert.equal(failedLaunch.dump[partialKey], partialVal);
      assert.equal(failedLaunch.dump[terminalLayoutKey], undefined);

      // Restart after failure: target DB already exists on disk, so migration must still recover
      // missing terminalLayoutKey without overwriting newer favoritesNewerVal, then delete partialKey.
      const recoveryLaunch = JSON.parse(spawnElectronRunner(runnerPath, appDataDir, "restart_recovery")) as {
        userData: string;
        migrationResult: { status: string; copiedCount: number };
        markerExists: boolean;
        dump: Record<string, string>;
      };
      assert.equal(path.resolve(recoveryLaunch.userData), path.resolve(targetDir));
      assert.deepEqual(recoveryLaunch.migrationResult, { status: "migrated", copiedCount: 1 });
      assert.equal(recoveryLaunch.markerExists, true);
      assert.equal(recoveryLaunch.dump[favoritesKey], favoritesNewerVal);
      assert.equal(recoveryLaunch.dump[partialKey], partialVal);
      assert.equal(recoveryLaunch.dump[terminalLayoutKey], terminalLayoutVal);
      assert.equal(recoveryLaunch.dump["other-app:auth-token"], undefined);

      // Next restart after confirmed completion must skip and NOT resurrect user-deleted partialKey.
      const postCompletionLaunch = JSON.parse(
        spawnElectronRunner(runnerPath, appDataDir, "post_completion_restart"),
      ) as {
        migrationResult: { status: string; copiedCount: number };
        markerExists: boolean;
        dump: Record<string, string>;
      };
      assert.deepEqual(postCompletionLaunch.migrationResult, { status: "skipped", copiedCount: 0 });
      assert.equal(postCompletionLaunch.markerExists, true);
      assert.equal(postCompletionLaunch.dump[favoritesKey], favoritesNewerVal);
      assert.equal(postCompletionLaunch.dump[terminalLayoutKey], terminalLayoutVal);
      assert.equal(postCompletionLaunch.dump[partialKey], undefined);
      assert.equal(postCompletionLaunch.dump["other-app:auth-token"], undefined);
    },
  );
});
