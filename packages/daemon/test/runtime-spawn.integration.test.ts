// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import { cmdShellInvocation, makeTaskEventReader, makeTaskEventStore } from "@harness-anything/storage";
import { waitForArrival, waitForDurableValue, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instance-store.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import type { RuntimeInstanceSummary } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  appendRuntimeWorkerRecord,
  dispatchStreamPath,
  readDispatchStream,
} from "../src/daemon-host/dispatch-stream.ts";
import { validateRuntimeSpawnReceipt } from "../src/daemon-host/gui-s3-control.ts";
import {
  canonicalRoot,
  makeDaemonCommandReceipt,
  validateDaemonGuiCommandReceipt,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RuntimeProcess } from "../src/daemon-host/runtime-spawn-types.ts";
import { git, rpc } from "./fixtures/runtime-ingress.ts";
import {
  type FixtureDispatchPersistence,
  fixtureRuntimeProcess,
  recordStoppedFixtureContainment,
} from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  registerSettledBootstrappedDaemonRepo,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";

const definition: AgentDefinitionSnapshot = {
  schema: "agent-definition-snapshot/v1",
  configVersion: 1,
  instanceId: "codex-review",
  installationId: "installation-codex",
  kindId: "codex",
  providerId: "openai",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  endpointKind: "custom",
  baseUrlHash: "sha256:289d412cd8961bf0",
  authMode: "api-key",
};
const definitionForNotice: AgentDefinitionSnapshot = {
  ...definition,
  instanceId: "codex-github-notice",
  installationId: "installation-codex-notice",
  kindId: "codex",
  providerId: "openai",
  model: "gpt-5.6-sol",
  reasoningEffort: null,
  endpointKind: "official",
  baseUrlHash: null,
  authMode: "subscription",
};

test("runtime spawn maps the GUI Claude kind to a canonical claude-compatible installation", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-spawn-claude-"));
  try {
    git(root, "init", "-q");
    git(root, "config", "user.name", "Spawn Test");
    git(root, "config", "user.email", "spawn@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "base");
    const claudeDefinition: AgentDefinitionSnapshot = {
      ...definition,
      instanceId: "claude-review",
      installationId: "installation-claude",
      kindId: "claude",
      providerId: "anthropic",
      model: "claude-fable-5",
      reasoningEffort: null,
      endpointKind: "official",
      baseUrlHash: null,
      authMode: "subscription",
    };
    const claudeInstallation: RuntimeInstallationWitness = {
      installationId: claudeDefinition.installationId,
      kindId: claudeDefinition.kindId,
      executablePath: "/opt/witnessed/claude",
      // Claude's launch contract declares a CLI floor; the shared 1.0.0 belongs to no provider.
      version: "2.1.305 (Claude Code)",
      observedAt: "2026-08-14T00:00:00.000Z",
    };
    const claudeInstance: RuntimeInstanceSummary = {
      schemaVersion: 2,
      instanceId: claudeDefinition.instanceId,
      name: "Claude Review",
      kindId: "claude",
      installationId: claudeDefinition.installationId,
      providerId: claudeDefinition.providerId,
      models: [claudeDefinition.model],
      defaultModel: claudeDefinition.model,
      enabled: true,
      permissionMode: "workspace-write",
      authMode: "subscription",
      authState: "authenticated",
      authReadiness: { status: "ready", code: null, hint: null },
      isolationState: "enforced",
      configuration: {},
    };
    let executablePath: string | undefined, launchedPrompt: string | undefined;
    const cell = await openRepoCell({
      repoId: workspaceId("runtime-spawn-claude"),
      rootDir: canonicalRoot(root),
      ownerId: "spawn-test",
      runtimeInstances: () => [claudeInstance],
      prepareRuntimeLaunch: (_instanceId, request) => ({
        ...((launchedPrompt = request.prompt), {}),
        definition: claudeDefinition,
        installation: claudeInstallation,
        executablePath: claudeInstallation.executablePath,
        args: ["-p", "--verbose", "--output-format", "stream-json", "--model", claudeDefinition.model],
        env: { HOME: "/isolated/claude-review/home" },
        cwd: request.cwd,
        prompt: request.prompt,
      }),
      runtimeLaunch: (input) => {
        executablePath = input.executablePath;
        return {
          pid: 124,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        };
      },
    });
    try {
      const receipt = await cell.spawnRuntime(
        {
          runtimeInstanceId: "claude-review",
          cwd: { scope: "repo-root" },
          prompt: "Inspect the repository",
          taskId: null,
          dispatchKey: "spawn-claude-once",
        },
        withPolicyGroup(
          {
            actor: { principal: { personId: "person-spawn" }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(receipt.outcome, "applied");
      assert.equal(executablePath, "/opt/witnessed/claude");
      // A direct prompt with neither task nor agent declaration is passed through verbatim.
      assert.equal(launchedPrompt, "Inspect the repository");
    } finally {
      await cell.close();
    }
  } finally {
    removeTempRepository(root);
  }
});

test("runtime spawn rejects unattended zcode modes that require a permission client", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-spawn-zcode-permission-"));
  let launchCount = 0;
  try {
    git(root, "init", "-q");
    git(root, "config", "user.name", "Spawn Test");
    git(root, "config", "user.email", "spawn@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "base");
    const zcodeDefinition: AgentDefinitionSnapshot = {
        ...definition,
        instanceId: "zcode-review",
        installationId: "installation-zcode",
        kindId: "zcode",
        providerId: "zai",
        model: "glm-5",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
      },
      zcodeInstallation: RuntimeInstallationWitness = {
        installationId: zcodeDefinition.installationId,
        kindId: zcodeDefinition.kindId,
        executablePath: "/opt/witnessed/zcode",
        version: "0.16.5",
        observedAt: "2026-09-12T00:00:00.000Z",
      },
      instance = {
        schemaVersion: 2 as const,
        instanceId: zcodeDefinition.instanceId,
        name: "ZCode Review",
        installationId: zcodeDefinition.installationId,
        providerId: zcodeDefinition.providerId,
        models: [zcodeDefinition.model],
        defaultModel: zcodeDefinition.model,
        enabled: true,
        permissionMode: "bypass" as const,
        authMode: "subscription" as const,
        authState: "authenticated" as const,
        authReadiness: { status: "ready" as const, code: null, hint: null },
        isolationState: "enforced" as const,
        configuration: {},
        kindId: "zcode",
      },
      cell = await openRepoCell({
        repoId: workspaceId("runtime-spawn-zcode-permission"),
        rootDir: canonicalRoot(root),
        ownerId: "spawn-test",
        runtimeInstances: () => [instance],
        prepareRuntimeLaunch: (_instanceId, request) => ({
          definition: zcodeDefinition,
          installation: zcodeInstallation,
          executablePath: zcodeInstallation.executablePath,
          args: ["--mode", request.permissionMode === "bypass" ? "yolo" : "edit"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: () => {
          launchCount += 1;
          return {
            pid: 125,
            onOutput: () => undefined,
            onErrorOutput: () => undefined,
            onExit: () => undefined,
            terminate: () => undefined,
          };
        },
      }),
      binding = withPolicyGroup(
        {
          actor: { principal: { personId: "person-spawn" }, executor: null },
          source: "local" as const,
        },
        "admin",
      );
    try {
      await assert.rejects(
        cell.spawnRuntime(
          {
            runtimeInstanceId: instance.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Review the repository",
            permissionMode: "workspace-write",
            taskId: null,
            dispatchKey: "spawn-zcode-edit",
          },
          binding,
        ),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "zcode_unattended_permission_mode_unsupported" &&
          /interactive permission client.*runtime that supports unattended workspace-write or read-only/su.test(
            error.message,
          ),
      );
      assert.equal(launchCount, 0);
      const bypass = await cell.spawnRuntime(
        {
          runtimeInstanceId: instance.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Review the repository",
          permissionMode: "bypass",
          taskId: null,
          dispatchKey: "spawn-zcode-yolo",
        },
        binding,
      );
      assert.equal(bypass.outcome, "applied");
      assert.equal(launchCount, 1);
    } finally {
      await cell.close();
    }
  } finally {
    removeTempRepository(root);
  }
});

test("runtime spawn resolves command model, Agent model, then instance default without silent fallback", async (context) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-agent-model-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    executablePath = writeProviderExecutable(path.join(parent, "codex-agent-model-stub.mjs"), "process.exit(0)\n"),
    repoId = "runtime-agent-model",
    models = ["instance-default", "agent-declared", "command-override", "gpt-5.6-sol", "Deepseek-V4.1-Flash"] as const,
    runtimeInstallation = {
      installationId: "installation-codex-agent-model",
      kindId: "codex" as const,
      executablePath,
      version: "1.0.0",
      observedAt: "2026-08-20T00:00:00.000Z",
    },
    runtimeInstallationB = { ...runtimeInstallation, installationId: "installation-codex-agent-model-b" },
    runtimeInstallationNotReady = { ...runtimeInstallation, installationId: "installation-codex-not-ready" },
    runtimeInstallationUnchecked = { ...runtimeInstallation, installationId: "installation-codex-unchecked-not-ready" },
    claudeInstallation = {
      ...runtimeInstallation,
      installationId: "installation-claude-agent-model",
      kindId: "claude" as const,
      version: "2.1.305 (Claude Code)",
    },
    agyInstallation = {
      ...runtimeInstallation,
      installationId: "installation-agy-agent-model",
      kindId: "agy" as const,
    };
  mkdirSync(root);
  initIngressRepo(root, 4306);
  const probed: string[] = [],
    unavailableReadiness = {
      status: "not-ready" as const,
      code: "runtime_subscription_required",
      hint: "Subscription is not ready.",
    },
    instances = openRuntimeInstanceStore({
      userRoot,
      discover: () => [
        runtimeInstallation,
        runtimeInstallationB,
        runtimeInstallationNotReady,
        runtimeInstallationUnchecked,
        claudeInstallation,
        agyInstallation,
      ],
      subscriptionReady: ({ env }) => {
        const instanceId = path.basename(path.dirname(path.dirname(env.CODEX_HOME ?? "")));
        probed.push(instanceId);
        return ["codex-not-ready", "codex-unchecked-not-ready"].includes(instanceId)
          ? unavailableReadiness
          : { status: "ready", code: null, hint: null };
      },
    });
  instances.create({
    schemaVersion: 2,
    instanceId: "codex-agent-model",
    name: "Codex Agent Model",
    kindId: "codex",
    installationId: runtimeInstallation.installationId,
    providerId: "openai",
    models: [...models],
    defaultModel: "instance-default",
    enabled: true,
    codex: {},
    isolationState: "enforced",
    auth: { mode: "subscription" },
  });
  instances.create({
    schemaVersion: 2,
    instanceId: "codex-agent-model-b",
    name: "Codex Agent Model B",
    kindId: "codex",
    installationId: runtimeInstallationB.installationId,
    providerId: "openai",
    models: [...models],
    defaultModel: "instance-default",
    enabled: true,
    codex: {},
    isolationState: "enforced",
    auth: { mode: "subscription" },
  });
  instances.create({
    schemaVersion: 2,
    instanceId: "codex-not-ready",
    name: "Codex Not Ready",
    kindId: "codex",
    installationId: runtimeInstallationNotReady.installationId,
    providerId: "openai",
    models: ["not-ready-only"],
    defaultModel: "not-ready-only",
    enabled: true,
    codex: {},
    isolationState: "enforced",
    auth: { mode: "subscription" },
  });
  instances.create({
    schemaVersion: 2,
    instanceId: "codex-unchecked-not-ready",
    name: "Codex Unchecked Not Ready",
    kindId: "codex",
    installationId: runtimeInstallationUnchecked.installationId,
    providerId: "openai",
    models: ["unchecked-not-ready-only"],
    defaultModel: "unchecked-not-ready-only",
    enabled: true,
    codex: {},
    isolationState: "enforced",
    auth: { mode: "subscription" },
  });
  instances.create({
    schemaVersion: 2,
    instanceId: "claude-agent-model",
    name: "Claude Agent Model",
    kindId: "claude",
    installationId: claudeInstallation.installationId,
    providerId: "anthropic",
    models: ["claude-default"],
    defaultModel: "claude-default",
    enabled: true,
    claude: {},
    auth: { mode: "subscription" },
  });
  instances.create({
    schemaVersion: 2,
    instanceId: "agy-agent-model",
    name: "AGY Agent Model",
    kindId: "agy",
    installationId: agyInstallation.installationId,
    providerId: "google",
    models: ["agy-default"],
    defaultModel: "agy-default",
    enabled: true,
    agy: {},
    auth: { mode: "subscription" },
  });
  await instances.authStatus("codex-not-ready");
  probed.length = 0;
  let launched: {
    readonly definition: AgentDefinitionSnapshot;
    readonly prompt: string;
  } | null = null;
  // One spawn consults the machine runtime instance list exactly once.
  const instanceReads = { count: 0 };
  const cell = await openRepoCell({
    repoId: workspaceId(repoId),
    rootDir: canonicalRoot(root),
    ownerId: "agent-model-test",
    runtimeDaemonRoute: {
      userRoot,
      daemonId: "runtime-agent-model",
      endpoint: path.join(userRoot, "runtime-agent-model.sock"),
    },
    runtimeInstances: () => {
      instanceReads.count += 1;
      return instances.listPublic();
    },
    prepareRuntimeLaunch: instances.prepareLaunch,
    runtimeLaunch: (prepared, persistence) => {
      const runtimeProcess = fixtureRuntimeProcess(context, persistence);
      appendRuntimeWorkerRecord(root, persistence.dispatchId, { kind: "process_started", pid: runtimeProcess.pid });
      launched = { definition: prepared.definition, prompt: prepared.prompt };
      return {
        ...runtimeProcess,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
      };
    },
  });
  const binding = withPolicyGroup(
    {
      actor: { principal: { personId: "person-agent-model" }, executor: null },
      source: "local" as const,
    },
    "admin",
  );
  for (const declaration of [
    {
      schema: "agent-declaration/v1",
      id: "declared-model",
      name: "Declared Model",
      instructions: "Include the identity marker exactly: AGENT_INSTRUCTIONS_WITNESS.",
      runtimes: [{ type: "codex", model: "agent-declared", effort: "high" }],
      role: "worker",
      prompts: ["PROMPT_FRAGMENT_FIRST", "PROMPT_FRAGMENT_SECOND"],
      preset: "standard-task",
    },
    {
      schema: "agent-declaration/v1",
      id: "case-model",
      name: "Case Model",
      instructions: "Use the model catalog spelling for this declaration.",
      runtimes: [{ type: "codex", model: "deepseek-v4.1-flash" }],
    },
    {
      schema: "agent-declaration/v1",
      id: "default-model",
      name: "Default Model",
      instructions: "Use instance default.",
      runtimes: [{ type: "codex" }],
      role: "commander",
    },
    {
      schema: "agent-declaration/v1",
      id: "any-model",
      name: "Any Model",
      instructions: "Use any compatible runtime.",
      runtimes: [],
    },
    {
      schema: "agent-declaration/v1",
      id: "missing-preset",
      name: "Missing Preset",
      instructions: "Do not dispatch without the preset.",
      runtimes: [{ type: "codex" }],
      preset: "missing-preset",
    },
    {
      schema: "squad-declaration/v1",
      id: "persona-squad",
      name: "Persona Squad",
      leader: "default-model",
      workers: ["declared-model"],
      leaderTurnBudget: 8,
      roster: "persona work -> declared-model",
    },
  ] as const) {
    await cell.run(
      { kind: declaration.schema === "agent-declaration/v1" ? "agent-install" : "squad-install", declaration },
      binding,
    );
  }
  const strategyUpdate = await cell.run(
    { kind: "agent-install", agentId: "declared-model", selectionStrategy: "sticky" },
    binding,
  );
  assert.equal(strategyUpdate.outcome, "applied", JSON.stringify(strategyUpdate));

  try {
    const inspected = await cell.run({ kind: "agent-inspect", agentId: "declared-model" }, binding);
    assert.deepEqual(
      (JSON.parse(String(inspected.evidence)) as { agent: { runtimes: readonly unknown[] } }).agent.runtimes,
      [{ type: "codex", model: "agent-declared", effort: "high" }],
      "Agent inspection preserves declared runtime effort",
    );
    assert.deepEqual(
      instances
        .listPublic()
        .filter((instance) => ["codex-agent-model", "codex-agent-model-b"].includes(instance.instanceId))
        .map((instance) => instance.authReadiness.code),
      ["runtime_auth_not_checked", "runtime_auth_not_checked"],
    );
    const readsBeforeFirstSpawn = instanceReads.count;
    const autoRouted = await cell.spawnRuntime(
      {
        agentId: "declared-model",
        cwd: { scope: "repo-root" },
        prompt: "Auto route one.",
        taskId: null,
        dispatchKey: "auto-route-one",
      },
      binding,
    );
    assert.equal(launched?.definition.instanceId, "codex-agent-model");
    // dec_DA1602487428A58E8B446ECE38/CH3: an enabled same-kind pool is intentional.
    assert.deepEqual(
      {
        selection: (autoRouted.runtimeSelection as { readonly instanceId: string }).instanceId,
        warnings: autoRouted.warnings,
      },
      {
        selection: "codex-agent-model",
        warnings: undefined,
      },
    );
    assert.deepEqual(validateDaemonGuiCommandReceipt(makeDaemonCommandReceipt("runtime-spawn", autoRouted)), []);
    assert.deepEqual(probed, ["codex-agent-model"]);
    assert.equal(instanceReads.count - readsBeforeFirstSpawn, 1);
    await cell.spawnRuntime(
      {
        agentId: "declared-model",
        cwd: { scope: "repo-root" },
        prompt: "Auto route two.",
        taskId: null,
        dispatchKey: "auto-route-two",
      },
      binding,
    );
    assert.equal(launched?.definition.instanceId, "codex-agent-model-b");
    assert.deepEqual(probed, ["codex-agent-model", "codex-agent-model-b"]);
    await assert.rejects(
      cell.spawnRuntime(
        {
          agentId: "default-model",
          model: "missing-model",
          cwd: { scope: "repo-root" },
          prompt: "Missing model.",
          taskId: null,
          dispatchKey: "auto-route-missing",
        },
        binding,
      ),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "agent_model_unavailable" &&
        error.message.includes("No enabled runtime instance declares model missing-model"),
    );
    const probesBeforeKnownUnavailable = probed.length;
    await assert.rejects(
      cell.spawnRuntime(
        {
          agentId: "default-model",
          model: "not-ready-only",
          cwd: { scope: "repo-root" },
          prompt: "Not ready model.",
          taskId: null,
          dispatchKey: "auto-route-not-ready",
        },
        binding,
      ),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "runtime_model_not_ready" &&
        error.message.includes("declare model not-ready-only, but none are authentication-ready"),
    );
    assert.equal(probed.length, probesBeforeKnownUnavailable);
    const probesBeforeUncheckedUnavailable = probed.length;
    await assert.rejects(
      cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-unchecked-not-ready",
          agentId: "default-model",
          model: "unchecked-not-ready-only",
          cwd: { scope: "repo-root" },
          prompt: "Unchecked unavailable model.",
          taskId: null,
          dispatchKey: "auto-route-unchecked-not-ready",
        },
        binding,
      ),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "runtime_subscription_required" &&
        error.message === unavailableReadiness.hint,
    );
    assert.deepEqual(probed.slice(probesBeforeUncheckedUnavailable), ["codex-unchecked-not-ready"]);
    await cell.spawnRuntime(
      {
        runtimeInstanceId: "codex-agent-model",
        agentId: "declared-model",
        cwd: { scope: "repo-root" },
        prompt: "Do the work.",
        taskId: null,
        dispatchKey: "agent-model",
      },
      binding,
    );
    assert.equal(launched?.definition.model, "agent-declared");
    assert.equal(launched?.definition.reasoningEffort, "high", "an Agent declaration supplies the effort default");
    assert.match(launched?.prompt ?? "", /AGENT_INSTRUCTIONS_WITNESS/u);
    assert.match(
      launched?.prompt ?? "",
      /# Harness Execution Discipline.*canonical repository root read-only.*temporary WIP commit.*# Worker Role.*a fix deletes or narrows by default.*PR checks for that delivery commit.*Pending is not green.*residual risks/su,
    );
    assert.match(launched?.prompt ?? "", /# Standard Task/u);
    assert.ok(
      (launched?.prompt ?? "").indexOf("# Worker Role") < (launched?.prompt ?? "").indexOf("PROMPT_FRAGMENT_FIRST") &&
        (launched?.prompt ?? "").indexOf("PROMPT_FRAGMENT_FIRST") <
          (launched?.prompt ?? "").indexOf("PROMPT_FRAGMENT_SECOND") &&
        (launched?.prompt ?? "").indexOf("PROMPT_FRAGMENT_SECOND") <
          (launched?.prompt ?? "").indexOf("# Standard Task") &&
        (launched?.prompt ?? "").indexOf("# Standard Task") < (launched?.prompt ?? "").indexOf("# Mission"),
    );
    const resolvedCase = await cell.spawnRuntime(
      {
        runtimeInstanceId: "codex-agent-model",
        agentId: "case-model",
        cwd: { scope: "repo-root" },
        prompt: "Resolve the declaration to the instance catalog spelling.",
        taskId: null,
        dispatchKey: "case-model-explicit-instance",
      },
      binding,
    );
    assert.equal(launched?.definition.model, "Deepseek-V4.1-Flash");
    assert.match(
      (resolvedCase.runtimeSelection as { readonly reason: string }).reason,
      /Agent case-model declares model deepseek-v4\.1-flash, which resolves to Deepseek-V4\.1-Flash on instance codex-agent-model/u,
    );
    const launchedBeforeRejection = launched;
    await assert.rejects(
      cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-agent-model",
          agentId: "declared-model",
          model: "missing-model",
          cwd: { scope: "repo-root" },
          prompt: "Reject a model outside the instance catalog before mission preparation.",
          taskId: null,
          dispatchKey: "missing-model-explicit-instance",
        },
        binding,
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error, String(error));
        assert.equal("code" in error ? error.code : undefined, "invalid_runtime_model", error.message);
        assert.match(error.message, /Supported models: instance-default, agent-declared/u);
        return true;
      },
    );
    assert.equal(launched, launchedBeforeRejection, "an incompatible model must not launch a provider");
    const launchBeforeReadOnly = launched;
    await cell.spawnRuntime(
      {
        runtimeInstanceId: "codex-agent-model",
        agentId: "declared-model",
        cwd: { scope: "repo-root" },
        prompt: "A read-only provider ceiling must launch with a read-only execution identity.",
        permissionMode: "read-only",
        taskId: null,
        dispatchKey: "agent-model-read-only",
      },
      binding,
    );
    assert.notEqual(launched, launchBeforeReadOnly, "a read-only request must still launch the provider");
    assert.deepEqual(validateDaemonGuiCommandReceipt(makeDaemonCommandReceipt("runtime-spawn", resolvedCase)), []);
    assert.deepEqual(validateRuntimeSpawnReceipt(makeDaemonCommandReceipt("runtime-spawn", resolvedCase)), []);
    await cell.spawnRuntime(
      {
        runtimeInstanceId: "codex-agent-model",
        agentId: "default-model",
        targetAgentId: "declared-model",
        cwd: { scope: "repo-root" },
        prompt: "Squad member keeps its persona.",
        taskId: null,
        dispatchKey: "squad-persona",
      },
      binding,
    );
    assert.ok(
      (launched?.prompt ?? "").indexOf("# Worker Role") < (launched?.prompt ?? "").indexOf("PROMPT_FRAGMENT_FIRST") &&
        (launched?.prompt ?? "").indexOf("PROMPT_FRAGMENT_FIRST") <
          (launched?.prompt ?? "").indexOf("PROMPT_FRAGMENT_SECOND") &&
        (launched?.prompt ?? "").indexOf("PROMPT_FRAGMENT_SECOND") <
          (launched?.prompt ?? "").indexOf("# Standard Task"),
      "a squad-delegated worker must keep the role, prompts, and preset it declares",
    );
    await cell.spawnRuntime(
      {
        runtimeInstanceId: "codex-agent-model",
        agentId: "declared-model",
        effort: "max",
        model: "command-override",
        cwd: { scope: "repo-root" },
        prompt: "Override the work.",
        taskId: null,
        dispatchKey: "command-model",
      },
      binding,
    );
    assert.equal(launched?.definition.model, "command-override");
    assert.equal(launched?.definition.reasoningEffort, "max", "an explicit request overrides the Agent declaration");
    await cell.spawnRuntime(
      {
        runtimeInstanceId: "codex-agent-model",
        agentId: "default-model",
        cwd: { scope: "repo-root" },
        prompt: "Default the work.",
        taskId: null,
        dispatchKey: "default-model",
      },
      binding,
    );
    assert.equal(launched?.definition.model, "instance-default");
    assert.equal(
      launched?.definition.reasoningEffort,
      null,
      "an Agent without declared effort keeps the provider default",
    );
    assert.match(
      launched?.prompt ?? "",
      /# Harness Execution Discipline.*<very_important>.*# Commander Context.*attention.*applicable gates.*<\/very_important>/su,
    );
    for (const kindId of ["claude", "codex", "agy"] as const) {
      await cell.spawnRuntime(
        {
          runtimeInstanceId: `${kindId}-agent-model`,
          agentId: "any-model",
          cwd: { scope: "repo-root" },
          prompt: `Wildcard ${kindId}.`,
          taskId: null,
          dispatchKey: `any-model-${kindId}`,
        },
        binding,
      );
      assert.equal(launched?.definition.kindId, kindId);
      assert.match(launched?.prompt ?? "", /# Worker Role/u);
    }
    const unavailableInstall = await cell.run(
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "declared-model",
          name: "Declared Model",
          instructions: "Include the identity marker exactly: AGENT_INSTRUCTIONS_WITNESS.",
          runtimes: [{ type: "codex", model: "unavailable-model" }],
        },
      },
      binding,
    );
    assert.equal(unavailableInstall.outcome, "op_rejected");
    assert.equal(unavailableInstall.code, "agent_model_unavailable");
    await assert.rejects(
      cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-agent-model",
          agentId: "missing-preset",
          cwd: { scope: "repo-root" },
          prompt: "Reject missing preset.",
          taskId: null,
          dispatchKey: "missing-preset",
        },
        binding,
      ),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "preset_not_found",
    );
  } finally {
    await cell.close();
    removeTempRepository(parent);
  }
});

test("a squad-delegated worker injects selected absolute skill paths into every provider prompt", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-squad-worker-")),
    root = path.join(parent, "repo"),
    skillDir = path.join(parent, "user-skills", "squad-witness"),
    launches: Array<{
      readonly kindId: "claude" | "codex" | "agy";
      readonly prompt: string;
      readonly request: Record<string, unknown>;
    }> = [],
    kinds = ["claude", "codex", "agy"] as const;
  mkdirSync(root);
  initIngressRepo(root, 4308);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: squad-witness\ndescription: Squad witness\n---\nSQUAD_SKILL_WITNESS\n",
  );
  const cell = await openRepoCell({
    repoId: workspaceId("runtime-squad-worker"),
    rootDir: canonicalRoot(root),
    ownerId: "squad-worker-test",
    runtimeInstances: () =>
      kinds.map((kindId) => ({
        schemaVersion: 2,
        instanceId: `${kindId}-squad`,
        name: `${kindId} Squad`,
        kindId,
        installationId: `installation-${kindId}-squad`,
        providerId: kindId === "claude" ? "anthropic" : kindId === "agy" ? "google" : "openai",
        models: [`${kindId}-model`],
        defaultModel: `${kindId}-model`,
        enabled: true,
        permissionMode: "workspace-write",
        authMode: "subscription",
        authState: "authenticated",
        authReadiness: { status: "ready", code: null, hint: null },
        isolationState: "enforced",
        configuration: {},
      })),
    prepareRuntimeLaunch: (instanceId, request) => {
      const kindId = instanceId.replace(/-squad$/u, "") as "claude" | "codex" | "agy",
        preparedDefinition = {
          ...definition,
          instanceId,
          installationId: `installation-${kindId}-squad`,
          kindId,
          providerId: kindId === "claude" ? "anthropic" : kindId === "agy" ? "google" : "openai",
          model: `${kindId}-model`,
        },
        installation = {
          installationId: preparedDefinition.installationId,
          kindId,
          executablePath: `/opt/witnessed/${kindId}`,
          version: kindId === "claude" ? "2.1.305 (Claude Code)" : "1.0.0",
          observedAt: "2026-08-20T00:00:00.000Z",
        };
      launches.push({
        kindId,
        prompt: request.prompt,
        request: request as unknown as Record<string, unknown>,
      });
      return {
        definition: preparedDefinition,
        installation,
        executablePath: installation.executablePath,
        args: [],
        env: {},
        cwd: request.cwd,
        prompt: request.prompt,
      };
    },
    runtimeLaunch: () => ({
      pid: 4308,
      onOutput: () => undefined,
      onErrorOutput: () => undefined,
      onExit: () => undefined,
      terminate: () => undefined,
    }),
  });
  const binding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-squad-worker" },
          executor: null,
        },
        source: "local" as const,
      },
      "admin",
    ),
    skillFile = realpathSync(path.join(skillDir, "SKILL.md"));
  for (const [kind, declaration] of [
    [
      "agent",
      {
        schema: "agent-declaration/v1",
        id: "squad-leader",
        name: "Squad Leader",
        instructions: "Delegate work.",
        runtimes: [{ type: "codex" }],
      },
    ],
    [
      "agent",
      {
        schema: "agent-declaration/v1",
        id: "squad-worker",
        name: "Squad Worker",
        instructions: "Use the squad skill.",
        runtimes: [],
        skills: [{ id: "squad-witness", path: skillDir }],
      },
    ],
    [
      "squad",
      {
        schema: "squad-declaration/v1",
        id: "runtime-squad",
        name: "Runtime Squad",
        leader: "squad-leader",
        workers: ["squad-worker"],
        leaderTurnBudget: 8,
        roster: "# Runtime Squad",
      },
    ],
  ] as const)
    await cell.run({ kind: `${kind}-install`, declaration }, binding);
  try {
    for (const kindId of kinds) {
      const receipt = await cell.spawnRuntime(
        {
          runtimeInstanceId: `${kindId}-squad`,
          agentId: "squad-leader",
          targetAgentId: "squad-worker",
          cwd: { scope: "repo-root" },
          prompt: `Delegate to ${kindId}.`,
          taskId: null,
          dispatchKey: `squad-worker-${kindId}`,
        },
        binding,
      );
      assert.equal(receipt.outcome, "applied", kindId);
    }
    for (const launch of launches) {
      const injectedSkill = /(?:^|\n)- squad-witness: (.+)(?:\n|$)/u.exec(launch.prompt)?.[1];
      assert.ok(injectedSkill, launch.kindId);
      assert.match(injectedSkill, /runtime[/\\]sealed-skills[/\\][^/\\]+[/\\]squad-witness[/\\]SKILL\.md$/u);
      assert.equal(readFileSync(injectedSkill, "utf8"), readFileSync(skillFile, "utf8"), launch.kindId);
      assert.equal(Object.hasOwn(launch.request, "skillRoot"), false);
      assert.equal(Object.hasOwn(launch.request, "skills"), false);
    }
    const leaderReceipt = await cell.spawnRuntime(
      {
        runtimeInstanceId: "codex-squad",
        agentId: "squad-leader",
        squadId: "runtime-squad",
        cwd: { scope: "repo-root" },
        prompt: "Run as the attributed squad leader.",
        taskId: null,
        dispatchKey: "squad-leader-codex",
      },
      binding,
    );
    const header = readDispatchStream(root, String(leaderReceipt.dispatchId))?.header;
    assert.ok(header);
    assert.equal(header.squadId, "runtime-squad");
    assert.equal(header.agentId, "squad-leader");
    assert.equal(Object.hasOwn(header, "delegatedByAgentId"), false);
  } finally {
    await cell.close();
    removeTempRepository(parent);
  }
});

test("Agent skill is really read by the provider from the absolute path in its final prompt", async (context) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-agent-skill-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "runtime-agent-skill",
    uid = process.getuid?.() ?? 0;
  const executablePath = writeProviderExecutable(
      path.join(parent, "codex-skill-provider.mjs"),
      `import fs from "node:fs";\nif (process.argv[2] === "login") process.exit(0);\nlet prompt = ""; for await (const chunk of process.stdin) prompt += chunk; const match = prompt.match(/provider-witness: (.+[/\\\\]SKILL\\.md)/u), skill = match ? fs.readFileSync(match[1], "utf8") : "", witness = skill.includes("SKILL_PROVIDER_WITNESS"), frames = [{ type: "thread.started", thread_id: "provider-session" }, { type: "item.completed", item: { id: "provider-witness", type: "agent_message", text: "provider-witness:" + witness, skill_witness: witness, prompt_witness: match?.[0] ?? null, final_prompt: prompt } }, { type: "item.completed", item: { id: "write", type: "file_change", changes: [{ path: "provider-result.txt", kind: "add" }], status: "completed" } }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }]; process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join("\\n") + "\\n");\n`,
    ),
    installation = {
      installationId: "installation-codex-skill",
      kindId: "codex" as const,
      executablePath,
      version: "1.0.0",
      observedAt: "2026-08-20T00:00:00.000Z",
    };
  initIngressRepo(root, uid);
  signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
  mkdirSync(path.join(root, "harness", "skills", "provider-witness"), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, "harness", "skills", "provider-witness", "SKILL.md"),
    "---\nname: provider-witness\ndescription: Provider witness\n---\nSKILL_PROVIDER_WITNESS\n",
  );
  await registerSettledBootstrappedDaemonRepo({
    canonicalRoot: root,
    repoId,
    userRoot,
    createConvenienceLinks: false,
  });
  const auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: {
        ownerUid: uid,
        source: "unix-socket-filesystem-owner-boundary",
      },
    } as const,
    host = await openDaemonHost({
      daemonId: "runtime-agent-skill",
      userRoot,
      runtimeDiscover: () => [installation],
    });
  await host.attachmentsSettled();
  try {
    await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: "codex-skill",
        name: "Codex Skill",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["skill-model"],
        authMode: "subscription",
      },
      auth,
    );
    const install = await host.run(
      repoId,
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "skill-agent",
          name: "Skill Agent",
          instructions: "Use the provider skill.",
          runtimes: [{ type: "codex" }],
          skills: [{ id: "provider-witness", path: "skills/provider-witness" }],
        },
      },
      auth,
    );
    assert.equal(install.outcome, "applied", JSON.stringify(install));
    const receipt = await rpc(host, auth, "repo.agentRuntime.spawn", {
      repo: { repoId },
      payload: {
        runtimeInstanceId: "codex-skill",
        agentId: "skill-agent",
        cwd: { scope: "repo-root" },
        prompt: "Use the skill.",
        taskId: null,
        dispatchKey: "agent-skill-provider-witness",
      },
    });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    // This provider answers from stdin EOF and exits immediately, so whether the live-frame
    // attach window is still open when the caller asks is timing luck. The witness is durable
    // in the dispatch stream before the provider exit record, so wait on that record instead
    // of racing the live window.
    const witness = await waitForDispatchRecord(
      root,
      String(receipt.dispatchId),
      (record) =>
        record.kind === "provider_event" &&
        ((record.event as Record<string, unknown> | undefined)?.item as Record<string, unknown> | undefined)
          ?.skill_witness === true,
    );
    const dispatch = readDispatchStream(root, receipt.dispatchId),
      stream = JSON.stringify(dispatch),
      item = (witness.event as Record<string, unknown> | undefined)?.item as Record<string, unknown> | undefined;
    assert.equal(item?.skill_witness, true, stream);
    assert.match(
      String(item?.prompt_witness),
      /^provider-witness: .*[/\\]\.harness[/\\]runtime[/\\]sealed-skills[/\\][^/\\]+[/\\]provider-witness[/\\]SKILL\.md$/u,
    );
    assert.match(stream, /"text":"provider-witness:true"/u);
    assert.doesNotMatch(stream, /SKILL_PROVIDER_WITNESS/u);
    context.diagnostic(`FINAL_RUNTIME_PROMPT_BEGIN\n${String(item?.final_prompt)}\nFINAL_RUNTIME_PROMPT_END`);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("Codex API-key bearer remains confined to the private provider config", async (context) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-bearer-confidentiality-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    secret = "api-key-only-in-private-config",
    installation = {
      ...definition,
      installationId: "installation-codex-private",
      executablePath: "/opt/witnessed/codex-private",
      version: "1.0.0",
      observedAt: "2026-08-19T00:00:00.000Z",
    } as RuntimeInstallationWitness;
  let exit: ((code: number | null) => void) | undefined;
  try {
    mkdirSync(root);
    git(root, "init", "-q");
    git(root, "config", "user.name", "Spawn Test");
    git(root, "config", "user.email", "spawn@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "base");
    const instances = openRuntimeInstanceStore({
      userRoot,
      discover: () => [installation],
      resolveCredential: () => secret,
    });
    instances.create({
      schemaVersion: 2,
      instanceId: "codex-private",
      name: "Codex Private",
      kindId: "codex",
      installationId: installation.installationId,
      providerId: "codex_local_access",
      models: [definition.model],
      defaultModel: definition.model,
      enabled: true,
      codex: {
        baseUrl: "http://127.0.0.1:50818/v1",
        wireApi: "responses",
        requiresOpenAiAuth: true,
      },
      auth: { mode: "api-key", credentialRef: "credential:v1:codex-private" },
    });
    const cell = await openRepoCell({
      repoId: workspaceId("runtime-bearer-confidentiality"),
      rootDir: canonicalRoot(root),
      ownerId: "spawn-test",
      runtimeInstances: instances.listPublic,
      prepareRuntimeLaunch: instances.prepareLaunch,
      runtimeLaunch: (prepared, persistence) => {
        const runtimeProcess = fixtureRuntimeProcess(context, persistence);
        appendRuntimeWorkerRecord(root, persistence.dispatchId, { kind: "process_started", pid: runtimeProcess.pid });
        assert.doesNotMatch(JSON.stringify(prepared), new RegExp(secret, "u"));
        return {
          ...runtimeProcess,
          onOutput: (listener) => {
            queueMicrotask(() =>
              listener(
                `${JSON.stringify({ type: "thread.started", thread_id: "private-provider-session" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "private final result" } })}\n${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })}\n`,
              ),
            );
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            exit = (code) => {
              void runtimeProcess.terminateTree().then(() => listener(code));
            };
          },
        };
      },
    });
    let extraStore: ReturnType<typeof makeTaskEventStore> | undefined;
    try {
      const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: "codex-private",
            cwd: { scope: "repo-root" },
            prompt: "Inspect",
            taskId: null,
            dispatchKey: "private-bearer",
          },
          withPolicyGroup(
            {
              actor: { principal: { personId: "person-spawn" }, executor: null },
              source: "local",
            },
            "admin",
          ),
        ),
        attached = await cell.attach(String(receipt.runtimeSessionId));
      assert.equal(attached.initial.ok, true, JSON.stringify(attached.initial));
      assert.ok(exit, "runtime exit listener must be attached before the provider exits");
      exit(0);
      // The exit frame is published only after the outcome event commits and projects.
      for (;;) {
        const event = await attached.next();
        assert.notEqual(event, null, "runtime attach stream closed before the exit signal arrived");
        if (event?.type === "exit") break;
      }
      const read = await cell.read("repo.agentRuntime.sessions.read", {
          runtimeSessionId: receipt.runtimeSessionId,
        }),
        events = (extraStore = makeTaskEventStore({
          repoId: "runtime-bearer-confidentiality",
          rootDir: root,
        })).read().events,
        stream = JSON.stringify(readDispatchStream(root, receipt.dispatchId)),
        config = readFileSync(
          path.join(userRoot, "runtime-instances", "codex-private", "home", ".codex", "config.toml"),
          "utf8",
        );
      assert.match(config, new RegExp(`experimental_bearer_token = ${JSON.stringify(secret)}`, "u"));
      assert.ok(read.result, "the terminal outcome must be projected before the exit signal is published");
      for (const value of [receipt, read, events, stream])
        assert.doesNotMatch(JSON.stringify(value), new RegExp(secret, "u"));
    } finally {
      try {
        await extraStore?.drain();
      } finally {
        await cell.close();
      }
    }
  } finally {
    removeTempRepository(parent);
  }
});

function initIngressRepo(root: string, uid: number): void {
  mkdirSync(path.join(root, "harness"), { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.name", "Spawn Test");
  git(root, "config", "user.email", "spawn@example.invalid");
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: runtime-spawn-ingress\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  writeFileSync(
    path.join(root, "harness/people.yaml"),
    `${JSON.stringify({ schema: "harness-people/v1", people: [{ personId: "owner", displayName: "Owner", roles: ["owner"], credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(uid) }] }], roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write"] }] }, null, 2)}\n`,
  );
  git(root, "add", "harness");
  git(root, "commit", "-qm", "fixture");
}

test("a dispatch whose launch carries no GitHub login reports it on the receipt and still starts", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-spawn-github-notice-"));
  try {
    git(root, "init", "-q");
    git(root, "config", "user.name", "Spawn Test");
    git(root, "config", "user.email", "spawn@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "base");
    const definition = {
        ...definitionForNotice,
      },
      installation: RuntimeInstallationWitness = {
        installationId: definition.installationId,
        kindId: "codex",
        executablePath: "/opt/witnessed/codex-notice",
        version: "1.0.0",
        observedAt: "2026-09-12T00:00:00.000Z",
      },
      notice =
        "The operator's GitHub credential is unavailable (gh is not signed in on this machine), so this worker cannot push, open a pull request, or read CI logs; the dispatch itself continues.";
    let launches = 0;
    const cell = await openRepoCell({
      repoId: workspaceId("runtime-spawn-github-notice"),
      rootDir: canonicalRoot(root),
      ownerId: "spawn-test",
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: definition.instanceId,
          name: "Codex Notice",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: [definition.model],
          defaultModel: definition.model,
          enabled: true,
          permissionMode: "bypass",
          authMode: "subscription",
          authState: "authenticated",
          authReadiness: { status: "ready", code: null, hint: null },
          isolationState: "enforced",
          configuration: {},
        },
      ],
      prepareRuntimeLaunch: (_instanceId, request) => ({
        definition,
        installation,
        protocolFamily: "codex",
        executablePath: installation.executablePath,
        args: ["exec", "--json", "-"],
        env: {},
        cwd: request.cwd,
        prompt: request.prompt,
        githubCredentialNotice: notice,
      }),
      runtimeLaunch: () => {
        launches += 1;
        return {
          pid: 126,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        };
      },
    });
    try {
      const receipt = await cell.spawnRuntime(
        {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Run without a GitHub login",
          taskId: null,
          dispatchKey: "spawn-github-notice",
        },
        withPolicyGroup(
          { actor: { principal: { personId: "person-spawn" }, executor: null }, source: "local" as const },
          "admin",
        ),
      );
      assert.equal(receipt.outcome, "applied");
      assert.equal(launches, 1, "a missing GitHub login must not block the launch");
      assert.deepEqual(receipt.warnings, [notice]);
      // The receipt still satisfies the closed runtime-spawn schema the CLI and GUI validate.
      assert.deepEqual(validateRuntimeSpawnReceipt(receipt), []);
    } finally {
      await cell.close();
    }
  } finally {
    removeTempRepository(root);
  }
});

/** Wait on a durable dispatch record. A provider that already exited cannot serve live frames,
 * so the stream, not the attach endpoint, is where its last evidence is guaranteed to land. */
async function waitForDispatchRecord(
  root: string,
  dispatchId: string,
  predicate: (record: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return await waitForArrival(
    () => {
      const stream = readDispatchStream(root, dispatchId),
        match = stream?.records.find(predicate);
      if (match) return match;
      if (stream?.process?.exited)
        throw new Error(`provider exited before recording the awaited event: ${JSON.stringify(stream.records)}`);
      return null;
    },
    watchFileArrival(dispatchStreamPath(root, dispatchId)),
  );
}

// Consolidated verbatim from packages/daemon/test/runtime-worker-github-credentials.integration.test.ts
describe("runtime-worker-github-credentials", () => {
  const repositoryRoot = path.resolve(import.meta.dirname, "../../..");

  async function exerciseTaskPush(
    t: TestContext,
    shared?: {
      instances: ReturnType<typeof openRuntimeInstanceStore>;
      repoId: string;
      credentialRef: string;
      secret: string;
    },
  ): Promise<void> {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-worker-github-")),
      root = path.join(parent, "repo"),
      workerRoot = path.join(root, ".worktrees", "worker"),
      remote = path.join(parent, "origin.git"),
      userRoot = path.join(parent, "user"),
      secret = shared?.secret ?? randomUUID(),
      credentialRef = shared?.credentialRef ?? "credential:v1:github-worker",
      repoId = shared?.repoId ?? "runtime-worker-github",
      instanceId = "codex-github-worker",
      taskId = "task_github_worker",
      executionId = "execution-github-worker";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(root, repoId);
      installGitHelpers(root);
      execFileSync("git", ["init", "--bare", remote]);
      git(root, "remote", "add", "origin", remote);
      git(root, "push", "--quiet", "origin", "HEAD:main");
      const baseHead = gitText(root, "rev-parse", "HEAD").trim();
      // Settlement publishes the branch named after the dispatched task.
      git(root, "worktree", "add", "--quiet", workerRoot, "-b", taskId);

      const installation: RuntimeInstallationWitness = {
          installationId: "codex-github-worker-installation",
          kindId: "codex",
          executablePath: "/opt/witnessed/codex-github-worker",
          version: "1.0.0",
          observedAt: "2026-08-25T00:00:00.000Z",
        },
        instances =
          shared?.instances ??
          openRuntimeInstanceStore({
            userRoot,
            discover: () => [installation],
            resolveCredential: async (reference) => {
              assert.equal(reference, credentialRef);
              return secret;
            },
            subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
          });
      if (!shared)
        instances.create({
          schemaVersion: 2,
          instanceId,
          name: "Codex GitHub Worker",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          defaultModel: "gpt-5.6-sol",
          enabled: true,
          permissionMode: "read-only",
          codex: {},
          auth: { mode: "subscription" },
        });
      const bound = shared
        ? instances.command({ kind: "runtime-instance-show", instanceId })
        : instances.command({
            kind: "runtime-instance-hosting-credential-set",
            instanceId,
            provider: "github",
            repoId,
            credentialRef,
          });

      let credentialReads = 0;
      let taskBoundLaunches = 0;
      let mainPush: ReturnType<typeof spawnSync> | null = null;
      let finishTask: ((code: number | null) => void) | undefined;
      cell = await openRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(root),
        ownerId: "runtime-worker-github-test",
        runtimeDaemonRoute: {
          userRoot: path.join(parent, "daemon-user"),
          daemonId: "runtime-worker-github-test",
          endpoint: path.join(parent, "daemon.sock"),
        },
        runtimeInstances: instances.listPublic,
        prepareRuntimeLaunch: instances.prepareLaunch,
        // This test owns the bound hosting credential; the operator login is not part of it.
        runtimeGithubToken: async () => null,
        prepareDaemonGitEnvironment: async (selectedInstance, provider, repoScope) => {
          credentialReads += 1;
          const environment = await instances.prepareDaemonGitEnvironment(selectedInstance, provider, repoScope);
          assert.equal(environment?.GH_TOKEN, secret, `push for ${repoId} must use its own credential`);
          return environment;
        },
        runtimeLaunch: (prepared, persistence) => {
          const taskBound = prepared.env.HARNESS_TASK_BOUND === "1";
          if (taskBound) {
            taskBoundLaunches += 1;
            // The launch inherits the operator's GitHub credential; a task-bound worker keeps it
            // only through `GH_TOKEN` and adds no askpass or commit-identity variable of its own.
            assert.equal(prepared.env.HARNESS_GITHUB_TOKEN, undefined);
            assert.equal(prepared.env.GIT_ASKPASS, undefined);
            assert.equal(prepared.env.GIT_AUTHOR_NAME, undefined);
            assert.equal(prepared.env.GIT_AUTHOR_EMAIL, undefined);
            assert.equal(prepared.env.GIT_COMMITTER_NAME, undefined);
            assert.equal(prepared.env.GIT_COMMITTER_EMAIL, undefined);
            // The checkout takes the identity the fixture repository declares; the daemon writes
            // no provider-shaped worktree override of its own.
            assert.equal(gitText(workerRoot, "config", "user.name").trim(), "GitHub Worker Test");
            assert.equal(gitText(workerRoot, "config", "user.email").trim(), "github-worker@example.invalid");
            writeFileSync(path.join(workerRoot, "worker-change.txt"), "task-bound worker change\n");
            git(workerRoot, "add", "worker-change.txt");
            git(workerRoot, "commit", "--quiet", "-m", "feat: add worker change");
            assert.equal(
              gitText(workerRoot, "log", "-1", "--format=%an <%ae>").trim(),
              "GitHub Worker Test <github-worker@example.invalid>",
            );
            const pushInvocation =
              process.platform === "win32"
                ? cmdShellInvocation(
                    path.join(root, "tools", "git-hooks", "git.cmd"),
                    ["-C", workerRoot, "push", "origin", "HEAD:main"],
                    prepared.env,
                  )
                : null;
            mainPush = spawnSync(
              pushInvocation?.command ?? "git",
              pushInvocation?.args ?? ["-C", workerRoot, "push", "origin", "HEAD:main"],
              {
                cwd: workerRoot,
                encoding: "utf8",
                env: prepared.env,
                ...(pushInvocation ? { windowsVerbatimArguments: pushInvocation.windowsVerbatimArguments } : {}),
              },
            );
          } else {
            // The launch inherits the operator's GitHub credential; a task-bound worker keeps it
            // only through `GH_TOKEN` and adds no askpass or commit-identity variable of its own.
            assert.equal(prepared.env.HARNESS_GITHUB_TOKEN, undefined);
            assert.equal(prepared.env.GIT_ASKPASS, undefined);
            assert.equal(prepared.env.GIT_AUTHOR_NAME, undefined);
            assert.equal(prepared.env.GIT_AUTHOR_EMAIL, undefined);
            assert.equal(prepared.env.GIT_COMMITTER_NAME, undefined);
            assert.equal(prepared.env.GIT_COMMITTER_EMAIL, undefined);
          }
          return successfulRuntimeProcess(
            persistence,
            taskBound
              ? (listener) => {
                  finishTask = listener;
                }
              : undefined,
          );
        },
      });

      const actor = { principal: { personId: "person-github-worker" }, executor: null },
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
        unbound = await cell.spawnRuntime(
          {
            runtimeInstanceId: instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Inspect without a task binding",
            permissionMode: "workspace-write",
            taskId: null,
            dispatchKey: "github-worker-unbound",
          },
          binding,
        );
      await runtimeOutcome(root, repoId, String(unbound.runtimeSessionId));

      const created = await cell.run(
        { kind: "task-create", taskId, title: "GitHub worker push", riskTier: "low" },
        binding,
      );
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(root, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied");
      const spawned = await cell.spawnRuntime(
        {
          runtimeInstanceId: instanceId,
          cwd: { scope: "repo-relative", path: ".worktrees/worker" },
          prompt: "Publish the completed worker branch",
          taskId,
          dispatchKey: "github-worker-task-bound",
        },
        binding,
      );
      // A branch commit is progress. Only the accepted submission lets settlement publish it.
      const executor = { kind: "agent", id: `runtime-session:${spawned.runtimeSessionId}` } as const,
        closeoutPath = `${String(created.packagePath)}/closeout.md`;
      writeFileSync(
        path.join(root, "harness", closeoutPath),
        "## Summary\nDelivered the worker change.\n## Verification\nBound credential and main push isolation asserted.\n" +
          "## Residual Risk\nLocal bare remote only.\n## Same Mechanism Elsewhere\nSettlement witnesses the accepted submission.\n",
      );
      const closeout = await cell.run({ kind: "doc-submit", paths: [closeoutPath], executor }, binding);
      assert.equal(closeout.outcome, "applied", JSON.stringify(closeout));
      const submitted = await cell.run(
        {
          kind: "task-submit",
          taskId,
          executionId,
          executor,
          commitSha: gitText(workerRoot, "rev-parse", "HEAD").trim(),
        },
        binding,
      );
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      assert.ok(finishTask, "the task runtime must remain live until submission is accepted");
      // Keep git transport local while exercising provider detection, daemon credential resolution,
      // and the real PR publication path. Any unexpected API request fails this hermetic fixture.
      git(root, "remote", "set-url", "origin", `https://github.com/fixture/${repoId}.git`);
      git(root, "remote", "set-url", "--push", "origin", remote);
      t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        assert.equal(init.headers && (init.headers as Record<string, string>).Authorization, `Bearer ${secret}`);
        assert.ok(String(url).startsWith(`https://api.github.com/repos/fixture/${repoId}`));
        return new Response(
          JSON.stringify(
            String(url).includes("/pulls")
              ? init.method === "POST"
                ? { html_url: `https://github.com/fixture/${repoId}/pull/1` }
                : []
              : { default_branch: "main" },
          ),
          { status: 200 },
        );
      });
      finishTask(0);
      await runtimeOutcome(root, repoId, String(spawned.runtimeSessionId));

      assert.equal(taskBoundLaunches, 1);
      assert.ok(credentialReads > 0, "settlement must resolve the repository credential before pushing");
      assert.match(String(mainPush?.stderr), /outside a task branch refs\/heads\/task_/u);
      assert.notEqual(mainPush?.status, 0, mainPush?.stderr);
      assert.match(gitText(remote, "show-ref", "--verify", `refs/heads/${taskId}`), new RegExp(taskId, "u"));
      // The worker change never lands on main: the remote baseline stands exactly where the
      // fixture published it before the worker branch existed.
      assert.equal(gitText(remote, "rev-parse", "refs/heads/main").trim(), baseHead);

      const shown = instances.command({ kind: "runtime-instance-show", instanceId }),
        events = makeTaskEventReader({ repoId, rootDir: root }).read().events,
        stream = readDispatchStream(root, String(spawned.dispatchId));
      assert.equal((shown.instance as Record<string, unknown>).hostingCredentialState, "configured");
      const unsetReceipt = instances.command({
        kind: "runtime-instance-hosting-credential-unset",
        instanceId,
        provider: "github",
        repoId,
      });
      assert.equal(
        "hostingCredentialState" in (unsetReceipt.instance as Record<string, unknown>),
        shared ? instances.list().some((row) => Object.keys(row.hostingCredentialRefsByRepo ?? {}).length > 0) : false,
      );
      assert.equal(await instances.prepareDaemonGitEnvironment(instanceId, "github", repoId), null);
      for (const observed of [bound, shown, unsetReceipt, events, stream]) {
        assert.doesNotMatch(JSON.stringify(observed), new RegExp(secret, "u"));
        assert.doesNotMatch(
          JSON.stringify(observed),
          /githubCredentialRef|hostingCredentialRefs|credential:v1:github-worker/u,
        );
      }
    } finally {
      await cell?.close();
      removeTempRepository(parent);
    }
  }

  test("task-bound runtime settlement pushes only its own codex branch with the bound GitHub credential", (t) =>
    exerciseTaskPush(t));

  test("two repositories sharing one instance publish with distinct refs without a daemon restart", async (t) => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-shared-hosting-instance-"));
    const installation: RuntimeInstallationWitness = {
      installationId: "codex-github-worker-installation",
      kindId: "codex",
      executablePath: "/opt/witnessed/codex-github-worker",
      version: "1.0.0",
      observedAt: "2026-08-25T00:00:00.000Z",
    };
    const credentials = new Map([
      ["credential:v1:repo-a", randomUUID()],
      ["credential:v1:repo-b", randomUUID()],
    ]);
    const instances = openRuntimeInstanceStore({
      userRoot,
      discover: () => [installation],
      resolveCredential: async (ref) => {
        assert.ok(credentials.has(ref));
        return credentials.get(ref)!;
      },
      subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
    });
    try {
      instances.command({
        kind: "runtime-instance-create",
        instanceId: "codex-github-worker",
        name: "Shared worker",
        kindId: "codex",
        installationId: installation.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "subscription",
      });
      for (const repoId of ["repo-a", "repo-b"])
        instances.command({
          kind: "runtime-instance-hosting-credential-set",
          instanceId: "codex-github-worker",
          repoId,
          provider: "github",
          credentialRef: `credential:v1:${repoId}`,
        });
      // Negative control: on the old instance-wide implementation this resolves repo-b's ref for A.
      assert.equal(
        (await instances.prepareDaemonGitEnvironment("codex-github-worker", "github", "repo-a"))?.GH_TOKEN,
        credentials.get("credential:v1:repo-a"),
      );
      // Both bindings exist before either runtime is dispatched. A second set must never replace A.
      for (const repoId of ["repo-a", "repo-b"])
        await exerciseTaskPush(t, {
          instances,
          repoId,
          credentialRef: `credential:v1:${repoId}`,
          secret: credentials.get(`credential:v1:${repoId}`)!,
        });
    } finally {
      removeTempRepository(userRoot);
    }
  });

  function successfulRuntimeProcess(persistence: FixtureDispatchPersistence, onExit?: RuntimeProcess["onExit"]) {
    const child = spawnSync(process.execPath, ["-e", ""]);
    if (child.error) throw child.error;
    assert.ok(child.pid && child.pid > 1, "the stopped runtime fixture must have a child PID");
    assert.equal(child.status, 0);
    recordStoppedFixtureContainment(persistence, child.pid);
    return {
      pid: child.pid,
      onOutput: (listener: (chunk: string) => void) => {
        queueMicrotask(() =>
          listener(
            [
              { type: "thread.started", thread_id: "github-worker-provider" },
              {
                type: "item.completed",
                item: { id: "message", type: "agent_message", text: "worker push ready" },
              },
              { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
            ]
              .map((frame) => JSON.stringify(frame))
              .join("\n") + "\n",
          ),
        );
      },
      onErrorOutput: () => undefined,
      onExit: onExit ?? ((listener: (code: number | null) => void) => queueMicrotask(() => listener(0))),
      terminate: () => undefined,
    };
  }

  function initRepo(root: string, repoId: string): void {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    git(root, "init", "-q");
    git(root, "config", "user.name", "GitHub Worker Test");
    git(root, "config", "user.email", "github-worker@example.invalid");
    writeFileSync(
      path.join(root, "harness", "harness.yaml"),
      `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
    );
    writeFileSync(
      path.join(root, "harness", "people.yaml"),
      `${JSON.stringify({ schema: "harness-people/v1", people: [{ personId: "owner", displayName: "Owner", roles: ["owner"], credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(process.getuid?.() ?? 0) }] }], roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write", "admin"] }] }, null, 2)}\n`,
    );
    git(root, "add", "harness");
    git(root, "commit", "--quiet", "-m", "test: initialize fixture");
  }

  function installGitHelpers(root: string): void {
    const target = path.join(root, "tools", "git-hooks");
    mkdirSync(target, { recursive: true });
    for (const name of process.platform === "win32" ? ["git", "git.cmd", "git-askpass"] : ["git", "git-askpass"]) {
      const destination = path.join(target, name);
      copyFileSync(path.join(repositoryRoot, "tools", "git-hooks", name), destination);
      chmodSync(destination, 0o755);
    }
  }

  async function runtimeOutcome(root: string, repoId: string, runtimeSessionId: string): Promise<void> {
    await waitForDurableValue(() =>
      makeTaskEventReader({ repoId, rootDir: root })
        .read()
        .events.some(
          (event) =>
            event.type === "runtime_session_outcome_observed" && event.payload.runtimeSessionId === runtimeSessionId,
        )
        ? true
        : null,
    );
  }

  function gitText(root: string, ...args: string[]): string {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: harnessGitEnvironment() });
  }

  // Fixture-side git is not a task-bound worker, so the push guard wrapper must not see one.
  function harnessGitEnvironment(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.HARNESS_TASK_BOUND;
    return env;
  }
});
