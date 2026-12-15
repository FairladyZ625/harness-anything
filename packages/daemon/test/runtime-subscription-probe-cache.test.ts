// harness-test-tier: fast
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instance-store.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function codedAs(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as { readonly code?: unknown }).code === code;
}

function readTrace(tracePath: string): Array<{ readonly kind: string; readonly args: readonly string[] }> {
  if (!existsSync(tracePath)) return [];
  const text = readFileSync(tracePath, "utf8").trim();
  if (!text) return [];
  return text
    .split("\n")
    .map((line) => JSON.parse(line) as { readonly kind: string; readonly args: readonly string[] });
}

function makeAgyFixture(root: string) {
  const bin = path.join(root, "bin"),
    trace = path.join(root, "agy-trace.jsonl"),
    catalogFile = path.join(root, "agy-catalog.json"),
    userRoot = path.join(root, "user");
  mkdirSync(bin, { recursive: true });
  writeFileSync(catalogFile, JSON.stringify(["gemini-4-neon", "gemini-4-flash"]));
  const executablePath = writeProviderExecutable(
    path.join(bin, "agy"),
    `
      const fs = require("node:fs");
      const path = require("node:path");
      const args = process.argv.slice(2);
      const tracePath = ${JSON.stringify(trace)};
      const catalogPath = ${JSON.stringify(catalogFile)};
      if (args[0] === "models") {
        fs.appendFileSync(tracePath, JSON.stringify({ kind: "models", args }) + "\\n");
        const home = process.env.HOME || process.env.USERPROFILE || "";
        const tokenPath = path.join(home, ".gemini", "antigravity-oauth-token");
        if (!fs.existsSync(tokenPath)) process.exit(1);
        const token = fs.readFileSync(tokenPath, "utf8").trim();
        if (!token || token === "revoked") process.exit(1);
        const models = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
        for (const model of models) console.log(model + "\\tmodel");
        process.exit(0);
      }
      fs.appendFileSync(tracePath, JSON.stringify({ kind: "other", args }) + "\\n");
      process.exit(1);
    `,
  );
  const witness: RuntimeInstallationWitness = {
    installationId: "agy-cache-test",
    kindId: "agy",
    executablePath,
    version: "1.3.0",
    observedAt: "2026-12-15T10:00:00.000Z",
  };
  const writeInstanceToken = (instanceId: string, token: string): string => {
    const geminiDir = path.join(userRoot, "runtime-instances", instanceId, "home", ".gemini");
    mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(geminiDir, "antigravity-oauth-token");
    writeFileSync(tokenPath, token, { mode: 0o600 });
    return tokenPath;
  };
  const modelsProbeCount = (): number => readTrace(trace).filter((entry) => entry.kind === "models").length;
  return { bin, trace, catalogFile, userRoot, witness, writeInstanceToken, modelsProbeCount };
}

function createAgyInstance(
  store: ReturnType<typeof openRuntimeInstanceStore>,
  witness: RuntimeInstallationWitness,
  instanceId = "agy-fast",
) {
  return store.create({
    schemaVersion: 2,
    instanceId,
    name: "AGY Fast",
    kindId: "agy",
    installationId: witness.installationId,
    providerId: "google",
    models: ["gemini-4-neon", "gemini-4-flash"],
    defaultModel: "gemini-4-neon",
    enabled: true,
    isolationState: "enforced",
    credentialSource: "operator",
    agy: {},
    auth: { mode: "subscription" },
  });
}

test("prepareLaunch reuses cached ready subscription probe within TTL and still enforces selectLaunchModel", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-sub-probe-cache-hit-"));
  try {
    const fixture = makeAgyFixture(root);
    let currentTimeMs = Date.parse("2026-12-15T10:00:00.000Z");
    const store = openRuntimeInstanceStore({
      userRoot: fixture.userRoot,
      discover: () => [fixture.witness],
      env: { PATH: process.env.PATH ?? "", HOME: path.join(root, "operator-home") },
      now: () => new Date(currentTimeMs).toISOString(),
    });
    createAgyInstance(store, fixture.witness);
    fixture.writeInstanceToken("agy-fast", "valid-token-1");

    const first = await store.prepareLaunch("agy-fast", {
      cwd: root,
      prompt: "first launch",
      model: "gemini-4-neon",
      runtimeSessionId: "runtime_000000000000000000000001",
    });
    assert.equal(first.definition.model, "gemini-4-neon");
    assert.equal(fixture.modelsProbeCount(), 1);

    // Within 60s TTL and different per-run runtimeSessionId (TMPDIR): must hit cache.
    currentTimeMs += 30_000;
    const second = await store.prepareLaunch("agy-fast", {
      cwd: root,
      prompt: "second launch",
      model: "gemini-4-flash",
      runtimeSessionId: "runtime_000000000000000000000002",
    });
    assert.equal(second.definition.model, "gemini-4-flash");
    assert.equal(fixture.modelsProbeCount(), 1, "second prepareLaunch within TTL must reuse cached probe");

    // selectLaunchModel must still reject models absent from cached availableModels or configured models.
    await assert.rejects(
      store.prepareLaunch("agy-fast", {
        cwd: root,
        prompt: "invalid model",
        model: "gemini-nonexistent",
        runtimeSessionId: "runtime_000000000000000000000003",
      }),
      (error: unknown) => codedAs(error, "invalid_runtime_model"),
    );
    assert.equal(fixture.modelsProbeCount(), 1);

    // Advance injected clock past 60s TTL: must miss and re-probe.
    currentTimeMs += 30_001;
    const third = await store.prepareLaunch("agy-fast", {
      cwd: root,
      prompt: "after ttl",
      model: "gemini-4-neon",
      runtimeSessionId: "runtime_000000000000000000000004",
    });
    assert.equal(third.definition.model, "gemini-4-neon");
    assert.equal(fixture.modelsProbeCount(), 2, "prepareLaunch after TTL expiry must re-probe");

    // Backwards clock jump must fail closed (miss and re-probe).
    currentTimeMs -= 5_000;
    await store.prepareLaunch("agy-fast", {
      cwd: root,
      prompt: "clock skew",
      model: "gemini-4-neon",
      runtimeSessionId: "runtime_000000000000000000000005",
    });
    assert.equal(fixture.modelsProbeCount(), 3, "clock skew backwards must fail closed and re-probe");
  } finally {
    removeTempRepository(root);
  }
});

test("warmAuthReadiness and show --probe populate and refresh the prepareLaunch subscription probe cache", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-sub-probe-cache-warm-"));
  try {
    const fixture = makeAgyFixture(root);
    let currentTimeMs = Date.parse("2026-12-15T10:10:00.000Z");
    const store = openRuntimeInstanceStore({
      userRoot: fixture.userRoot,
      discover: () => [fixture.witness],
      env: { PATH: process.env.PATH ?? "", HOME: path.join(root, "operator-home") },
      now: () => new Date(currentTimeMs).toISOString(),
    });
    createAgyInstance(store, fixture.witness);
    fixture.writeInstanceToken("agy-fast", "valid-token-warm");

    await store.warmAuthReadiness();
    assert.equal(fixture.modelsProbeCount(), 1);

    // First prepareLaunch immediately after warmup must hit the warmed cache with zero extra probes.
    currentTimeMs += 1_000;
    const launchAfterWarm = await store.prepareLaunch("agy-fast", {
      cwd: root,
      prompt: "post-warmup launch",
      model: "gemini-4-neon",
      runtimeSessionId: "runtime_000000000000000000000010",
    });
    assert.equal(launchAfterWarm.definition.model, "gemini-4-neon");
    assert.equal(fixture.modelsProbeCount(), 1, "first prepareLaunch after warmAuthReadiness must hit cache");

    // Explicit show --probe bypasses cache, refreshes availableModels, and populates cache for the next launch.
    writeFileSync(fixture.catalogFile, JSON.stringify(["gemini-4-neon"]));
    currentTimeMs += 1_000;
    await store.command({ kind: "runtime-instance-show", instanceId: "agy-fast", probe: true });
    assert.equal(fixture.modelsProbeCount(), 2, "show --probe must always run a fresh probe");

    // gemini-4-flash was removed from the refreshed account catalog, so selectLaunchModel must reject it using the cached fresh catalog.
    await assert.rejects(
      store.prepareLaunch("agy-fast", {
        cwd: root,
        prompt: "removed model",
        model: "gemini-4-flash",
        runtimeSessionId: "runtime_000000000000000000000011",
      }),
      (error: unknown) => codedAs(error, "invalid_runtime_model"),
    );
    assert.equal(fixture.modelsProbeCount(), 2, "prepareLaunch after show --probe must reuse refreshed cache");

    const admitted = await store.prepareLaunch("agy-fast", {
      cwd: root,
      prompt: "still available model",
      model: "gemini-4-neon",
      runtimeSessionId: "runtime_000000000000000000000012",
    });
    assert.equal(admitted.definition.model, "gemini-4-neon");
    assert.equal(fixture.modelsProbeCount(), 2);
  } finally {
    removeTempRepository(root);
  }
});

test("external credential file mutation or deletion invalidates cache immediately within TTL", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-sub-probe-cache-stat-"));
  try {
    const fixture = makeAgyFixture(root);
    let currentTimeMs = Date.parse("2026-12-15T10:20:00.000Z");
    const store = openRuntimeInstanceStore({
      userRoot: fixture.userRoot,
      discover: () => [fixture.witness],
      env: { PATH: process.env.PATH ?? "", HOME: path.join(root, "operator-home") },
      now: () => new Date(currentTimeMs).toISOString(),
    });
    createAgyInstance(store, fixture.witness);
    const tokenPath = fixture.writeInstanceToken("agy-fast", "valid-token-a");

    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "warm cache" });
    assert.equal(fixture.modelsProbeCount(), 1);

    // Mutate token file externally to a revoked value within TTL: must immediately miss and reject.
    writeFileSync(tokenPath, "revoked", { mode: 0o600 });
    await assert.rejects(
      store.prepareLaunch("agy-fast", { cwd: root, prompt: "after external revoke" }),
      (error: unknown) => codedAs(error, "runtime_subscription_required"),
    );
    assert.equal(fixture.modelsProbeCount(), 2, "external token mutation must invalidate cache immediately");

    // Re-login externally: since failure was never cached, next prepareLaunch immediately succeeds.
    writeFileSync(tokenPath, "valid-token-b", { mode: 0o600 });
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "after external relogin" });
    assert.equal(fixture.modelsProbeCount(), 3);

    // Delete token file externally within TTL: must immediately miss and reject.
    unlinkSync(tokenPath);
    await assert.rejects(
      store.prepareLaunch("agy-fast", { cwd: root, prompt: "after external delete" }),
      (error: unknown) => codedAs(error, "runtime_subscription_required"),
    );
    assert.equal(fixture.modelsProbeCount(), 4, "external token deletion must invalidate cache immediately");
  } finally {
    removeTempRepository(root);
  }
});

test("Codex subscription probe cache invalidates on external auth.json change and installation change", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-sub-probe-cache-codex-"));
  try {
    const bin = path.join(root, "bin"),
      trace = path.join(root, "codex-trace.jsonl"),
      userRoot = path.join(root, "user");
    mkdirSync(bin, { recursive: true });
    const codexPath = writeProviderExecutable(
      path.join(bin, "codex"),
      `
        const fs = require("node:fs");
        const path = require("node:path");
        const args = process.argv.slice(2);
        fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ kind: args.join(" "), args }) + "\\n");
        const authPath = path.join(process.env.CODEX_HOME || "", "auth.json");
        if (!fs.existsSync(authPath)) process.exit(1);
        const parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
        if (parsed.valid !== true) process.exit(1);
        process.exit(0);
      `,
    );
    let version = "0.170.0";
    const store = openRuntimeInstanceStore({
      userRoot,
      discover: () => [
        {
          installationId: "codex-cache-test",
          kindId: "codex",
          executablePath: codexPath,
          version,
          observedAt: "2026-12-15T10:00:00.000Z",
        },
      ],
      env: { PATH: process.env.PATH ?? "", HOME: path.join(root, "operator-home") },
      now: () => "2026-12-15T10:30:00.000Z",
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-sub",
      name: "Codex Sub",
      kindId: "codex",
      installationId: "codex-cache-test",
      providerId: "openai",
      models: ["gpt-6-sol"],
      defaultModel: "gpt-6-sol",
      enabled: true,
      isolationState: "enforced",
      credentialSource: "operator",
      codex: {},
      auth: { mode: "subscription" },
    });
    const authJson = path.join(userRoot, "runtime-instances", "codex-sub", "home", ".codex", "auth.json");
    writeFileSync(authJson, JSON.stringify({ valid: true }), { mode: 0o600 });

    await store.prepareLaunch("codex-sub", { cwd: root, prompt: "first" });
    await store.prepareLaunch("codex-sub", { cwd: root, prompt: "second" });
    assert.equal(readTrace(trace).length, 1, "codex subscription probe should hit cache on second launch");

    // Installation version change must invalidate cache.
    version = "0.171.0";
    await store.prepareLaunch("codex-sub", { cwd: root, prompt: "after upgrade" });
    assert.equal(readTrace(trace).length, 2, "installation version change must miss cache");

    // External auth.json logout must invalidate cache immediately.
    writeFileSync(authJson, JSON.stringify({ valid: false }), { mode: 0o600 });
    await assert.rejects(
      store.prepareLaunch("codex-sub", { cwd: root, prompt: "after codex logout" }),
      (error: unknown) => codedAs(error, "runtime_subscription_required"),
    );
    assert.equal(readTrace(trace).length, 3);
  } finally {
    removeTempRepository(root);
  }
});

test("failed probes never cache; update, auth sessions, delete, show --probe failure, and providerHealth invalidate cache", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-sub-probe-cache-invalidations-"));
  try {
    const fixture = makeAgyFixture(root);
    let currentTimeMs = Date.parse("2026-12-15T10:40:00.000Z");
    const store = openRuntimeInstanceStore({
      userRoot: fixture.userRoot,
      discover: () => [fixture.witness],
      env: { PATH: process.env.PATH ?? "", HOME: path.join(root, "operator-home") },
      now: () => new Date(currentTimeMs).toISOString(),
    });
    createAgyInstance(store, fixture.witness);

    // 1. Failed probe (no token) must never be cached.
    await assert.rejects(store.prepareLaunch("agy-fast", { cwd: root, prompt: "fail 1" }), (error: unknown) =>
      codedAs(error, "runtime_subscription_required"),
    );
    await assert.rejects(store.prepareLaunch("agy-fast", { cwd: root, prompt: "fail 2" }), (error: unknown) =>
      codedAs(error, "runtime_subscription_required"),
    );
    assert.equal(fixture.modelsProbeCount(), 2, "failed probes must never be cached");

    // 2. Write valid token and populate cache.
    const tokenPath = fixture.writeInstanceToken("agy-fast", "valid-token");
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "populate" });
    assert.equal(fixture.modelsProbeCount(), 3);

    // 3. runtime-instance-update must clear cache immediately.
    await store.command({ kind: "runtime-instance-update", instanceId: "agy-fast", name: "AGY Renamed" });
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "after update" });
    assert.equal(fixture.modelsProbeCount(), 4, "runtime-instance-update must invalidate cache");

    // 4. login / logout auth session lifecycle must clear cache immediately.
    const sessionCut = store.beginAuthSession("agy-fast", "session-1", undefined, "login");
    assert.ok(sessionCut);
    store.completeAuthSession("agy-fast", "session-1", "login", 0, sessionCut);
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "after login session" });
    assert.equal(fixture.modelsProbeCount(), 5, "auth session completion must invalidate cache");

    // 5. providerHealth failure recorded after cache write must invalidate cache (even at 0s cooldown)
    // and active cooldown failures must not populate the cache.
    store.runtimeProviderHealth.recordFailure({
      instanceId: "agy-fast",
      reason: "runtime_authentication_failed",
      occurredAt: new Date(currentTimeMs).toISOString(),
      cooldownBaseSeconds: 0,
    });
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "after zero-cooldown health failure" });
    assert.equal(fixture.modelsProbeCount(), 6, "providerHealth failure must invalidate cache");

    store.runtimeProviderHealth.recordFailure({
      instanceId: "agy-fast",
      reason: "runtime_authentication_failed",
      occurredAt: new Date(currentTimeMs).toISOString(),
      cooldownBaseSeconds: 60,
    });
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "while in providerHealth cooldown" });
    assert.equal(fixture.modelsProbeCount(), 7, "active providerHealth cooldown must bypass cache");

    // Clear failure and re-populate cache: probe while in cooldown was not cached, so next healthy launch probes once and caches.
    store.runtimeProviderHealth.clear("agy-fast");
    currentTimeMs += 1_000;
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "repopulate healthy" });
    assert.equal(fixture.modelsProbeCount(), 8);
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "hit healthy" });
    assert.equal(fixture.modelsProbeCount(), 8);

    // 6. providerHealth quota exhaustion must invalidate cache.
    store.runtimeProviderHealth.recordQuotaExhausted({
      instanceId: "agy-fast",
      occurredAt: new Date(currentTimeMs).toISOString(),
      resetAt: new Date(currentTimeMs + 300_000).toISOString(),
      scope: "account",
    });
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "while quota exhausted" });
    assert.equal(fixture.modelsProbeCount(), 9, "providerHealth quota exhaustion must bypass cache");

    // 7. delete + recreate with same instanceId must not reuse old cache.
    store.runtimeProviderHealth.clear("agy-fast");
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "before delete" });
    assert.equal(fixture.modelsProbeCount(), 10);
    await store.command({ kind: "runtime-instance-delete", instanceId: "agy-fast" });
    createAgyInstance(store, fixture.witness);
    fixture.writeInstanceToken("agy-fast", "valid-token");
    await store.prepareLaunch("agy-fast", { cwd: root, prompt: "after recreate" });
    assert.equal(fixture.modelsProbeCount(), 11, "delete and recreate must invalidate cache");

    // 8. show --probe observing a failed login clears cached ready state.
    unlinkSync(tokenPath);
    const failedShow = await store.command({ kind: "runtime-instance-show", instanceId: "agy-fast", probe: true });
    assert.equal(
      (failedShow.instance as { readonly authReadiness: { readonly code: string | null } }).authReadiness.code,
      "runtime_subscription_required",
    );
    assert.equal(fixture.modelsProbeCount(), 12);
    await assert.rejects(
      store.prepareLaunch("agy-fast", { cwd: root, prompt: "after failed show probe" }),
      (error: unknown) => codedAs(error, "runtime_subscription_required"),
    );
    assert.equal(fixture.modelsProbeCount(), 13);
  } finally {
    removeTempRepository(root);
  }
});

test("dynamic subscriptionReady test stubs are not bypassed by default cache", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-sub-probe-cache-stub-"));
  try {
    let ready = true,
      calls = 0;
    const witness: RuntimeInstallationWitness = {
      installationId: "codex-stub",
      kindId: "codex",
      executablePath: "/opt/runtime-test/codex",
      version: "0.170.0",
      observedAt: "2026-12-15T10:00:00.000Z",
    };
    const store = openRuntimeInstanceStore({
      userRoot: path.join(root, "user"),
      discover: () => [witness],
      now: () => "2026-12-15T10:50:00.000Z",
      subscriptionReady: () => {
        calls += 1;
        return ready
          ? { status: "ready", code: null, hint: null }
          : { status: "not-ready", code: "runtime_subscription_required", hint: "Signed out in test stub." };
      },
    });
    store.create({
      schemaVersion: 2,
      instanceId: "codex-stub",
      name: "Codex Stub",
      kindId: "codex",
      installationId: witness.installationId,
      providerId: "openai",
      models: ["gpt-6-sol"],
      defaultModel: "gpt-6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "subscription" },
    });

    await store.prepareLaunch("codex-stub", { cwd: root, prompt: "first" });
    ready = false;
    await assert.rejects(
      store.prepareLaunch("codex-stub", { cwd: root, prompt: "second after stub flips" }),
      (error: unknown) => codedAs(error, "runtime_subscription_required"),
    );
    assert.equal(calls, 2);

    // Explicit failure readiness (runtime_auth_probe_failed) is also never cached.
    let probeCode: "runtime_auth_probe_failed" | null = "runtime_auth_probe_failed",
      explicitCalls = 0;
    const explicitStore = openRuntimeInstanceStore({
      userRoot: path.join(root, "user-explicit"),
      discover: () => [witness],
      now: () => "2026-12-15T10:50:00.000Z",
      subscriptionProbeCacheTtlMs: 60_000,
      subscriptionReady: () => {
        explicitCalls += 1;
        return probeCode === null
          ? { status: "ready", code: null, hint: null }
          : { status: "not-ready", code: probeCode, hint: "Probe inconclusive." };
      },
    });
    explicitStore.create({
      schemaVersion: 2,
      instanceId: "codex-explicit",
      name: "Codex Explicit",
      kindId: "codex",
      installationId: witness.installationId,
      providerId: "openai",
      models: ["gpt-6-sol"],
      defaultModel: "gpt-6-sol",
      enabled: true,
      codex: {},
      auth: { mode: "subscription" },
    });
    await assert.rejects(
      explicitStore.prepareLaunch("codex-explicit", { cwd: root, prompt: "fail 1" }),
      (error: unknown) => codedAs(error, "runtime_auth_probe_failed"),
    );
    await assert.rejects(
      explicitStore.prepareLaunch("codex-explicit", { cwd: root, prompt: "fail 2" }),
      (error: unknown) => codedAs(error, "runtime_auth_probe_failed"),
    );
    assert.equal(explicitCalls, 2, "runtime_auth_probe_failed must never be cached");
    probeCode = null;
    await explicitStore.prepareLaunch("codex-explicit", { cwd: root, prompt: "recover 1" });
    await explicitStore.prepareLaunch("codex-explicit", { cwd: root, prompt: "recover 2 hit" });
    assert.equal(explicitCalls, 3, "explicit subscriptionProbeCacheTtlMs caches ready probes");
  } finally {
    removeTempRepository(root);
  }
});
