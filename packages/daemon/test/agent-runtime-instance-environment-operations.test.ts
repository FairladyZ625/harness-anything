// harness-test-tier: contract
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureRuntimeAuthInstallations } from "../src/daemon-host/runtime-instance-account-probe.ts";
import {
  discoverRuntimeInstallations,
  openRuntimeInstanceStore,
  type RuntimeAuthReadiness,
} from "../src/daemon-host/agent-runtime-instances.ts";
import { providerSubscriptionReadiness } from "../src/daemon-host/agent-runtime-launch-config.ts";
import { codedAs, observed } from "./agent-runtime-instance-environment.fixture.ts";
import { probeSuccessExecutable, writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { runtimeKindForId } from "../src/runtime-engine/runtime-inventory.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("Claude effort defaults and per-launch overrides reach the Claude Code CLI", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-claude-effort-")),
    claude = {
      ...observed,
      installationId: "claude-effort-installation",
      kindId: "claude" as const,
      executablePath: "/opt/runtime-test/claude",
      version: "2.1.305 (Claude Code)",
    };
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [claude],
      resolveCredential: () => "instance-secret",
    });
    store.create({
      schemaVersion: 2,
      instanceId: "claude-effort",
      name: "Claude Effort",
      kindId: "claude",
      installationId: claude.installationId,
      providerId: "anthropic",
      models: ["claude-fable-5"],
      defaultModel: "claude-fable-5",
      enabled: true,
      isolationState: "enforced",
      claude: { effort: "medium" },
      auth: { mode: "api-key", credentialRef: "credential:v1:claude-effort" },
    });
    const configured = await store.prepareLaunch("claude-effort", { cwd: "/workspace/repo", prompt: "Configured" }),
      overridden = await store.prepareLaunch("claude-effort", {
        cwd: "/workspace/repo",
        prompt: "Override",
        effort: "xhigh",
        providerSessionId: "session-1",
      }),
      minimal = await store.prepareLaunch("claude-effort", {
        cwd: "/workspace/repo",
        prompt: "Minimal",
        effort: "minimal",
      });
    assert.deepEqual(configured.args, [
      "-p",
      "--verbose",
      "--settings",
      '{"attribution":{"commit":"","pr":"","sessionUrl":false}}',
      "--output-format",
      "stream-json",
      "--permission-mode",
      "bypassPermissions",
      "--model",
      "claude-fable-5",
      "--effort",
      "medium",
      "--bare",
      "--strict-mcp-config",
    ]);
    assert.deepEqual(overridden.args.slice(-6), [
      "--effort",
      "xhigh",
      "--bare",
      "--strict-mcp-config",
      "--resume",
      "session-1",
    ]);
    assert.equal(minimal.args[minimal.args.indexOf("--effort") + 1], "low");
    assert.equal(configured.definition.reasoningEffort, "medium");
    assert.equal(overridden.definition.reasoningEffort, "xhigh");
    assert.equal(store.read("claude-effort")?.claude.effort, "medium");
    await assert.rejects(
      store.prepareLaunch("claude-effort", { cwd: "/workspace/repo", prompt: "Bad", effort: "turbo" }),
      (error: unknown) =>
        codedAs(error, "invalid_runtime_effort") && error instanceof Error && error.message.includes("turbo"),
    );
  } finally {
    removeTempRepository(userRoot);
  }
});

test("create takes repeated models with an optional explicit default and dispatches any of them", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-create-models-"));
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      resolveCredential: () => "instance-secret",
    });
    const created = store.command({
      kind: "runtime-instance-create",
      instanceId: "codex-multi",
      name: "Codex Multi",
      kindId: "codex",
      providerId: "openai",
      models: ["gpt-5.6-sol", "gpt-5.6-terra"],
      authMode: "api-key",
      credentialRef: "credential:v1:codex-multi",
    }).instance as { readonly models: readonly string[]; readonly defaultModel: string };
    assert.deepEqual(created.models, ["gpt-5.6-sol", "gpt-5.6-terra"]);
    assert.equal(created.defaultModel, "gpt-5.6-sol");
    const explicit = store.command({
      kind: "runtime-instance-create",
      instanceId: "codex-explicit",
      name: "Codex Explicit",
      kindId: "codex",
      providerId: "openai",
      models: ["gpt-5.6-sol", "gpt-5.6-terra"],
      defaultModel: "gpt-5.6-terra",
      authMode: "api-key",
      credentialRef: "credential:v1:codex-explicit",
    }).instance as { readonly defaultModel: string };
    assert.equal(explicit.defaultModel, "gpt-5.6-terra");
    assert.throws(
      () =>
        store.command({
          kind: "runtime-instance-create",
          instanceId: "codex-bad-default",
          name: "Codex Bad Default",
          kindId: "codex",
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          defaultModel: "gpt-unknown",
          authMode: "api-key",
          credentialRef: "credential:v1:codex-bad-default",
        }),
      (error: unknown) => codedAs(error, "invalid_runtime_model"),
    );
    const second = await store.prepareLaunch("codex-multi", {
      cwd: "/workspace/repo",
      prompt: "Second",
      model: "gpt-5.6-terra",
    });
    assert.equal(second.args[second.args.indexOf("--model") + 1], "gpt-5.6-terra");
    await assert.rejects(
      store.prepareLaunch("codex-multi", { cwd: "/workspace/repo", prompt: "Rejected", model: "gpt-unknown" }),
      (error: unknown) => codedAs(error, "invalid_runtime_model"),
    );
  } finally {
    removeTempRepository(userRoot);
  }
});

test("persisted schema v2 records normalize permission and isolation fields once on read", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-field-migration-")),
    claude = {
      ...observed,
      installationId: "claude-field-migration",
      kindId: "claude" as const,
      executablePath: "/opt/runtime-test/claude",
      version: "2.1.305 (Claude Code)",
    },
    agy = {
      installationId: "agy-field-migration",
      kindId: "agy" as const,
      executablePath: "/opt/runtime-test/agy",
      version: "1.1.22",
      observedAt: "2026-08-29T00:00:00.000Z",
    };
  try {
    writeFileSync(
      path.join(userRoot, "runtime-instances.json"),
      `${JSON.stringify({
        schema: "runtime-instances/v1",
        instances: [
          {
            schemaVersion: 2,
            instanceId: "codex-persisted",
            name: "Codex Persisted",
            kindId: "codex",
            installationId: observed.installationId,
            providerId: "openai",
            models: ["gpt-5.6-sol"],
            defaultModel: "gpt-5.6-sol",
            enabled: true,
            codex: {},
            auth: { mode: "subscription" },
          },
          {
            schemaVersion: 2,
            instanceId: "claude-persisted",
            name: "Claude Persisted",
            kindId: "claude",
            installationId: claude.installationId,
            providerId: "anthropic",
            models: ["claude-fable-5"],
            defaultModel: "claude-fable-5",
            enabled: true,
            claude: {},
            auth: { mode: "subscription" },
          },
          {
            schemaVersion: 2,
            instanceId: "agy-persisted",
            name: "AGY Persisted",
            kindId: "agy",
            installationId: agy.installationId,
            providerId: "google",
            models: ["gemini-3.1-pro-low"],
            defaultModel: "gemini-3.1-pro-low",
            enabled: true,
            agy: {},
            auth: { mode: "subscription" },
          },
        ],
      })}\n`,
    );
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed, claude, agy],
      env: { HOME: "/operator/home", PATH: "/bin" },
      subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
    });
    assert.deepEqual(
      { ...store.read("codex-persisted"), codex: undefined },
      {
        schemaVersion: 2,
        instanceId: "codex-persisted",
        name: "Codex Persisted",
        installationId: observed.installationId,
        installationIdentity: "path-entry/v1",
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        defaultModel: "gpt-5.6-sol",
        enabled: true,
        // dec_DA1602487428A58E8B446ECE38/CH3: persisted instances acquire the default tier.
        tier: 1,
        credentialSource: "operator",
        permissionMode: "bypass",
        isolationState: "operator-environment",
        kindId: "codex",
        auth: { mode: "subscription" },
        codex: undefined,
      },
    );
    assert.deepEqual(
      { ...store.read("claude-persisted"), claude: undefined },
      {
        schemaVersion: 2,
        instanceId: "claude-persisted",
        name: "Claude Persisted",
        installationId: claude.installationId,
        installationIdentity: "path-entry/v1",
        providerId: "anthropic",
        models: ["claude-fable-5"],
        defaultModel: "claude-fable-5",
        enabled: true,
        tier: 1,
        credentialSource: "operator",
        permissionMode: "bypass",
        isolationState: "operator-environment",
        kindId: "claude",
        auth: { mode: "subscription" },
        claude: undefined,
      },
    );
    assert.equal(store.read("agy-persisted")?.permissionMode, "bypass");
    const persisted = JSON.parse(readFileSync(path.join(userRoot, "runtime-instances.json"), "utf8"))
      .instances as Array<Record<string, unknown>>;
    assert.deepEqual(
      persisted.map(({ permissionMode, isolationState }) => ({ permissionMode, isolationState })),
      [
        { permissionMode: "bypass", isolationState: "operator-environment" },
        { permissionMode: "bypass", isolationState: "operator-environment" },
        { permissionMode: "bypass", isolationState: "operator-environment" },
      ],
    );
    const storeAgain = openRuntimeInstanceStore({ userRoot, discover: () => [observed, claude, agy] }),
      mtimeFirst = statSync(path.join(userRoot, "runtime-instances.json")).mtimeMs;
    storeAgain.read("codex-persisted");
    assert.equal(statSync(path.join(userRoot, "runtime-instances.json")).mtimeMs, mtimeFirst);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("runtime auth readiness is explicit, safe, and never falls back across modes", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-readiness-"));
  try {
    let subscriptionReady = false,
      credentialCalls = 0,
      subscriptionCalls = 0;
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      resolveCredential: () => {
        credentialCalls += 1;
        throw new Error("missing");
      },
      subscriptionReady: () => {
        subscriptionCalls += 1;
        return subscriptionReady
          ? { status: "ready", code: null, hint: null }
          : {
              status: "not-ready",
              code: "runtime_subscription_required",
              hint: "Provider subscription authentication is unavailable in this instance state root.",
            };
      },
    });
    store.create({
      schemaVersion: 1,
      instanceId: "codex-sub",
      name: "Codex Subscription",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      model: "gpt-5.6-sol",
      auth: { mode: "subscription" },
    });
    assert.deepEqual(await store.authStatus("codex-sub"), {
      status: "not-ready",
      code: "runtime_subscription_required",
      hint: "Provider subscription authentication is unavailable in this instance state root.",
    });
    assert.equal(credentialCalls, 0);
    assert.equal(subscriptionCalls, 1);
    subscriptionReady = true;
    assert.deepEqual(await store.authStatus("codex-sub"), { status: "ready", code: null, hint: null });
    assert.equal(credentialCalls, 0);
    assert.equal(subscriptionCalls, 2);
    store.create({
      schemaVersion: 1,
      instanceId: "codex-api",
      name: "Codex API",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      model: "gpt-5.6-sol",
      auth: { mode: "api-key", credentialRef: "keychain:harness/missing" },
    });
    assert.deepEqual(await store.authStatus("codex-api"), {
      status: "not-ready",
      code: "runtime_credential_unavailable",
      hint: "The configured runtime API credential is unavailable.",
    });
    assert.equal(subscriptionCalls, 2);
    const receipt = await store.command({ kind: "runtime-instance-show", instanceId: "codex-api", probe: true });
    assert.doesNotMatch(JSON.stringify(receipt), /credentialRef|keychain:|executablePath|\/opt\/runtime-test/u);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("subscription probes distinguish authenticated, unauthenticated, and inconclusive states", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-probe-state-"));
  try {
    let probe: RuntimeAuthReadiness = {
      status: "not-ready",
      code: "runtime_subscription_required",
      hint: "Provider subscription authentication is unavailable in this instance state root.",
    };
    const store = openRuntimeInstanceStore({ userRoot, discover: () => [observed], subscriptionReady: () => probe });
    store.create({
      schemaVersion: 1,
      instanceId: "codex-probe",
      name: "Codex Probe",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      model: "gpt-5.6-sol",
      auth: { mode: "subscription" },
    });
    const unchecked = store.command({ kind: "runtime-instance-show", instanceId: "codex-probe" }).instance as Record<
      string,
      unknown
    >;
    assert.equal(unchecked.authState, "unknown");
    assert.equal((unchecked.authReadiness as Record<string, unknown>).code, "runtime_auth_not_checked");
    const unauthenticated = (
      await store.command({ kind: "runtime-instance-show", instanceId: "codex-probe", probe: true })
    ).instance as Record<string, unknown>;
    assert.equal(unauthenticated.authState, "unauthenticated");
    assert.equal((unauthenticated.authReadiness as Record<string, unknown>).code, "runtime_subscription_required");
    probe = {
      status: "not-ready",
      code: "runtime_auth_probe_failed",
      hint: "Provider authentication probe could not determine readiness.",
    };
    const inconclusive = (
      await store.command({ kind: "runtime-instance-show", instanceId: "codex-probe", probe: true })
    ).instance as Record<string, unknown>;
    assert.equal(inconclusive.authState, "unknown");
    assert.equal((inconclusive.authReadiness as Record<string, unknown>).code, "runtime_auth_probe_failed");
    probe = { status: "ready", code: null, hint: null };
    const authenticated = (
      await store.command({ kind: "runtime-instance-show", instanceId: "codex-probe", probe: true })
    ).instance as Record<string, unknown>;
    assert.equal(authenticated.authState, "authenticated");
  } finally {
    removeTempRepository(userRoot);
  }
});

test("subscription auth commands use the witnessed executable and instance-only state root", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-command-"));
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [observed],
      env: {
        PATH: "/runtime/tools",
        HOME: "/host/home",
        TMPDIR: "/host/tmp",
        OPENAI_API_KEY: "host-secret",
        HTTPS_PROXY: "host-proxy",
      },
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-sub",
      name: "Codex Subscription",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      isolationState: "enforced",
      codex: {},
      auth: { mode: "subscription" },
    });
    const stateRoot = path.join(userRoot, "runtime-instances", "codex-sub"),
      providerConfigDirectory = path.join(stateRoot, "home", ".codex");
    if (process.platform !== "win32") assert.equal(statSync(providerConfigDirectory).mode & 0o777, 0o700);
    assert.equal(existsSync(path.join(stateRoot, "home", ".claude")), false);
    const command = store.prepareAuthCommand("codex-sub", "login");
    assert.equal(command.executablePath, observed.executablePath);
    assert.deepEqual(command.args, ["login"]);
    assert.equal(command.cwd, stateRoot);
    assert.deepEqual(
      command.env,
      expectedIsolatedEnvironment(stateRoot, "codex", {
        PATH: "/runtime/tools",
        CODEX_HOME: providerConfigDirectory,
      }),
    );
    assert.deepEqual(store.prepareAuthCommand("codex-sub", "logout").args, ["logout"]);
    store.command({ kind: "runtime-instance-update", instanceId: "codex-sub", enabled: false });
    assert.deepEqual(store.prepareAuthCommand("codex-sub", "login").args, ["login"]);
    assert.deepEqual(store.prepareAuthCommand("codex-sub", "logout").args, ["logout"]);
    store.create({
      schemaVersion: 1,
      instanceId: "codex-api",
      name: "Codex API",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      model: "gpt-5.6-sol",
      auth: { mode: "api-key", credentialRef: "keychain:harness/codex-api" },
    });
    assert.throws(
      () => store.prepareAuthCommand("codex-api", "login"),
      (error: unknown) => codedAs(error, "runtime_auth_mode_mismatch"),
    );
  } finally {
    removeTempRepository(userRoot);
  }
});

test("ensureAuthInstallations reuses cached witnesses and refreshes only on cold cache", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-auth-discovery-cache-"));
  let current: readonly RuntimeInstallationWitness[] = [observed],
    refreshCalls = 0;
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => current,
      refreshDiscovery: async () => {
        refreshCalls += 1;
        current = [observed];
        return current;
      },
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-cached",
      name: "Codex Cached",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      isolationState: "enforced",
      codex: {},
      auth: { mode: "subscription" },
    });
    store.create({
      schemaVersion: 1,
      instanceId: "codex-api-cached",
      name: "Codex API",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "openai",
      model: "gpt-5.6-sol",
      auth: { mode: "api-key", credentialRef: "keychain:harness/codex-api" },
    });
    await ensureRuntimeAuthInstallations({
      config: store.read("codex-cached"),
      discover: store.discover,
      refreshInstallations: store.refreshInstallations,
    });
    await ensureRuntimeAuthInstallations({
      config: store.read("codex-api-cached"),
      discover: store.discover,
      refreshInstallations: store.refreshInstallations,
    });
    await ensureRuntimeAuthInstallations({
      config: store.read("missing-instance"),
      discover: store.discover,
      refreshInstallations: store.refreshInstallations,
    });
    assert.equal(refreshCalls, 0, "warm cache and non-subscription/missing instances must not rescan all CLIs");

    current = [];
    await ensureRuntimeAuthInstallations({
      config: store.read("codex-cached"),
      discover: store.discover,
      refreshInstallations: store.refreshInstallations,
    });
    assert.equal(refreshCalls, 1, "cold cache must refresh discovery once before prepareAuthCommand");
    assert.equal(store.prepareAuthCommand("codex-cached", "login").executablePath, observed.executablePath);
  } finally {
    removeTempRepository(userRoot);
  }
});

test("credential references accept the backend-agnostic grammar and legacy keychain form", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-credential-grammar-")),
    store = openRuntimeInstanceStore({ userRoot, discover: () => [observed] });
  try {
    const base = {
      schemaVersion: 1 as const,
      kindId: "codex" as const,
      installationId: observed.installationId,
      providerId: "openai",
      model: "gpt-5.6-sol",
      auth: { mode: "api-key" as const, credentialRef: "" },
    };
    for (const reference of [
      "credential:v1:codex-review",
      "credential:v1:openai-main-2",
      "keychain:harness/codex-review",
    ]) {
      const config = {
          ...base,
          instanceId: "codex-grammar",
          name: "Codex Grammar",
          auth: { mode: "api-key" as const, credentialRef: reference },
        },
        created = store.create(config);
      assert.deepEqual(created.models, ["gpt-5.6-sol"]);
      assert.equal(created.defaultModel, "gpt-5.6-sol");
      assert.equal(created.enabled, true);
      store.delete("codex-grammar");
    }
    for (const reference of [
      "credential:v1:-leading",
      "credential:v2:codex",
      "keychain:a/b/c",
      "plaintext-secret",
      "credential:v1:",
    ])
      assert.throws(
        () =>
          store.create({
            ...base,
            instanceId: "codex-grammar",
            name: "Codex Grammar",
            auth: { mode: "api-key", credentialRef: reference },
          }),
        (error: unknown) => codedAs(error, "invalid_credential_reference"),
      );
  } finally {
    removeTempRepository(userRoot);
  }
});

test("DeepSeek Harness is discovered from PATH without a desktop App", async () => {
  const bin = mkdtempSync(path.join(tmpdir(), "ha-dsh-path-"));
  try {
    const executablePath = writeProviderExecutable(path.join(bin, "dsh"), 'console.log("dsh 0.2.1");\n'),
      installations = await discoverRuntimeInstallations({
        env: { PATH: `${bin}${path.delimiter}${bin}` },
        platform: process.platform === "win32" ? "win32" : "linux",
      });
    assert.equal(installations.length, 1, `temporary PATH dsh witnesses: ${JSON.stringify(installations)}`);
    assert.equal(installations[0]!.kindId, "deepseek-harness");
    assert.equal(installations[0]!.executablePath, realpathSync(executablePath));
    assert.equal(installations[0]!.version, "dsh 0.2.1");
    assert.equal(installations[0]!.models, undefined, "DSH has no CLI model catalog");
  } finally {
    removeTempRepository(bin);
  }
});

test("OpenCode bundled entries expand only from the supplied HOME", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-opencode-home-discovery-")),
    executable = runtimeKindForId("opencode").executable,
    original = executable.bundledEntries;
  try {
    const home = path.join(root, "home");
    mkdirSync(home, { recursive: true });
    mkdirSync(path.join(home, ".opencode", "bin"), { recursive: true });
    mkdirSync(path.join(home, ".bun", "bin"), { recursive: true });
    const first = writeProviderExecutable(path.join(home, ".opencode/bin/opencode"), 'console.log("v2.5.1");\n'),
      second = writeProviderExecutable(path.join(home, ".bun/bin/opencode"), 'console.log("v2.5.1");\n');
    Object.defineProperty(executable, "bundledEntries", {
      value: { darwin: ["~/.opencode/bin/opencode", "~/.bun/bin/opencode"] },
    });
    const installations = await discoverRuntimeInstallations({ env: { HOME: home, PATH: "" }, platform: "darwin" });
    assert.deepEqual(
      installations
        .filter(({ kindId }) => kindId === "opencode")
        .map(({ executablePath }) => executablePath)
        .sort(),
      [first, second].map((entry) => realpathSync(entry)).sort(),
    );
    assert.deepEqual(await discoverRuntimeInstallations({ env: { PATH: "" }, platform: "darwin" }), []);
  } finally {
    Object.defineProperty(executable, "bundledEntries", { value: original });
    removeTempRepository(root);
  }
});

test("OpenCode standalone auth list reports metadata readiness and fails closed", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-opencode-auth-list-"));
  try {
    for (const scenario of [
      { output: "OpenRouter API key stored", expected: "ready" },
      { output: "OpenRouter OAuth environment", expected: "ready" },
      { output: "No authenticated integrations", expected: "runtime_subscription_required" },
      { output: "", expected: "runtime_subscription_required", exit: 2 },
      { output: "", expected: "runtime_auth_probe_failed", timeout: true },
    ] as const) {
      const executablePath = writeProviderExecutable(
        path.join(root, `opencode-${scenario.expected}-${"timeout" in scenario ? "timeout" : "normal"}`),
        `if (process.argv.slice(2).join(" ") !== "--standalone auth list") process.exit(9);\n${
          "timeout" in scenario
            ? "setTimeout(() => {}, 15000);"
            : `console.log(${JSON.stringify(scenario.output)}); process.exit(${"exit" in scenario ? scenario.exit : 0});`
        }\n`,
      );
      const readiness = await providerSubscriptionReadiness(
        {
          installation: { ...observed, kindId: "opencode", executablePath, version: "v2.5.1" },
          env: { HOME: root },
          isolationState: "enforced",
        },
        "darwin",
      );
      assert.equal(readiness.status, scenario.expected === "ready" ? "ready" : "not-ready", JSON.stringify(readiness));
      if (scenario.expected !== "ready") assert.equal(readiness.code, scenario.expected);
      else assert.equal(readiness.basis, "metadata");
    }
  } finally {
    removeTempRepository(root);
  }
});

test("win32 discovery finds DeepSeek Harness dsh.cmd and forwards version argv", async () => {
  const bin = mkdtempSync(path.join(tmpdir(), "ha-dsh-cmd-")),
    witness = path.join(bin, "argv.json");
  try {
    const executablePath = writeProviderExecutable(
      path.join(bin, process.platform === "win32" ? "dsh" : "dsh.cmd"),
      `require("node:fs").writeFileSync(${JSON.stringify(witness)}, JSON.stringify(process.argv.slice(2))); console.log("dsh 0.2.1");\n`,
    );
    // On POSIX, a controlled cmd.exe fixture exercises the production .cmd wrapper.
    // Windows uses its real cmd.exe and the shared fixture's native .cmd shim.
    if (process.platform !== "win32")
      writeProviderExecutable(
        path.join(bin, "cmd.exe"),
        'const assert = require("node:assert/strict"); assert.deepEqual(process.argv.slice(2, 6), ["/e:ON", "/v:OFF", "/d", "/c"]); const match = /^""([^"]+)" --version"$/.exec(process.argv[6]); assert.ok(match); require("node:child_process").execFileSync(process.execPath, [match[1], "--version"], { stdio: "inherit" });\n',
      );
    const installations = await discoverRuntimeInstallations({ env: { PATH: bin }, platform: "win32" });
    assert.equal(installations.length, 1, JSON.stringify(installations));
    assert.equal(installations[0]!.kindId, "deepseek-harness");
    assert.equal(installations[0]!.executablePath, realpathSync(executablePath));
    assert.equal(installations[0]!.version, "dsh 0.2.1");
    assert.deepEqual(JSON.parse(readFileSync(witness, "utf8")), ["--version"]);
  } finally {
    removeTempRepository(bin);
  }
});

test("DeepSeek Harness bundle discovery works with empty PATH and is scoped to darwin", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-dsh-bundle-")),
    witness = path.join(root, "argv.json");
  try {
    const bundle = writeProviderExecutable(
      path.join(root, "dsh"),
      `require("node:fs").writeFileSync(${JSON.stringify(witness)}, JSON.stringify(process.argv.slice(2))); console.log("dsh-bundled");\n`,
    );
    await withDshBundle(bundle, async () => {
      for (const platform of ["linux", "win32"] as const) {
        assert.deepEqual(await discoverRuntimeInstallations({ env: { PATH: "" }, platform }), [], platform);
        assert.equal(existsSync(witness), false, `${platform} must not execute the macOS bundle`);
      }
      const installations = await discoverRuntimeInstallations({ env: { PATH: "" }, platform: "darwin" });
      assert.equal(installations.length, 1);
      assert.equal(installations[0]!.kindId, "deepseek-harness");
      assert.equal(installations[0]!.executableEntryPath, bundle);
      assert.equal(installations[0]!.executablePath, realpathSync(bundle));
      assert.equal(installations[0]!.version, "dsh-bundled");
      assert.deepEqual(JSON.parse(readFileSync(witness, "utf8")), ["--version"]);
    });
  } finally {
    removeTempRepository(root);
  }
});

test("DeepSeek Harness ignores missing bundles and bundles whose version probe fails", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-dsh-bundle-invalid-"));
  try {
    for (const entry of [
      path.join(root, "missing-dsh"),
      writeProviderExecutable(path.join(root, "dsh"), "process.exit(7);\n"),
    ])
      await withDshBundle(entry, async () => {
        assert.deepEqual(await discoverRuntimeInstallations({ env: { PATH: "" }, platform: "darwin" }), []);
      });
  } finally {
    removeTempRepository(root);
  }
});

test("DeepSeek Harness retains distinct PATH and bundle installations", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-dsh-coexist-")),
    bin = path.join(root, "bin");
  try {
    mkdirSync(bin);
    const entry = writeProviderExecutable(path.join(bin, "dsh"), 'console.log("dsh-path");\n'),
      bundle = writeProviderExecutable(path.join(root, "dsh"), 'console.log("dsh-bundle");\n');
    await withDshBundle(bundle, async () => {
      const installations = await discoverRuntimeInstallations({
        env: { PATH: bin },
        // Windows uses native PATH suffixes; the bundle is only considered on darwin.
        platform: process.platform === "win32" ? "win32" : "darwin",
      });
      assert.deepEqual(
        installations.map(({ executablePath }) => executablePath).sort(),
        (process.platform === "win32" ? [entry] : [entry, bundle]).map((file) => realpathSync(file)).sort(),
      );
      assert.equal(new Set(installations.map(({ installationId }) => installationId)).size, installations.length);
    });
  } finally {
    removeTempRepository(root);
  }
});

test("Pi auth exit codes distinguish missing and invalid provider credentials", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-pi-auth-exit-"));
  t.after(() => removeTempRepository(root));
  const executablePath = writeProviderExecutable(
    path.join(root, "pi-auth"),
    `const code = Number(process.env.PI_AUTH_EXIT_CODE);
console.log(JSON.stringify({ status: code === 0 ? "ready" : process.env.PI_AUTH_STATUS ?? (code === 2 ? "invalid" : "not_ready"), provider: "google-ai-ultra", authType: "oauth" }));
process.exitCode = code;
`,
  );
  const installation = { ...observed, kindId: "pi" as const, executablePath };
  const probe = (exitCode: number, status?: string) =>
    providerSubscriptionReadiness(
      {
        installation,
        env: { PATH: process.env.PATH, HOME: root, PI_AUTH_EXIT_CODE: String(exitCode), PI_AUTH_STATUS: status },
        isolationState: "operator-environment",
        providerId: "google-ai-ultra",
      },
      process.platform,
    );

  assert.equal((await probe(0)).status, "ready");
  assert.equal((await probe(1)).code, "runtime_subscription_required");
  assert.equal((await probe(2)).code, "runtime_subscription_invalid");
  assert.equal((await probe(1, "invalid")).code, "runtime_auth_probe_failed");
  assert.equal((await probe(2, "not_ready")).code, "runtime_auth_probe_failed");
});

test("Pi auth probe reports malformed command output instead of masking its exit code", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-pi-auth-invalid-json-"));
  t.after(() => removeTempRepository(root));
  const executablePath = writeProviderExecutable(
    path.join(root, "pi-auth"),
    `console.log("not JSON");
process.exitCode = Number(process.env.PI_AUTH_EXIT_CODE);
`,
  );
  const result = await providerSubscriptionReadiness(
    {
      installation: { ...observed, kindId: "pi", executablePath },
      env: { PATH: process.env.PATH, HOME: root, PI_AUTH_EXIT_CODE: "2" },
      isolationState: "operator-environment",
      providerId: "google-ai-ultra",
    },
    process.platform,
  );

  assert.equal(result.code, "runtime_auth_probe_failed");
});

test(
  "DeepSeek Harness deduplicates a PATH symlink to its bundle and keeps the PATH identity",
  { skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-dsh-bundle-link-")),
      bin = path.join(root, "bin"),
      witness = path.join(root, "probes");
    try {
      mkdirSync(bin);
      const bundle = writeProviderExecutable(
        path.join(root, "dsh"),
        `require("node:fs").appendFileSync(${JSON.stringify(witness)}, "x"); console.log("dsh-bundle");\n`,
      );
      const entry = path.join(bin, "dsh");
      symlinkSync(bundle, entry);
      await withDshBundle(bundle, async () => {
        const installations = await discoverRuntimeInstallations({ env: { PATH: bin }, platform: "darwin" });
        assert.equal(installations.length, 1);
        assert.equal(installations[0]!.executableEntryPath, entry, "PATH takes priority over the bundle entry");
        assert.equal(installations[0]!.executablePath, realpathSync(bundle));
        assert.equal(readFileSync(witness, "utf8"), "x", "the shared target is probed only once");
        const pathOnly = await discoverRuntimeInstallations({ env: { PATH: bin }, platform: "linux" });
        assert.equal(installations[0]!.installationId, pathOnly[0]!.installationId);
      });
    } finally {
      removeTempRepository(root);
    }
  },
);

// Replace only the declaration's candidate path, then exercise real filesystem and
// subprocess probes. Never create or modify an App in the operator's /Applications.
async function withDshBundle(entry: string, run: () => Promise<void>): Promise<void> {
  const executable = runtimeKindForId("deepseek-harness").executable,
    original = executable.bundledEntries;
  Object.defineProperty(executable, "bundledEntries", { value: { darwin: [entry] } });
  try {
    await run();
  } finally {
    Object.defineProperty(executable, "bundledEntries", { value: original });
  }
}

// The PATHEXT suffix enumeration is observable from any host: a POSIX host
// witnesses the argv-direct `.exe`-suffixed probe directly, while a real
// Windows host witnesses the same enumeration through the `.cmd` shim the
// shared provider stub fixture produces.
test("win32 installation discovery probes PATHEXT suffixes and witnesses the shim", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-win32-discovery-")),
    bin = path.join(root, "bin");
  try {
    mkdirSync(bin);
    const executablePath = writeProviderExecutable(
      process.platform === "win32" ? path.join(bin, "codex") : path.join(bin, "codex.exe"),
      'console.log("stub-runtime-1.0.0");\n',
    );
    const installations = await discoverRuntimeInstallations({
      env: { PATH: bin },
      platform: "win32",
      now: () => "2026-08-15T01:00:00.000Z",
    });
    assert.equal(installations.length, 1);
    assert.deepEqual(
      {
        kindId: installations[0]!.kindId,
        version: installations[0]!.version,
        observedAt: installations[0]!.observedAt,
      },
      { kindId: "codex", version: "stub-runtime-1.0.0", observedAt: "2026-08-15T01:00:00.000Z" },
    );
    assert.equal(
      installations[0]!.executablePath.endsWith(process.platform === "win32" ? "codex.cmd" : "codex.exe"),
      true,
    );
    assert.equal(installations[0]!.executablePath, realpathSync(executablePath));
  } finally {
    removeTempRepository(root);
  }
});

// The shared stub fixture must forward argv through the platform's real launch
// shape for version, login-status, and Codex provider-request commands.
test("the shared provider stub fixture forwards probe argv on every platform", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-stub-fixture-")),
    bin = path.join(root, "bin"),
    witness = path.join(root, "argv-witness.json"),
    userRoot = path.join(root, "user"),
    script = path.join(bin, "codex");
  try {
    requireDirectory(bin);
    const executablePath = writeProviderExecutable(
      script,
      `const fs = require("node:fs");\nconst argv = process.argv.slice(2), calls = fs.existsSync(${JSON.stringify(witness)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(witness)}, "utf8")) : [];\ncalls.push(argv); fs.writeFileSync(${JSON.stringify(witness)}, JSON.stringify(calls));\nif (argv[0] === "--version") { console.log("stub-runtime-1.0.0"); process.exit(0); }\nif (argv[0] === "debug") { console.log(JSON.stringify({ models: [{ slug: "argv-model" }] })); process.exit(0); }\nif (argv.length === 2 && argv[0] === "login" && argv[1] === "status") process.exit(0);\nif (argv[0] === "exec") { console.log(JSON.stringify({ type: "turn.completed" })); process.exit(0); }\nprocess.exit(9);\n`,
    );
    assert.equal(readFileSync(script, "utf8").startsWith(`#!${process.execPath}\n`), true);
    if (process.platform === "win32") assert.equal(executablePath.endsWith(".cmd"), true);
    else assert.equal(statSync(script).mode & 0o777, 0o755);
    const installations = await discoverRuntimeInstallations({ env: { PATH: bin } });
    assert.equal(installations.length, 1, JSON.stringify(installations));
    assert.equal(installations[0]!.executablePath, realpathSync(executablePath));
    assert.equal(installations[0]!.version, "stub-runtime-1.0.0");
    const store = openRuntimeInstanceStore({ userRoot, discover: () => installations });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-stub-argv",
      name: "Codex Stub Argv",
      kindId: "codex",
      installationId: installations[0]!.installationId,
      providerId: "openai",
      models: ["argv-model"],
      defaultModel: "argv-model",
      enabled: true,
      codex: {},
      auth: { mode: "subscription" },
    });
    assert.deepEqual(await store.authStatus("codex-stub-argv"), {
      status: "ready",
      code: null,
      hint: null,
      basis: "metadata",
    });
    const calls = JSON.parse(readFileSync(witness, "utf8")) as string[][];
    assert.deepEqual(calls[2], ["login", "status"]);
    assert.deepEqual(calls[3], ["app-server"]);
    assert.equal(calls.length, 4, "read-only Codex probe must not invoke codex exec");
    const prepared = await store.prepareLaunch("codex-stub-argv", {
      cwd: root,
      prompt: "verify launch argv",
    });
    assert.equal(prepared.args[0], "exec");
    assert.ok(prepared.args.includes("argv-model"));
  } finally {
    removeTempRepository(root);
  }
});

test("runtime instance update edits the base URL of an existing instance", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-instance-base-url-"));
  try {
    const store = openRuntimeInstanceStore({ userRoot, discover: () => [observed] });
    store.command({
      kind: "runtime-instance-create",
      instanceId: "codex-edit",
      name: "Codex Edit",
      kindId: "codex",
      installationId: observed.installationId,
      providerId: "codex_local_access",
      models: ["gpt-5.6-sol"],
      codex: { baseUrl: "http://127.0.0.1:1/v1", wireApi: "responses" },
      authMode: "api-key",
      credentialRef: "keychain:harness/codex-edit",
    });
    const replaced = store.command({
      kind: "runtime-instance-update",
      instanceId: "codex-edit",
      baseUrl: "https://api.new-endpoint.example/v1",
    });
    assert.equal(
      (replaced.instance as { readonly configuration: { readonly baseUrl: string | null } }).configuration.baseUrl,
      "https://api.new-endpoint.example/v1",
    );
    // An untouched base URL survives an unrelated update.
    const renamed = store.command({ kind: "runtime-instance-update", instanceId: "codex-edit", name: "Codex Edited" });
    assert.equal(
      (renamed.instance as { readonly configuration: { readonly baseUrl: string | null } }).configuration.baseUrl,
      "https://api.new-endpoint.example/v1",
    );
    // An explicit empty base URL clears back to the official endpoint.
    const cleared = store.command({ kind: "runtime-instance-update", instanceId: "codex-edit", baseUrl: "" });
    assert.equal(
      (
        cleared.instance as {
          readonly configuration: { readonly baseUrl: string | null; readonly baseUrlConfigured: boolean };
        }
      ).configuration.baseUrl,
      null,
    );
    assert.equal(
      (cleared.instance as { readonly configuration: { readonly baseUrlConfigured: boolean } }).configuration
        .baseUrlConfigured,
      false,
    );
    // Same edit path for a claude API-override instance.
    const claudeInstallation = {
      ...observed,
      installationId: "claude-edit",
      kindId: "claude" as const,
      executablePath: "/opt/runtime-test/claude",
      version: "2.1.305 (Claude Code)",
    };
    const claudeStore = openRuntimeInstanceStore({ userRoot, discover: () => [claudeInstallation] });
    claudeStore.command({
      kind: "runtime-instance-create",
      instanceId: "claude-edit",
      name: "Claude Edit",
      kindId: "claude",
      installationId: claudeInstallation.installationId,
      providerId: "anthropic",
      models: ["claude-fable-5"],
      claude: { effort: "high", baseUrl: "https://old-gateway.example/v1" },
      authMode: "api-key",
      credentialRef: "keychain:harness/claude-edit",
    });
    const claudeReplaced = claudeStore.command({
      kind: "runtime-instance-update",
      instanceId: "claude-edit",
      baseUrl: "https://new-gateway.example/v1",
    });
    assert.equal(
      (claudeReplaced.instance as { readonly configuration: { readonly baseUrl: string | null } }).configuration
        .baseUrl,
      "https://new-gateway.example/v1",
    );
    assert.equal(
      (claudeReplaced.instance as { readonly configuration: { readonly effort: string | null } }).configuration.effort,
      "high",
    );
    // Insecure endpoints are rejected by the same validation create uses.
    assert.throws(
      () =>
        store.command({
          kind: "runtime-instance-update",
          instanceId: "codex-edit",
          baseUrl: "http://insecure.example/v1",
        }),
      (error: unknown) => codedAs(error, "invalid_base_url"),
    );
    // agy has no API mode and no base URL at all.
    const agyInstallation = {
      ...observed,
      installationId: "agy-edit",
      kindId: "agy" as const,
      executablePath: "/opt/runtime-test/agy",
    };
    const agyStore = openRuntimeInstanceStore({ userRoot, discover: () => [agyInstallation] });
    agyStore.command({
      kind: "runtime-instance-create",
      instanceId: "agy-edit",
      name: "Agy Edit",
      kindId: "agy",
      providerId: "google",
      models: ["gemini"],
      authMode: "subscription",
    });
    assert.throws(
      () =>
        agyStore.command({
          kind: "runtime-instance-update",
          instanceId: "agy-edit",
          baseUrl: "https://api.example/v1",
        }),
      (error: unknown) => codedAs(error, "invalid_runtime_kind_config"),
    );
  } finally {
    removeTempRepository(userRoot);
  }
});

test(
  "win32 discovery and subscription readiness handle mixed-case Path/ComSpec and .cmd probe shims",
  { skip: process.platform !== "win32" ? "requires Windows .cmd execution semantics" : false },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-win32-probe-readiness-"));
    try {
      const bin = path.join(root, "bin");
      mkdirSync(bin, { recursive: true });
      const codex = writeProviderExecutable(
        path.join(bin, "codex"),
        `const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 1.0.0"); process.exit(0); }
if (args[0] === "login" && args[1] === "status") { process.exit(process.env.PROBE_READY === "1" ? 0 : 1); }
process.exit(2);
`,
      );
      const mixedCaseEnv: NodeJS.ProcessEnv = {
        Path: `${bin}${path.delimiter}${process.env.Path ?? process.env.PATH ?? ""}`,
        ComSpec: process.env.ComSpec ?? process.env.COMSPEC,
        SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
        SystemDrive: process.env.SystemDrive ?? process.env.SYSTEMDRIVE,
        PATHEXT: process.env.PATHEXT,
        USERPROFILE: root,
      };
      const witnessed = await discoverRuntimeInstallations({ env: mixedCaseEnv, platform: "win32" });
      const found = witnessed.find(
        (entry) =>
          entry.kindId === "codex" && entry.executablePath.toLowerCase() === realpathSync.native(codex).toLowerCase(),
      );
      assert.ok(found, `expected mixed-case Path discovery to witness ${codex}; saw ${JSON.stringify(witnessed)}`);

      const ready = await providerSubscriptionReadiness(
        { installation: found, env: { ...mixedCaseEnv, PROBE_READY: "1" }, isolationState: "enforced" },
        "win32",
      );
      assert.equal(ready.status, "ready", JSON.stringify(ready));

      const unauthenticated = await providerSubscriptionReadiness(
        { installation: found, env: { ...mixedCaseEnv, PROBE_READY: "0" }, isolationState: "enforced" },
        "win32",
      );
      assert.equal(unauthenticated.status, "not-ready");
      assert.equal(unauthenticated.code, "runtime_subscription_required");

      writeProviderExecutable(
        path.join(bin, "pi"),
        `const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.9.1"); process.exitCode = 0; return; }
if (args[0] === "auth" && args[1] === "check" && args[2] === "--provider" && args[4] === "--json") {
  console.log(JSON.stringify({ status: process.env.PROBE_READY === "1" ? "ready" : "not_ready", provider: args[3], authType: "oauth" }));
  process.exitCode = process.env.PROBE_READY === "2" ? 2 : process.env.PROBE_READY === "0" ? 1 : 0;
  return;
}
`,
      );
      const piWitness = (
        await discoverRuntimeInstallations({
          env: { ...mixedCaseEnv, Path: `${bin}${path.delimiter}${mixedCaseEnv.Path}` },
          platform: "win32",
        })
      ).find((entry) => entry.kindId === "pi");
      assert.ok(piWitness, "Pi .cmd discovery should follow PATHEXT on Windows");
      assert.equal(piWitness.version, "1.9.1");
      const piReady = await providerSubscriptionReadiness(
        {
          installation: piWitness,
          env: { ...mixedCaseEnv, PROBE_READY: "1" },
          isolationState: "operator-environment",
          providerId: "google-ai-ultra",
        },
        "win32",
      );
      assert.equal(piReady.status, "ready", JSON.stringify(piReady));
      const piMissing = await providerSubscriptionReadiness(
        {
          installation: piWitness,
          env: { ...mixedCaseEnv, PROBE_READY: "0" },
          isolationState: "operator-environment",
          providerId: "google-ai-ultra",
        },
        "win32",
      );
      assert.equal(piMissing.code, "runtime_subscription_required");

      const piInvalidExecutable = writeProviderExecutable(
        path.join(bin, "pi-invalid"),
        `console.log(JSON.stringify({ status: "invalid", provider: "google-ai-ultra" }));
process.exitCode = 2;
`,
      );
      const piInvalid = await providerSubscriptionReadiness(
        {
          installation: { ...piWitness, executablePath: piInvalidExecutable },
          env: { ...mixedCaseEnv, PROBE_READY: "2" },
          isolationState: "operator-environment",
          providerId: "google-ai-ultra",
        },
        "win32",
      );
      assert.equal(piInvalid.code, "runtime_subscription_invalid");

      const okFixture = probeSuccessExecutable(root);
      const fixtureReady = await providerSubscriptionReadiness(
        {
          installation: { ...found, executablePath: okFixture },
          env: mixedCaseEnv,
          isolationState: "operator-environment",
        },
        "win32",
      );
      assert.equal(fixtureReady.status, "ready", JSON.stringify(fixtureReady));

      const missing = await providerSubscriptionReadiness(
        {
          installation: { ...found, executablePath: path.join(root, "does-not-exist.cmd") },
          env: mixedCaseEnv,
          isolationState: "operator-environment",
        },
        "win32",
      );
      assert.equal(missing.status, "not-ready");
      assert.equal(missing.code, "runtime_auth_probe_failed");
    } finally {
      removeTempRepository(root);
    }
  },
);

function requireDirectory(directory: string): void {
  mkdirSync(directory);
}
function expectedIsolatedEnvironment(
  stateRoot: string,
  kindId: "claude" | "codex" | "zcode" | "agy",
  extra: NodeJS.ProcessEnv = {},
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const home = path.join(stateRoot, "home"),
    tmp = path.join(stateRoot, "tmp"),
    provider =
      kindId === "claude"
        ? { CLAUDE_CONFIG_DIR: path.join(home, ".claude") }
        : kindId === "codex"
          ? { CODEX_HOME: path.join(home, ".codex") }
          : {};
  return platform === "win32"
    ? {
        USERPROFILE: home,
        TEMP: tmp,
        TMP: tmp,
        APPDATA: path.join(home, "AppData", "Roaming"),
        LOCALAPPDATA: path.join(home, "AppData", "Local"),
        ...provider,
        ...extra,
      }
    : {
        HOME: home,
        TMPDIR: tmp,
        XDG_RUNTIME_DIR: path.join(stateRoot, "run"),
        ...provider,
        ...extra,
      };
}
