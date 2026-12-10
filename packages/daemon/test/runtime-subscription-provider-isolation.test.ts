// harness-test-tier: contract
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instance-store.ts";
import { runtimeInstanceConfig } from "../src/daemon-host/agent-runtime-instance-config.ts";
import { isolatedEnvironment, launchEnvironment } from "../src/daemon-host/agent-runtime-launch-config.ts";
import { versionProbeEnvironment } from "../src/daemon-host/agent-runtime-installation-discovery.ts";
import {
  runtimeKindForId,
  supportsRuntimeSubscriptionMultiAccountIsolation,
} from "../src/runtime-engine/runtime-inventory.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { codedAs } from "./agent-runtime-instance-environment.fixture.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// dec_DA1602487428A58E8B446ECE38 CH1: only pairs verified against native credential storage are enabled.
const providers = ["codex", "codex-acp", "claude", "claude-acp", "devin", "opencode", "minimax-code"] as const;
const witness = (kindId: RuntimeInstallationWitness["kindId"]): RuntimeInstallationWitness => ({
  installationId: `${kindId}-installation`,
  kindId,
  executablePath: `/opt/test/${kindId}`,
  version: "9999.1.0",
  observedAt: "2026-11-14T00:00:00.000Z",
});

for (const kindId of providers) {
  test(`${kindId} independent accounts keep login, launch and credentials inside their own HOME`, async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-provider-isolation-")),
      operatorHome = path.join(userRoot, "operator-home"),
      declaration = runtimeKindForId(kindId),
      providerDirectory = declaration.executable.configDirectory,
      authFile = declaration.executable.authFile!,
      operatorAuth = path.join(
        operatorHome,
        providerDirectory,
        authFile,
        ...(kindId === "minimax-code" ? ["fixture"] : []),
      ),
      installations = providers.map(witness);
    mkdirSync(path.dirname(operatorAuth), { recursive: true });
    writeFileSync(operatorAuth, "test-operator-account");
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        platform: "darwin",
        env: {
          PATH: process.env.PATH,
          HOME: operatorHome,
          CODEX_HOME: path.join(operatorHome, ".codex"),
          CLAUDE_CONFIG_DIR: path.join(operatorHome, ".claude"),
          XDG_DATA_HOME: path.join(operatorHome, "shared-data"),
          MINIMAX_DATA_DIR: path.join(operatorHome, ".minimax"),
          ANTHROPIC_AUTH_TOKEN: "test-operator-token",
          OPENAI_API_KEY: "test-operator-key",
        },
        discover: () => installations,
        subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
      });
      const homes: string[] = [];
      for (const suffix of ["one", "two"]) {
        const instanceId = `${kindId}-${suffix}`;
        // dec_DA1602487428A58E8B446ECE38/CH2: this launch-isolation fixture represents an
        // account whose catalog was already observed; authentication alone does not grant a model.
        const created = store.create({
          schemaVersion: 2,
          instanceId,
          name: instanceId,
          kindId,
          installationId: witness(kindId).installationId,
          providerId: declaration.defaultProviderId,
          models: ["test-model"],
          availableModels: ["test-model"],
          defaultModel: "test-model",
          enabled: true,
          isolationState: "enforced",
          auth: { mode: "subscription" },
          credentialSource: "instance",
          [kindId]: {},
        });
        assert.equal(created.isolationState, "enforced");
        const login = store.prepareAuthCommand(instanceId, "login"),
          home = path.join(userRoot, "runtime-instances", instanceId, "home"),
          directory = path.join(home, providerDirectory),
          localAuth = path.join(directory, authFile),
          credentialFile = kindId === "minimax-code" ? path.join(localAuth, "fixture") : localAuth,
          nativeKind = kindId === "codex-acp" ? "codex" : kindId === "claude-acp" ? "claude" : kindId;
        homes.push(home);
        assert.equal(login.env.HOME, home);
        assert.equal(login.executablePath, witness(nativeKind).executablePath);
        assert.deepEqual(
          login.args,
          kindId.startsWith("codex") || kindId === "minimax-code"
            ? ["login"]
            : kindId === "opencode"
              ? ["--standalone", "auth", "login"]
              : ["auth", "login"],
        );
        assert.equal(existsSync(localAuth), false, "instance accounts must not link or copy operator credentials");
        mkdirSync(path.dirname(credentialFile), { recursive: true });
        writeFileSync(credentialFile, `test-account-${suffix}`);
        assert.equal(lstatSync(credentialFile).isSymbolicLink(), false);
        const launch = await store.prepareLaunch(instanceId, { cwd: userRoot, prompt: "test isolation" });
        assert.equal(launch.env.HOME, home);
        if (kindId === "opencode") assert.deepEqual(launch.args, ["acp"]);
        if (declaration.executable.configHomeEnvironment)
          assert.equal(launch.env[declaration.executable.configHomeEnvironment], directory);
        for (const key of ["ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "XDG_DATA_HOME", "MINIMAX_DATA_DIR"])
          assert.equal(launch.env[key], undefined, `operator ${key} must not escape into the instance`);
        const logout = store.prepareAuthCommand(instanceId, "logout");
        if (kindId === "opencode") assert.deepEqual(logout.args, ["--standalone", "auth", "logout"]);
        assert.equal(readFileSync(credentialFile, "utf8"), `test-account-${suffix}`);
        if (kindId.startsWith("codex")) {
          assert.match(
            readFileSync(path.join(directory, "config.toml"), "utf8"),
            /^cli_auth_credentials_store = "file"$/mu,
          );
          if (kindId === "codex-acp")
            assert.equal(JSON.parse(launch.env.CODEX_CONFIG!).cli_auth_credentials_store, "file");
        }
      }
      if (kindId === "opencode") {
        store.command({ kind: "runtime-instance-delete", instanceId: "opencode-two" });
        const firstHome = path.join(userRoot, "runtime-instances", "opencode-one", "home"),
          firstDirectory = path.join(firstHome, providerDirectory),
          firstAuth = path.join(firstDirectory, authFile);
        for (const sidecar of ["-wal", "-shm"]) writeFileSync(`${firstAuth}${sidecar}`, `instance-${sidecar}`);
        store.command({ kind: "runtime-instance-update", instanceId: "opencode-one", credentialSource: "operator" });
        assert.equal(existsSync(firstAuth), false);
        assert.equal(existsSync(`${firstAuth}-wal`), false);
        assert.equal(existsSync(`${firstAuth}-shm`), false);
        assert.equal(readFileSync(operatorAuth, "utf8"), "test-operator-account");
        assert.equal(
          existsSync(path.join(firstDirectory, authFile)),
          false,
          "SQLite operator credentials must not be symlinked",
        );
      }
      assert.notEqual(homes[0], homes[1]);
      assert.equal(readFileSync(operatorAuth, "utf8"), "test-operator-account");
      const cold = openRuntimeInstanceStore({ userRoot, platform: "darwin", discover: () => [] });
      const list = cold.command({ kind: "runtime-instance-list", all: true });
      assert.equal(
        (list.instances as unknown[]).length,
        kindId === "opencode" ? 1 : 2,
        "cold list --all must accept enforced subscriptions",
      );
    } finally {
      removeTempRepository(userRoot);
    }
  });

  test(`${kindId} rejects undeclared platforms and weakened isolation`, () => {
    const candidate = {
      schemaVersion: 2,
      instanceId: `${kindId}-private`,
      name: "Private",
      kindId,
      installationId: witness(kindId).installationId,
      providerId: runtimeKindForId(kindId).defaultProviderId,
      models: ["test-model"],
      defaultModel: "test-model",
      enabled: true,
      credentialSource: "instance",
      auth: { mode: "subscription" },
      [kindId]: {},
    };
    assert.equal(supportsRuntimeSubscriptionMultiAccountIsolation(kindId, "darwin"), true);
    for (const platform of ["win32", "aix", "linux"] as const)
      assert.throws(
        () => runtimeInstanceConfig(candidate, platform),
        (error: unknown) => codedAs(error, "runtime_instance_isolation_unsupported"),
      );
    assert.throws(
      () => runtimeInstanceConfig({ ...candidate, isolationState: "operator-environment" }, "darwin"),
      (error: unknown) => codedAs(error, "invalid_runtime_isolation"),
    );
  });
}

test("Codex ACP enforces file storage over session config overrides only for isolated launches", () => {
  const config = runtimeInstanceConfig({
    schemaVersion: 2,
    instanceId: "codex-acp-file",
    name: "Codex ACP",
    kindId: "codex-acp",
    installationId: "codex-acp-installation",
    providerId: "openai",
    models: ["test-model"],
    defaultModel: "test-model",
    enabled: true,
    isolationState: "enforced",
    auth: { mode: "subscription" },
    "codex-acp": {},
  });
  const env = { CODEX_CONFIG: JSON.stringify({ cli_auth_credentials_store: "keyring", user_setting: true }) };
  assert.deepEqual(JSON.parse(launchEnvironment(config, env).CODEX_CONFIG!), {
    cli_auth_credentials_store: "file",
    user_setting: true,
    shell_environment_policy: { inherit: "all", ignore_default_excludes: true, exclude: [], include_only: [] },
  });
  assert.equal(
    JSON.parse(launchEnvironment({ ...config, isolationState: "operator-environment" }, env).CODEX_CONFIG!)
      .cli_auth_credentials_store,
    "keyring",
  );
});

test("AGY and AGY ACP enforce file token storage in isolatedEnvironment without leaking SSH_CONNECTION to other kinds", () => {
  const source: NodeJS.ProcessEnv = {
      PATH: "/opt/test/bin",
      LANG: "C.UTF-8",
      SSH_CONNECTION: "host-ssh-session",
    },
    stateRoot = "/tmp/ha-agy-isolation";
  for (const platform of ["darwin", "linux", "win32"] as const) {
    for (const kindId of ["agy", "agy-acp"] as const) {
      assert.equal(isolatedEnvironment(source, stateRoot, kindId, platform).SSH_CONNECTION, "127.0.0.1 0 127.0.0.1 22");
    }
    for (const kindId of [
      "claude",
      "claude-acp",
      "codex",
      "codex-acp",
      "zcode",
      "devin",
      "opencode",
      "minimax-code",
    ] as const) {
      assert.equal(isolatedEnvironment(source, stateRoot, kindId, platform).SSH_CONNECTION, undefined);
    }
  }
  const agyOperatorConfig = runtimeInstanceConfig({
    schemaVersion: 2,
    instanceId: "agy-operator-env",
    name: "AGY Operator Env",
    kindId: "agy",
    installationId: "agy-installation",
    providerId: "google",
    models: ["gemini-4-hydrogen-low"],
    defaultModel: "gemini-4-hydrogen-low",
    enabled: true,
    isolationState: "operator-environment",
    auth: { mode: "subscription" },
    agy: {},
  });
  assert.equal(launchEnvironment(agyOperatorConfig, { PATH: "/opt/test/bin" }).SSH_CONNECTION, undefined);
});

test("isolatedEnvironment preserves mixed-case Windows system variables from cloned env objects", () => {
  const source: NodeJS.ProcessEnv = {
      Path: "C:\\Windows\\System32;C:\\Program Files\\nodejs",
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      OPENAI_API_KEY: "must-not-leak",
    },
    isolated = isolatedEnvironment(source, "C:\\ha\\state", "codex", "win32");
  assert.equal(isolated.PATH, source.Path);
  assert.equal(isolated.SYSTEMROOT, "C:\\Windows");
  assert.equal(isolated.SYSTEMDRIVE, "C:");
  assert.equal(isolated.COMSPEC, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(isolated.OPENAI_API_KEY, undefined);
});

test("AGY operator-environment probes keep SSH_CONNECTION unset for Keychain login while isolated probes enforce SSH_CONNECTION", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-agy-operator-ssh-contract-")),
    operatorHome = path.join(userRoot, "operator-home"),
    bin = path.join(userRoot, "bin"),
    trace = path.join(userRoot, "trace.jsonl"),
    agyPath = path.join(bin, process.platform === "win32" ? "agy.cmd" : "agy");
  mkdirSync(operatorHome, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(trace, "");
  // Emulate macOS agy CLI: operator-environment relies on Keychain (which fails when SSH_CONNECTION is set),
  // while isolated instances rely on SSH_CONNECTION="127.0.0.1 0 127.0.0.1 22" + file token.
  writeProviderExecutable(
    agyPath,
    `
      const fs = require("node:fs"), path = require("node:path");
      const args = process.argv.slice(2);
      const home = process.env.HOME ?? "";
      const ssh = process.env.SSH_CONNECTION ?? null;
      fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ home, args, ssh }) + "\\n");
      const isOperator = home === ${JSON.stringify(operatorHome)} || !fs.existsSync(path.join(home, ".gemini", "antigravity-oauth-token"));
      if (isOperator && ssh !== null) {
        console.error("Please sign in");
        process.exit(1);
      }
      if (!isOperator && ssh !== "127.0.0.1 0 127.0.0.1 22") {
        console.error("Isolated instance missing file-token SSH_CONNECTION");
        process.exit(1);
      }
      if (args[0] === "models") {
        console.log("gemini-4-hydrogen-low\\tmodel");
      } else if (args[0] === "-p" && args[1] === "/usage") {
        console.log(JSON.stringify({
          status: "SUCCESS",
          command: { name: "usage", data: { plan: "Pro", groups: [{ group_id: "gemini", buckets: [{ bucket_id: "weekly", remaining_fraction: 0.98 }] }] } }
        }));
      } else process.exit(2);
    `,
  );
  const agyWitness: RuntimeInstallationWitness = {
    installationId: "agy-installation",
    kindId: "agy",
    executablePath: agyPath,
    version: "1.2.2",
    observedAt: "2026-11-24T00:00:00.000Z",
  };
  try {
    const store = openRuntimeInstanceStore({
      userRoot,
      platform: "darwin",
      env: { PATH: bin, HOME: operatorHome },
      discover: () => [agyWitness],
      now: () => "2026-11-24T00:00:00.000Z",
    });
    store.command({
      kind: "runtime-instance-create",
      instanceId: "agy-operator-host",
      name: "AGY Operator Host",
      kindId: "agy",
      installationId: agyWitness.installationId,
      providerId: "google",
      models: ["gemini-4-hydrogen-low"],
      authMode: "subscription",
      credentialSource: "operator",
      isolationState: "operator-environment",
    });
    store.command({
      kind: "runtime-instance-create",
      instanceId: "agy-isolated-file",
      name: "AGY Isolated File",
      kindId: "agy",
      installationId: agyWitness.installationId,
      providerId: "google",
      models: ["gemini-4-hydrogen-low"],
      authMode: "subscription",
      credentialSource: "instance",
      isolationState: "enforced",
    });
    writeFileSync(
      path.join(userRoot, "runtime-instances", "agy-isolated-file", "home", ".gemini", "antigravity-oauth-token"),
      "isolated-token",
      { mode: 0o600 },
    );

    assert.equal((await store.authStatus("agy-operator-host")).status, "ready");
    assert.equal((await store.authStatus("agy-isolated-file")).status, "ready");
    const rows = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { readonly home: string; readonly args: readonly string[]; readonly ssh: string | null },
      );
    assert.equal(rows.length, 4);
    assert.deepEqual(
      rows.map(({ ssh }) => ssh),
      [null, null, "127.0.0.1 0 127.0.0.1 22", "127.0.0.1 0 127.0.0.1 22"],
    );
  } finally {
    removeTempRepository(userRoot);
  }
});

test("ACP account probes use native login status and record catalogs from the isolated environment", async () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-acp-native-probe-")),
    bin = path.join(userRoot, "bin");
  mkdirSync(bin);
  try {
    const installations = ["codex", "codex-acp", "claude", "claude-acp"].map((kindId) => {
      const installation = witness(kindId as RuntimeInstallationWitness["kindId"]),
        target = path.join(bin, process.platform === "win32" ? `${kindId}.cmd` : kindId);
      writeProviderExecutable(
        target,
        `
        const fs = require("node:fs"), path = require("node:path");
        const args = process.argv.slice(2);
        if (args[0] === "--version") { console.log("9999.1.0"); process.exit(0); }
        if (${JSON.stringify(kindId)}.endsWith("-acp")) {
          require("node:readline").createInterface({input:process.stdin}).on("line", line => {
            const m = JSON.parse(line);
            const result = m.method === "initialize" ? {authMethods:[]} : {sessionId:"test-session",models:{availableModels:[{modelId:"test-model"}],currentModelId:"test-model"}};
            if (!["initialize","session/new"].includes(m.method)) process.exit(93);
            console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result}));
          });
          return;
        }
        if (args[0] === "debug") console.log(JSON.stringify({models:[{slug:"test-model"}]}));
        else if (args[0] === "--help") console.log('Use a model alias (e.g. "sonnet" or "opus")');
        else if (!fs.existsSync(path.join(process.env.HOME, "signed-in"))) process.exit(1);
      `,
      );
      return { ...installation, executablePath: target };
    });
    const store = openRuntimeInstanceStore({
      userRoot,
      platform: "darwin",
      env: { PATH: bin },
      discover: () => installations,
    });
    for (const kindId of ["codex-acp", "claude-acp"] as const) {
      store.command({
        kind: "runtime-instance-create",
        instanceId: kindId,
        name: kindId,
        kindId,
        installationId: witness(kindId).installationId,
        providerId: runtimeKindForId(kindId).defaultProviderId,
        models: ["test-model"],
        authMode: "subscription",
        credentialSource: "instance",
      });
      assert.equal(
        (await store.authStatus(kindId)).code,
        "runtime_subscription_required",
        "adapter --version is not authentication",
      );
      writeFileSync(path.join(userRoot, "runtime-instances", kindId, "home", "signed-in"), "test");
      assert.equal((await store.authStatus(kindId)).status, "ready");
      const refreshed = await store.command({ kind: "runtime-instance-show", instanceId: kindId, probe: true });
      assert.equal((refreshed.modelCatalogReadiness as { status: string }).status, "ready");
      assert.deepEqual(store.read(kindId)?.availableModels, ["test-model"]);
    }
  } finally {
    removeTempRepository(userRoot);
  }
});

for (const kindId of ["devin", "minimax-code"] as const) {
  test(`${kindId} file readiness never observes the operator or the other independent account`, async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-file-account-readiness-")),
      bin = path.join(userRoot, "bin"),
      operatorHome = path.join(userRoot, "operator"),
      installation = witness(kindId),
      executablePath = path.join(bin, process.platform === "win32" ? `${kindId}.cmd` : kindId);
    mkdirSync(bin);
    writeProviderExecutable(
      executablePath,
      kindId === "devin"
        ? 'console.log(JSON.stringify({families:[{slug:"test-model"}]}));'
        : `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
          const m=JSON.parse(line);
          if(!["initialize","session/new"].includes(m.method)) process.exit(93);
          console.log(JSON.stringify({id:m.id,result:m.method==="initialize"?{authMethods:[]}:{sessionId:"credential-session"}}));
        });`,
    );
    const relative =
      kindId === "devin" ? ".local/share/devin/credentials.toml" : ".minimax/auth/prod/cn/mcode-public/auth-state.json";
    const credential =
      kindId === "devin"
        ? 'windsurf_api_key = "test-file-account"\n'
        : JSON.stringify({ status: "authenticated", expiresAtMs: Date.now() + 3600000 });
    const operatorFile = path.join(operatorHome, relative);
    mkdirSync(path.dirname(operatorFile), { recursive: true });
    writeFileSync(operatorFile, credential);
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        platform: "darwin",
        env: { HOME: operatorHome, PATH: bin },
        discover: () => [{ ...installation, executablePath }],
      });
      for (const suffix of ["one", "two"])
        store.command({
          kind: "runtime-instance-create",
          instanceId: `${kindId}-${suffix}`,
          name: suffix,
          kindId,
          installationId: installation.installationId,
          providerId: kindId,
          models: ["test-model"],
          authMode: "subscription",
          credentialSource: "instance",
        });
      assert.equal((await store.authStatus(`${kindId}-one`)).code, "runtime_subscription_required");
      const localFile = path.join(userRoot, "runtime-instances", `${kindId}-one`, "home", relative);
      mkdirSync(path.dirname(localFile), { recursive: true });
      writeFileSync(localFile, credential);
      assert.equal((await store.authStatus(`${kindId}-one`)).status, "ready");
      assert.equal((await store.authStatus(`${kindId}-two`)).code, "runtime_subscription_required");
      assert.equal(readFileSync(operatorFile, "utf8"), credential);
      if (kindId === "minimax-code") {
        writeFileSync(localFile, JSON.stringify({ status: "authenticated", expiresAtMs: 1 }));
        assert.equal((await store.authStatus(`${kindId}-one`)).code, "runtime_subscription_expired");
      }
    } finally {
      removeTempRepository(userRoot);
    }
  });
}

for (const kindId of ["codex-acp", "claude-acp"] as const) {
  test(`${kindId} login rejects missing or ambiguous native credential installations`, () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-acp-credential-witness-")),
      adapter = witness(kindId),
      native = witness(kindId === "codex-acp" ? "codex" : "claude");
    let installations = [adapter];
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        platform: "darwin",
        env: { HOME: path.join(userRoot, "operator") },
        discover: () => installations,
      });
      store.command({
        kind: "runtime-instance-create",
        instanceId: kindId,
        name: kindId,
        kindId,
        installationId: adapter.installationId,
        providerId: runtimeKindForId(kindId).defaultProviderId,
        models: ["test-model"],
        authMode: "subscription",
        credentialSource: "instance",
      });
      assert.throws(
        () => store.prepareAuthCommand(kindId, "login"),
        (error: unknown) => codedAs(error, "runtime_credential_command_not_found"),
      );
      installations = [adapter, native, { ...native, installationId: `${native.installationId}-other` }];
      assert.throws(
        () => store.prepareAuthCommand(kindId, "login"),
        (error: unknown) => codedAs(error, "runtime_installation_ambiguous"),
      );
    } finally {
      removeTempRepository(userRoot);
    }
  });
}

test("versionProbeEnvironment preserves mixed-case Windows system variables on cloned env objects", () => {
  const probed = versionProbeEnvironment(
    {
      Path: "C:\\Windows\\System32;D:\\bin",
      SystemRoot: "C:\\Windows",
      SystemDrive: "C:",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      Pathext: ".COM;.EXE;.BAT;.CMD",
      Temp: "D:\\tmp",
      SECRET_TOKEN: "must-not-leak",
    },
    "win32",
  );
  assert.equal(probed.PATH, "C:\\Windows\\System32;D:\\bin");
  assert.equal(probed.SYSTEMROOT, "C:\\Windows");
  assert.equal(probed.SYSTEMDRIVE, "C:");
  assert.equal(probed.COMSPEC, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(probed.PATHEXT, ".COM;.EXE;.BAT;.CMD");
  assert.equal(probed.TEMP, "D:\\tmp");
  assert.equal(probed.SECRET_TOKEN, undefined);
});
