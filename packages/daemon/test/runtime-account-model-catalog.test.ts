// harness-test-tier: contract
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createRuntimeInstanceAccountProbe } from "../src/daemon-host/runtime-instance-account-probe.ts";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instance-store.ts";
import { runtimeKindForId } from "../src/runtime-engine/runtime-inventory.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const providers = ["claude", "codex", "claude-acp", "codex-acp", "devin", "opencode", "minimax-code"] as const;
// Help/bundled catalogs are deliberately identical. Only each isolated account's
// authenticated session can report these distinct models. No prompt may be sent.
const provider = `
  const fs = require("node:fs"), path = require("node:path"), readline = require("node:readline");
  const home = process.env.HOME, models = JSON.parse(fs.readFileSync(path.join(home, "catalog.json"))), args = process.argv.slice(2);
  if (args[0] === "--help") { console.log('Use a model alias (e.g. "sonnet" or "opus")'); process.exit(0); }
  if (args[0] === "debug") { console.log(JSON.stringify({models:[{slug:"bundled-only"}]})); process.exit(0); }
  if (args[0] === "models") { console.log(JSON.stringify({families:models.map(slug=>({slug}))})); process.exit(0); }
  if (args[0] === "auth" || args[0] === "login" || args[0] === "--version") process.exit(0);
  readline.createInterface({input:process.stdin}).on("line", line => {
    const m = JSON.parse(line), reply = result => console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result}));
    fs.appendFileSync(path.join(home,"requests.jsonl"),JSON.stringify(m)+"\\n");
    if (m.type === "control_request") return console.log(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:m.request_id,response:{models:models.map(value=>({value}))}}}));
    if (m.method === "initialized") return;
    if (m.method === "initialize") return reply({authMethods:[]});
    if (m.method === "model/list") {
      if (m.params.includeHidden !== false) process.exit(91);
      if (m.params.cursor === null) return reply({data:[{model:models[0]}, {model:"hidden-only", hidden:true}],nextCursor:"last"});
      if (m.params.cursor === "last") return reply({data:[{model:models[1],isDefault:true}],nextCursor:null});
      process.exit(92);
    }
    if (m.method === "session/new") return reply({sessionId:"account-session",configOptions:[{id:"model",category:"model",currentValue:models[1],options:[{group:"account",options:models.map(value=>({value,name:value}))}]}]});
    process.exit(93);
  });
`;

for (const kindId of providers)
  test(`${kindId} account catalog follows two isolated homes rather than installation metadata`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-account-catalog-"));
    try {
      const executablePath = writeProviderExecutable(path.join(root, "provider"), provider),
        probe = createRuntimeInstanceAccountProbe(process.platform);
      for (const name of ["pro", "ultra"]) {
        const home = path.join(root, name),
          models = [`${name}-one`, `${name}-two`];
        mkdirSync(home);
        writeFileSync(path.join(home, "catalog.json"), JSON.stringify(models));
        const result = await probe.probeModels({ kindId, executablePath, env: { HOME: home, USERPROFILE: home } });
        assert.deepEqual(result?.models, models);
        if (kindId === "codex") {
          assert.equal(result?.defaultModel, models[1]);
          const requests = readFileSync(path.join(home, "requests.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          assert.deepEqual(
            requests.filter((m) => m.method === "model/list").map((m) => m.params.cursor),
            [null, "last"],
          );
        }
      }
    } finally {
      removeTempRepository(root);
    }
  });

for (const failure of ["nonzero", "timeout"] as const)
  test(`successful Claude authentication survives a ${failure} account model refresh`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-model-auth-separation-"));
    try {
      const executablePath = writeProviderExecutable(
          path.join(root, "claude"),
          `
        const args=process.argv.slice(2);
        if (args[0] === "auth") process.exit(0);
        if (${JSON.stringify(failure)} === "nonzero") process.exit(29);
        setInterval(()=>{},1000);
      `,
        ),
        installation: RuntimeInstallationWitness = {
          kindId: "claude",
          installationId: "claude",
          executablePath,
          version: "9999.1.0",
          observedAt: "2026-11-14T00:00:00Z",
        },
        store = openRuntimeInstanceStore({
          userRoot: root,
          platform: "darwin",
          env: {},
          discover: () => [installation],
        });
      store.command({
        kind: "runtime-instance-create",
        instanceId: "account",
        name: "Account",
        kindId: "claude",
        installationId: "claude",
        providerId: "anthropic",
        models: ["configured-model"],
        authMode: "subscription",
        credentialSource: "instance",
      });
      const result =
        failure === "nonzero"
          ? await store.command({ kind: "runtime-instance-show", instanceId: "account", probe: true })
          : await store.refreshAccount("account", undefined, AbortSignal.timeout(100));
      assert.equal(store.listPublic()[0]?.authReadiness.status, "ready");
      assert.equal((result.modelCatalogReadiness as { code: string }).code, "runtime_model_catalog_probe_failed");
      assert.equal(store.read("account")?.availableModels, undefined);
      assert.deepEqual(store.read("account")?.models, ["configured-model"]);
    } finally {
      removeTempRepository(root);
    }
  });

test("list --probe persists each provider account catalog independently of its configured models", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-catalog-persistence-"));
  try {
    const executablePath = writeProviderExecutable(path.join(root, "provider"), provider),
      installations: RuntimeInstallationWitness[] = providers.map((kindId) => ({
        kindId,
        installationId: kindId,
        executablePath,
        version: "9999.1.0",
        observedAt: "2026-11-14T00:00:00Z",
      })),
      store = openRuntimeInstanceStore({
        userRoot: root,
        platform: "darwin",
        env: {},
        discover: () => installations,
        subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
      });
    for (const kindId of providers)
      for (const name of ["pro", "ultra"]) {
        const instanceId = `${kindId}-${name}`;
        store.command({
          kind: "runtime-instance-create",
          instanceId,
          name: instanceId,
          kindId,
          installationId: kindId,
          providerId: runtimeKindForId(kindId).defaultProviderId,
          models: ["configured-model"],
          authMode: "subscription",
          credentialSource: "instance",
        });
        writeFileSync(
          path.join(root, "runtime-instances", instanceId, "home", "catalog.json"),
          JSON.stringify([`${name}-one`, `${name}-two`]),
        );
      }
    const result = await store.command({ kind: "runtime-instance-list", all: true, probe: true });
    for (const kindId of providers)
      for (const name of ["pro", "ultra"]) {
        const instanceId = `${kindId}-${name}`;
        assert.deepEqual(store.read(instanceId)?.availableModels, [`${name}-one`, `${name}-two`]);
        assert.deepEqual(store.read(instanceId)?.models, ["configured-model"]);
        assert.equal((result.modelCatalogReadiness as Record<string, { status: string }>)[instanceId]?.status, "ready");
      }
  } finally {
    removeTempRepository(root);
  }
});

test("Codex catalog rejects a repeated continuation cursor rather than looping", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-catalog-cursor-"));
  try {
    const executablePath = writeProviderExecutable(
      path.join(root, "codex"),
      `
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const m=JSON.parse(line);
        if(m.method==="initialized") return;
        const result=m.method==="initialize"?{}:{data:[{model:"account-model"}],nextCursor:"repeated"};
        console.log(JSON.stringify({id:m.id,result}));
      });
    `,
    );
    await assert.rejects(
      createRuntimeInstanceAccountProbe(process.platform).probeModels({
        kindId: "codex",
        executablePath,
        env: { HOME: root },
        signal: AbortSignal.timeout(2000),
      }),
      (error) => error instanceof Error && "code" in error && error.code === "runtime_model_catalog_invalid",
    );
  } finally {
    removeTempRepository(root);
  }
});

test("an undeclared account catalog is explicitly unsupported after successful authentication", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-unsupported-catalog-"));
  try {
    assert.equal(runtimeKindForId("cursor").auth.accountModelProbe, undefined);
    const installation: RuntimeInstallationWitness = {
        kindId: "cursor",
        installationId: "cursor",
        executablePath: "/test/cursor",
        version: "9999.1.0",
        observedAt: "2026-11-14T00:00:00Z",
      },
      store = openRuntimeInstanceStore({
        userRoot: root,
        platform: "darwin",
        discover: () => [installation],
        subscriptionReady: () => ({ status: "ready", code: null, hint: null }),
      });
    store.command({
      kind: "runtime-instance-create",
      instanceId: "account",
      name: "Account",
      kindId: "cursor",
      installationId: "cursor",
      providerId: "cursor",
      models: ["configured-model"],
      authMode: "subscription",
    });
    const result = await store.command({ kind: "runtime-instance-show", instanceId: "account", probe: true });
    assert.equal(store.listPublic()[0]?.authReadiness.status, "ready");
    assert.equal((result.modelCatalogReadiness as { code: string }).code, "runtime_model_catalog_unsupported");
    assert.equal(store.read("account")?.availableModels, undefined);
  } finally {
    removeTempRepository(root);
  }
});

// OpenCode v2 CLI metadata reports subscription state; ACP authentication refusals outrank it.
for (const scenario of [
  { name: "no authenticated integrations", authCode: "runtime_subscription_required" },
  { name: "stored integration metadata", authCode: null },
  {
    name: "authenticate refuses login",
    method: "authenticate",
    code: -32000,
    authCode: "runtime_subscription_required",
  },
  { name: "session refuses login", method: "session/new", code: -32000, authCode: "runtime_subscription_required" },
  { name: "initialization unavailable", method: "initialize", code: -32603, authCode: "runtime_subscription_required" },
  {
    name: "authentication unavailable",
    method: "authenticate",
    code: -32603,
    authCode: "runtime_subscription_required",
  },
  {
    name: "authentication times out",
    method: "authenticate",
    timeout: true,
    authCode: "runtime_subscription_required",
  },
  { name: "model catalog fails after authentication", method: "session/new", code: -32603, authCode: null },
  { name: "authenticated account catalog", authCode: null },
] as const)
  test(`OpenCode ${scenario.name} is reported independently of executable availability`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-opencode-auth-evidence-"));
    try {
      const executablePath = writeProviderExecutable(
          path.join(root, "opencode"),
          `
        const fs=require("node:fs"), path=require("node:path");
        const scenario=${JSON.stringify(scenario)};
        if (process.argv[2] === "--version") {console.log("v2.5.1"); process.exit(0);}
        if (process.argv.slice(2).join(" ") === "--standalone auth list") {console.log(scenario.authCode === null ? "OpenRouter API key stored" : "No authenticated integrations"); process.exit(0);}
        require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
          const m=JSON.parse(line);
          if(m.method===scenario.method) {
            if(scenario.timeout) return;
            console.log(JSON.stringify({id:m.id,error:{code:scenario.code,message:scenario.code===-32000?"Authentication required":"temporary service failure"}}));
            return;
          }
          const result=m.method==="initialize"?{authMethods:[{id:"opencode-login"}]}:m.method==="authenticate"?{}:{sessionId:"signed-in",models:{availableModels:[{modelId:"openai/account-model"}]}};
          console.log(JSON.stringify({id:m.id,result}));
        });
      `,
        ),
        installation: RuntimeInstallationWitness = {
          kindId: "opencode",
          installationId: "opencode",
          executablePath,
          version: "v2.5.1",
          observedAt: "2026-11-14T00:00:00Z",
        },
        store = openRuntimeInstanceStore({
          userRoot: root,
          platform: "darwin",
          env: {},
          discover: () => [installation],
        });
      store.command({
        kind: "runtime-instance-create",
        instanceId: "account",
        name: "Account",
        kindId: "opencode",
        installationId: "opencode",
        providerId: "opencode",
        models: ["openai/account-model"],
        authMode: "subscription",
        credentialSource: "instance",
      });
      const result =
        "timeout" in scenario
          ? await store.refreshAccount("account", undefined, AbortSignal.timeout(150))
          : await store.command({ kind: "runtime-instance-show", instanceId: "account", probe: true });
      const readiness = store.listPublic()[0]!.authReadiness;
      const expectedAuthCode = scenario.authCode;
      assert.equal(readiness.code, expectedAuthCode);
      assert.equal(readiness.status, expectedAuthCode === null ? "ready" : "not-ready");
      const models = result.modelCatalogReadiness as { code: string | null };
      if (expectedAuthCode !== null) {
        assert.equal(models.code, "runtime_model_catalog_not_probed");
        assert.equal(store.read("account")?.availableModels, undefined);
      } else if ("code" in scenario) {
        assert.equal(models.code, "runtime_model_catalog_probe_failed");
        assert.equal(readiness.basis, "metadata");
      } else {
        assert.equal(models.code, null);
        assert.deepEqual(store.read("account")?.availableModels, ["openai/account-model"]);
      }
      assert.deepEqual(store.read("account")?.models, ["openai/account-model"]);
      if (!("timeout" in scenario)) {
        assert.equal(
          (await store.authStatus("account")).code,
          expectedAuthCode,
          "plain auth status uses the same authority",
        );
        if (expectedAuthCode !== null)
          await assert.rejects(
            store.prepareLaunch("account", { cwd: root, prompt: "must not launch" }),
            (error) => error instanceof Error && "code" in error && error.code === expectedAuthCode,
          );
      }
    } finally {
      removeTempRepository(root);
    }
  });

for (const kindId of ["claude-acp", "codex-acp"] as const)
  test(`${kindId} ACP auth_required overrides successful native login metadata`, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-acp-auth-authority-"));
    try {
      const executablePath = writeProviderExecutable(
          path.join(root, "provider"),
          `
        if(["auth","login"].includes(process.argv[2])) process.exit(0);
        require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
          const m=JSON.parse(line);
          console.log(JSON.stringify(m.method==="initialize"?{id:m.id,result:{authMethods:[{id:${JSON.stringify(kindId === "codex-acp" ? "chat-gpt" : "native")}}]}}:{id:m.id,error:{code:-32000,message:"Authentication required"}}));
        });
      `,
        ),
        nativeKind = kindId === "codex-acp" ? "codex" : "claude",
        installations: RuntimeInstallationWitness[] = [kindId, nativeKind].map((kind) => ({
          kindId: kind as RuntimeInstallationWitness["kindId"],
          installationId: kind,
          executablePath,
          version: "9999.1.0",
          observedAt: "2026-11-14T00:00:00Z",
        })),
        store = openRuntimeInstanceStore({
          userRoot: root,
          platform: "darwin",
          env: {},
          discover: () => installations,
        });
      store.command({
        kind: "runtime-instance-create",
        instanceId: "account",
        name: "Account",
        kindId,
        installationId: kindId,
        providerId: runtimeKindForId(kindId).defaultProviderId,
        models: ["configured-model"],
        authMode: "subscription",
        credentialSource: "instance",
      });
      assert.equal((await store.authStatus("account")).code, "runtime_subscription_required");
      await assert.rejects(
        store.prepareLaunch("account", { cwd: root, prompt: "must not launch" }),
        (error) => error instanceof Error && "code" in error && error.code === "runtime_subscription_required",
      );
    } finally {
      removeTempRepository(root);
    }
  });

for (const credentialEnvironment of ["XDG_DATA_HOME"] as const)
  for (const credentialSource of ["operator", "instance"] as const)
    test(`OpenCode ${credentialSource} credentials respect ${credentialEnvironment}`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-opencode-auth-env-"));
      try {
        const operatorHome = path.join(root, "operator");
        mkdirSync(operatorHome);
        const dataHome = path.join(root, "data");
        mkdirSync(path.join(dataHome, "opencode"), { recursive: true });
        writeFileSync(
          path.join(dataHome, "opencode", "opencode.db"),
          JSON.stringify({ openai: { type: "api", key: "test-operator-key" } }),
        );
        const executablePath = writeProviderExecutable(
            path.join(root, "opencode"),
            `
        const fs=require("node:fs"), path=require("node:path");
        if (process.argv.slice(2).join(" ") === "--standalone auth list") {
          const dataHome=process.env.XDG_DATA_HOME || path.join(process.env.HOME, ".local/share");
          console.log(fs.existsSync(path.join(dataHome, "opencode", "opencode.db")) ? "OpenRouter API key stored" : "No authenticated integrations");
          process.exit(0);
        }
        require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
          const m=JSON.parse(line);
          console.log(JSON.stringify({id:m.id,result:m.method==="initialize"?{authMethods:[{id:"opencode-login"}]}:m.method==="authenticate"?{}:{sessionId:"operator",models:{availableModels:[{modelId:"account-model"}]}}}));
        });
      `,
          ),
          installation: RuntimeInstallationWitness = {
            kindId: "opencode",
            installationId: "opencode",
            executablePath,
            version: "v2.5.1",
            observedAt: "2026-11-14T00:00:00Z",
          },
          store = openRuntimeInstanceStore({
            userRoot: root,
            platform: "darwin",
            env: {
              HOME: operatorHome,
              [credentialEnvironment]: dataHome,
            },
            discover: () => [installation],
          });
        store.command({
          kind: "runtime-instance-create",
          instanceId: "account",
          name: "Account",
          kindId: "opencode",
          installationId: "opencode",
          providerId: "opencode",
          models: ["account-model"],
          authMode: "subscription",
          credentialSource,
        });
        assert.equal(
          (await store.authStatus("account")).status,
          credentialSource === "operator" ? "ready" : "not-ready",
        );
        assert.deepEqual(
          store.read("account")?.availableModels,
          credentialSource === "operator" ? ["account-model"] : undefined,
        );
      } finally {
        removeTempRepository(root);
      }
    });

test("OpenCode probe succeeds when standalone auth list creates or mutates SQLite opencode.db during probing", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-opencode-sqlite-probe-"));
  try {
    const executablePath = writeProviderExecutable(
        path.join(root, "opencode"),
        `
        const fs=require("node:fs"), path=require("node:path");
        if (process.argv.slice(2).join(" ") === "--standalone auth list") {
          const dir = path.join(process.env.HOME, ".local", "share", "opencode");
          const db = path.join(dir, "opencode.db");
          fs.mkdirSync(dir, { recursive: true });
          const loggedIn = fs.existsSync(path.join(dir, ".fixture-logged-in"));
          fs.writeFileSync(db, "sqlite-header-" + Date.now() + "-" + Math.random());
          console.log(loggedIn ? "Google AI Plan  OAuth  stored" : "No authenticated integrations");
          process.exit(0);
        }
        require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
          const m=JSON.parse(line);
          const result=m.method==="initialize"?{authMethods:[{id:"opencode-login"}]}:m.method==="authenticate"?{}:{sessionId:"signed-in",configOptions:[{id:"model",category:"model",currentValue:"google-ai-plan/gemini-4-neon",options:[{value:"google-ai-plan/gemini-4-neon",name:"Gemini 4 Neon"}]}]};
          console.log(JSON.stringify({id:m.id,result}));
        });
      `,
      ),
      installation: RuntimeInstallationWitness = {
        kindId: "opencode",
        installationId: "opencode",
        executablePath,
        version: "opencode v2.5.1",
        observedAt: "2026-12-10T00:00:00Z",
      },
      store = openRuntimeInstanceStore({
        userRoot: root,
        platform: "darwin",
        env: { HOME: path.join(root, "operator") },
        discover: () => [installation],
      });
    store.command({
      kind: "runtime-instance-create",
      instanceId: "opencode-iso",
      name: "OpenCode Isolated",
      kindId: "opencode",
      installationId: "opencode",
      providerId: "opencode",
      models: ["google-ai-plan/gemini-4-neon"],
      authMode: "subscription",
      credentialSource: "instance",
    });

    // Unauthenticated probe: opencode --standalone auth list initializes opencode.db on disk
    // without failing with runtime_instance_probe_stale.
    const unauth = await store.command({ kind: "runtime-instance-show", instanceId: "opencode-iso", probe: true });
    assert.equal(
      (unauth.instance as { authReadiness: { status: string; code: string } }).authReadiness.status,
      "not-ready",
    );
    assert.equal(
      (unauth.instance as { authReadiness: { status: string; code: string } }).authReadiness.code,
      "runtime_subscription_required",
    );

    // Authenticated probe: opencode.db mutates again (WAL/checkpoint) while probing, still commits ready + catalog.
    const dir = path.join(root, "runtime-instances", "opencode-iso", "home", ".local", "share", "opencode");
    writeFileSync(path.join(dir, ".fixture-logged-in"), "1");
    const authed = await store.command({ kind: "runtime-instance-show", instanceId: "opencode-iso", probe: true });
    assert.equal((authed.instance as { authReadiness: { status: string } }).authReadiness.status, "ready");
    assert.deepEqual(store.read("opencode-iso")?.availableModels, ["google-ai-plan/gemini-4-neon"]);
  } finally {
    removeTempRepository(root);
  }
});

test("Codex model/list keeps the selected login but cannot load its model_catalog_json", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-codex-config-"));
  try {
    const executablePath = writeProviderExecutable(
      path.join(root, "codex"),
      `
      const fs = require("node:fs"), path = require("node:path");
      const home = process.env.CODEX_HOME || path.join(process.env.HOME, ".codex");
      if (process.argv[2] !== "app-server") process.exit(94);
      const account = fs.readFileSync(path.join(home, "auth.json"), "utf8");
      const config = path.join(home, "config.toml");
      const poisoned = fs.existsSync(config) && fs.readFileSync(config, "utf8").includes("model_catalog_json");
      fs.writeFileSync(path.join(process.env.HOME,"probe-path"),home);
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const m=JSON.parse(line); if(m.method==="initialized") return;
        const result=m.method==="initialize"?{}:{data:[{model:poisoned?"stale":account}],nextCursor:null};
        console.log(JSON.stringify({id:m.id,result}));
      });
    `,
    );
    for (const name of [".codex", "independent"]) {
      const home = path.join(root, name),
        config = path.join(home, "config.toml");
      mkdirSync(home);
      writeFileSync(config, 'model_catalog_json = "cockpit-model-catalog.json"');
      writeFileSync(path.join(home, "auth.json"), name);
      const env = { HOME: root, USERPROFILE: root, ...(name === ".codex" ? {} : { CODEX_HOME: home }) };
      const result = await createRuntimeInstanceAccountProbe(process.platform).probeModels({
        kindId: "codex",
        executablePath,
        env,
      });
      assert.deepEqual(result?.models, [name]);
      assert.equal(readFileSync(config, "utf8"), 'model_catalog_json = "cockpit-model-catalog.json"');
      assert.equal(existsSync(readFileSync(path.join(root, "probe-path"), "utf8")), false);
    }
  } finally {
    removeTempRepository(root);
  }
});
