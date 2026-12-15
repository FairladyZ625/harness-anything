import { lstatSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import {
  projectRuntimeProviderHealth,
  runtimeInstanceAccountCutMatches,
  type RuntimeInstanceAccountCut,
} from "@harness-anything/kernel";
import { available, unavailable } from "./agent-runtime-instance-config.ts";
import { providerAuthFile, providerConfigDirectory, runtimeBaseUrl } from "./agent-runtime-instance-storage.ts";
import type {
  RuntimeAuthReadiness,
  RuntimeInstallationWitness,
  RuntimeInstanceConfig,
  RuntimeInstanceKind,
} from "./agent-runtime-instance-types.ts";
import { isolatedEnvironment, providerSubscriptionReadiness } from "./agent-runtime-launch-config.ts";
import type { RuntimeAccountProbe } from "./runtime-instance-account-probe.ts";
import { runtimeKindForId, runtimeKindIds } from "../runtime-engine/runtime-inventory.ts";
import type { RuntimeIsolationState } from "../runtime-engine/runtime-permissions.ts";
import { subscriptionCredentialGeneration } from "./runtime-subscription-quota-probe.ts";
import type { RuntimeProviderHealth } from "../runtime-engine/runtime-provider-health.ts";

export const defaultSubscriptionProbeCacheTtlMs = 60_000;

export type RuntimeSubscriptionProbeResult = {
  readonly readiness: RuntimeAuthReadiness;
  readonly availableModels?: readonly string[];
  readonly modelCatalogReadiness?: RuntimeAuthReadiness;
};

export type RuntimeAuthProbeSnapshot = {
  readonly witnessed: readonly RuntimeInstallationWitness[];
  readonly config: RuntimeInstanceConfig;
  readonly signal?: AbortSignal;
  readonly shareInFlight?: boolean;
};

export function isAgySubscriptionConfig(config: RuntimeInstanceConfig): boolean {
  return config.kindId === "agy" || runtimeKindForId(config.kindId).executable.credentialCommand === "agy";
}

export async function executeSubscriptionProbe(input: {
  readonly installation: RuntimeInstallationWitness;
  readonly env: NodeJS.ProcessEnv;
  readonly isolationState: RuntimeIsolationState;
  readonly config?: RuntimeInstanceConfig;
  readonly witnessed: readonly RuntimeInstallationWitness[];
  readonly captureCatalog: boolean;
  readonly signal?: AbortSignal;
  readonly platform: NodeJS.Platform;
  readonly subscriptionReady?: (args: {
    readonly installation: RuntimeInstallationWitness;
    readonly env: NodeJS.ProcessEnv;
  }) => RuntimeAuthReadiness | Promise<RuntimeAuthReadiness>;
  readonly currentAccountProbeTarget: (
    config: RuntimeInstanceConfig,
    witnessed: readonly RuntimeInstallationWitness[],
  ) => Promise<{ readonly kindId: RuntimeInstanceKind; readonly installation: RuntimeInstallationWitness }>;
  readonly accountProbe: RuntimeAccountProbe;
  readonly probeAccountCatalog: (
    config: RuntimeInstanceConfig,
    installation: RuntimeInstallationWitness,
    env: NodeJS.ProcessEnv,
    status: RuntimeAuthReadiness,
    signal?: AbortSignal,
  ) => Promise<RuntimeSubscriptionProbeResult>;
}): Promise<RuntimeSubscriptionProbeResult> {
  if (input.subscriptionReady)
    return { readiness: await input.subscriptionReady({ installation: input.installation, env: input.env }) };
  if (input.config && isAgySubscriptionConfig(input.config)) {
    const target = await input.currentAccountProbeTarget(input.config, input.witnessed),
      catalog = await input.accountProbe.probeModels({
        kindId: target.kindId,
        executablePath: target.installation.executablePath,
        env: input.env,
        signal: input.signal,
      });
    return catalog
      ? {
          readiness: available(),
          ...(input.captureCatalog ? { availableModels: catalog.models } : {}),
        }
      : {
          readiness: unavailable(
            "runtime_subscription_required",
            input.isolationState === "operator-environment"
              ? "Provider subscription authentication is unavailable in the operator environment."
              : "Provider subscription authentication is unavailable in this instance state root.",
          ),
        };
  }
  const target = input.config
      ? await input.currentAccountProbeTarget(input.config, input.witnessed)
      : { kindId: input.installation.kindId, installation: input.installation },
    readiness = await providerSubscriptionReadiness(
      {
        installation: target.installation,
        env: input.env,
        isolationState: input.isolationState,
        providerId: input.config?.providerId,
      },
      input.platform,
    );
  if (
    input.config &&
    readiness.status === "ready" &&
    runtimeKindForId(input.config.kindId).auth.accountModelProbe?.kind === "acp"
  )
    return input.probeAccountCatalog(input.config, input.installation, input.env, readiness, input.signal);
  return { readiness };
}

export function accountIdentityChanged(before: RuntimeInstanceConfig, after: RuntimeInstanceConfig): boolean {
  return (
    before.installationId !== after.installationId ||
    before.credentialSource !== after.credentialSource ||
    before.auth.mode !== after.auth.mode ||
    (before.auth.mode === "api-key" &&
      after.auth.mode === "api-key" &&
      before.auth.credentialRef !== after.auth.credentialRef)
  );
}

const agyAuthRelativeFiles = [
  "antigravity-oauth-token",
  "oauth_creds.json",
  "google_accounts.json",
  "settings.json",
  "jetski_state.pbtxt",
  path.join("antigravity-cli", "antigravity-oauth-token"),
  path.join("antigravity-cli", "jetski_state.pbtxt"),
  path.join("antigravity-cli", "settings.json"),
] as const;

const authRootEnvKeys = [
  "HOME",
  "USERPROFILE",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "COPILOT_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "APPDATA",
  "LOCALAPPDATA",
] as const;

function nonEmptyEnvValue(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function statEntryToken(targetPath: string, includeDirectoryMtime = true): string {
  const linkStat = lstatSync(targetPath, { throwIfNoEntry: false, bigint: true });
  if (linkStat === undefined) return "absent";
  if (linkStat.isSymbolicLink()) {
    const base = `symlink:${linkStat.ino}:${linkStat.size}:${linkStat.mtimeNs}`;
    const resolvedStat = statSync(targetPath, { throwIfNoEntry: false, bigint: true });
    if (resolvedStat === undefined) return `${base}->dangling`;
    const targetKind = resolvedStat.isDirectory() ? "dir" : resolvedStat.isFile() ? "file" : "other";
    return resolvedStat.isDirectory() && !includeDirectoryMtime
      ? `${base}->dir:${resolvedStat.ino}`
      : `${base}->${targetKind}:${resolvedStat.ino}:${resolvedStat.size}:${resolvedStat.mtimeNs}`;
  }
  if (linkStat.isDirectory())
    return includeDirectoryMtime ? `dir:${linkStat.ino}:${linkStat.mtimeNs}` : `dir:${linkStat.ino}`;
  const kind = linkStat.isFile() ? "file" : "other";
  return `${kind}:${linkStat.ino}:${linkStat.size}:${linkStat.mtimeNs}`;
}

type StatTarget = { readonly targetPath: string; readonly includeDirectoryMtime: boolean };

function addUniquePath(
  paths: StatTarget[],
  seen: Map<string, number>,
  candidate: string | null | undefined,
  includeDirectoryMtime = true,
): void {
  if (!candidate) return;
  const normalized = path.resolve(candidate),
    existingIndex = seen.get(normalized);
  if (existingIndex !== undefined) {
    if (!includeDirectoryMtime) paths[existingIndex] = { targetPath: normalized, includeDirectoryMtime: false };
    return;
  }
  seen.set(normalized, paths.length);
  paths.push({ targetPath: normalized, includeDirectoryMtime });
}

function statTargetPaths(config: RuntimeInstanceConfig, env: NodeJS.ProcessEnv): readonly StatTarget[] {
  const paths: StatTarget[] = [],
    seen = new Map<string, number>(),
    declaration = runtimeKindForId(config.kindId),
    home = nonEmptyEnvValue(env.HOME) ?? nonEmptyEnvValue(env.USERPROFILE);
  for (const key of authRootEnvKeys) addUniquePath(paths, seen, nonEmptyEnvValue(env[key]));
  if (declaration.executable.configHomeEnvironment)
    addUniquePath(paths, seen, nonEmptyEnvValue(env[declaration.executable.configHomeEnvironment]));

  if (config.kindId === "agy" || config.kindId === "agy-acp") {
    if (home) {
      const configDir = providerConfigDirectory(home, config.kindId);
      addUniquePath(paths, seen, configDir);
      addUniquePath(paths, seen, path.join(configDir, "antigravity-cli"));
      for (const relative of agyAuthRelativeFiles) addUniquePath(paths, seen, path.join(configDir, relative));
    }
    return paths;
  }

  if (config.kindId === "codex" || config.kindId === "codex-acp") {
    const codexHome = nonEmptyEnvValue(env.CODEX_HOME) ?? (home ? path.join(home, ".codex") : null);
    if (codexHome) {
      // ensureStateRoot atomically rewrites config.toml on every launch, which updates CODEX_HOME's
      // directory mtime without altering credentials; track directory identity + auth.json full stat.
      addUniquePath(paths, seen, codexHome, false);
      addUniquePath(paths, seen, path.join(codexHome, "auth.json"));
    }
    return paths;
  }

  if (config.kindId === "claude" || config.kindId === "claude-acp") {
    const claudeDir = nonEmptyEnvValue(env.CLAUDE_CONFIG_DIR) ?? (home ? path.join(home, ".claude") : null);
    if (claudeDir) {
      addUniquePath(paths, seen, claudeDir);
      addUniquePath(paths, seen, path.join(claudeDir, ".credentials.json"));
      addUniquePath(paths, seen, path.join(claudeDir, ".claude.json"));
    }
    if (home) addUniquePath(paths, seen, path.join(home, ".claude.json"));
    return paths;
  }

  if (config.kindId === "copilot") {
    const copilotHome = nonEmptyEnvValue(env.COPILOT_HOME) ?? (home ? path.join(home, ".copilot") : null);
    if (copilotHome) {
      addUniquePath(paths, seen, copilotHome);
      addUniquePath(paths, seen, path.join(copilotHome, "config.json"));
      addUniquePath(paths, seen, path.join(copilotHome, "hosts.json"));
      addUniquePath(paths, seen, path.join(copilotHome, "apps.json"));
    }
    return paths;
  }

  const configDirs: string[] = [];
  if (declaration.executable.configHomeEnvironment) {
    const explicit = nonEmptyEnvValue(env[declaration.executable.configHomeEnvironment]);
    if (explicit) configDirs.push(explicit);
  }
  if (home) configDirs.push(providerConfigDirectory(home, config.kindId));
  const authFile = providerAuthFile(config.kindId),
    probe = declaration.auth.subscriptionProbe,
    jsonAuthStateFile =
      typeof probe === "object" && "kind" in probe && probe.kind === "json-auth-state" ? probe.file : null;
  for (const dir of configDirs) {
    addUniquePath(paths, seen, dir);
    if (authFile) {
      for (const suffix of authFile.endsWith(".db") ? ["", "-wal", "-shm"] : [""])
        addUniquePath(paths, seen, path.join(dir, `${authFile}${suffix}`));
    }
    if (jsonAuthStateFile) addUniquePath(paths, seen, path.join(dir, jsonAuthStateFile));
  }
  return paths;
}

export function subscriptionAuthStatFingerprint(
  config: RuntimeInstanceConfig,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const parts: string[] = [
    `kind=${config.kindId}`,
    `provider=${config.providerId}`,
    `isolation=${config.isolationState}`,
    `source=${config.credentialSource}`,
    `platform=${platform}`,
    `baseUrl=${runtimeBaseUrl(config) ?? ""}`,
    `anthropicBase=${env.ANTHROPIC_BASE_URL ?? ""}`,
    `openaiBase=${env.OPENAI_BASE_URL ?? ""}`,
  ];
  for (const key of authRootEnvKeys) parts.push(`env:${key}=${env[key] ?? ""}`);
  for (const { targetPath, includeDirectoryMtime } of statTargetPaths(config, env))
    parts.push(`stat:${targetPath}=${statEntryToken(targetPath, includeDirectoryMtime)}`);
  return parts.join("\n");
}

export function authEnvironmentForInstance(input: {
  readonly config: RuntimeInstanceConfig;
  readonly instancesRoot: string;
  readonly operatorEnvironment: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly tempDirectory?: string;
}): NodeJS.ProcessEnv {
  const env =
    input.config.isolationState === "enforced"
      ? isolatedEnvironment(
          input.operatorEnvironment,
          path.join(input.instancesRoot, input.config.instanceId),
          input.config.kindId,
          input.platform,
          input.tempDirectory,
        )
      : { ...input.operatorEnvironment };
  if (
    input.platform === "darwin" &&
    input.config.kindId === "claude" &&
    input.config.isolationState === "operator-environment"
  )
    env.USER = userInfo().username;
  const baseUrl = runtimeBaseUrl(input.config);
  if (baseUrl && (input.config.kindId === "claude" || input.config.providerId === "openai"))
    env[input.config.kindId === "claude" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL"] = baseUrl;
  return env;
}

function probeTargetWitness(
  config: Pick<RuntimeInstanceConfig, "kindId" | "installationId">,
  installation: RuntimeInstallationWitness,
  witnessed: readonly RuntimeInstallationWitness[],
): RuntimeInstallationWitness | null {
  const credentialCommand = runtimeKindForId(config.kindId).executable.credentialCommand;
  if (!credentialCommand) return installation;
  const candidates = runtimeKindIds.flatMap((kindId: RuntimeInstanceKind) =>
    runtimeKindForId(kindId).executable.command === credentialCommand
      ? witnessed.filter((entry) => entry.kindId === kindId)
      : [],
  );
  const exact = candidates.find((entry) => entry.installationId === config.installationId);
  if (exact) return exact;
  return candidates.length === 1 ? candidates[0]! : null;
}

type ProbeCacheEntry = {
  readonly cachedAtMs: number;
  readonly accountCut: RuntimeInstanceAccountCut;
  readonly credentialGeneration: string;
  readonly executablePath: string;
  readonly version: string;
  readonly probeExecutablePath: string;
  readonly probeVersion: string;
  readonly isolationState: RuntimeInstanceConfig["isolationState"];
  readonly statFingerprint: string;
  readonly healthFailureStreak: number;
  readonly healthLastFailureAt: string | null;
  readonly healthUsageUntil: string | null;
  readonly healthUsageObservedAt: string | null;
  readonly result: RuntimeSubscriptionProbeResult;
};

function cloneProbeResult(result: RuntimeSubscriptionProbeResult): RuntimeSubscriptionProbeResult {
  return {
    readiness: { ...result.readiness },
    ...(result.availableModels === undefined ? {} : { availableModels: [...result.availableModels] }),
    ...(result.modelCatalogReadiness === undefined
      ? {}
      : { modelCatalogReadiness: { ...result.modelCatalogReadiness } }),
  };
}

function healthMatchesEntry(entry: ProbeCacheEntry, health: RuntimeProviderHealth, nowIso: string): boolean {
  if (projectRuntimeProviderHealth(health, nowIso).status !== "ready") return false;
  if (health.failureStreak > entry.healthFailureStreak) return false;
  if (health.lastFailureAt !== null) {
    if (health.lastFailureAt !== entry.healthLastFailureAt) return false;
    const failureMs = Date.parse(health.lastFailureAt);
    if (Number.isFinite(failureMs) && failureMs >= entry.cachedAtMs) return false;
  }
  const usageUntil = health.quotaExhaustedUntil ?? null,
    usageObservedAt = health.quotaObservedAt ?? null;
  if (usageUntil !== null) {
    if (usageUntil !== entry.healthUsageUntil || usageObservedAt !== entry.healthUsageObservedAt) return false;
    if (usageObservedAt !== null) {
      const observedMs = Date.parse(usageObservedAt);
      if (Number.isFinite(observedMs) && observedMs >= entry.cachedAtMs) return false;
    }
  }
  return true;
}

export function createRuntimeSubscriptionProbeCache(options: {
  readonly ttlMs: number;
  readonly platform: NodeJS.Platform;
  readonly readCurrent: (instanceId: string) => RuntimeInstanceConfig | null;
  readonly accountRevision: (instanceId: string) => number;
  readonly activeAuthSession: (instanceId: string) => boolean;
  readonly health: (instanceId: string) => RuntimeProviderHealth;
  readonly resolveCopilotToken: (kindId: RuntimeInstanceKind) => Promise<string | null | undefined>;
  readonly nowIso: () => string;
}) {
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : 0;
  const entries: Record<string, ProbeCacheEntry> = {};

  function evict(instanceId: string): void {
    Reflect.deleteProperty(entries, instanceId);
  }

  function pruneExpired(nowMs: number): void {
    if (!Number.isFinite(nowMs)) return;
    for (const [id, entry] of Object.entries(entries)) {
      if (nowMs < entry.cachedAtMs || nowMs - entry.cachedAtMs > ttlMs) Reflect.deleteProperty(entries, id);
    }
  }

  function lookup(query: {
    readonly config: RuntimeInstanceConfig;
    readonly installation: RuntimeInstallationWitness;
    readonly witnessed: readonly RuntimeInstallationWitness[];
    readonly env: NodeJS.ProcessEnv;
    readonly credentialGeneration: string;
    readonly statFingerprint?: string;
  }): RuntimeSubscriptionProbeResult | null {
    const id = query.config.instanceId;
    if (ttlMs <= 0 || options.activeAuthSession(id)) return null;
    const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;
    if (!entry) return null;
    const nowIso = options.nowIso(),
      nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs) || !Number.isFinite(entry.cachedAtMs)) return null;
    if (nowMs < entry.cachedAtMs || nowMs - entry.cachedAtMs > ttlMs) {
      evict(id);
      return null;
    }
    if (!runtimeInstanceAccountCutMatches(query.config, entry.accountCut, options.accountRevision(id))) return null;
    if (entry.credentialGeneration !== query.credentialGeneration) return null;
    if (entry.executablePath !== query.installation.executablePath || entry.version !== query.installation.version)
      return null;
    const probeTarget = probeTargetWitness(query.config, query.installation, query.witnessed);
    if (
      !probeTarget ||
      entry.probeExecutablePath !== probeTarget.executablePath ||
      entry.probeVersion !== probeTarget.version
    )
      return null;
    if (entry.isolationState !== query.config.isolationState) return null;
    if (!healthMatchesEntry(entry, options.health(id), nowIso)) return null;
    const fingerprint =
      query.statFingerprint ?? subscriptionAuthStatFingerprint(query.config, query.env, options.platform);
    if (entry.statFingerprint !== fingerprint) return null;
    return cloneProbeResult(entry.result);
  }

  function remember(recordInput: {
    readonly config: RuntimeInstanceConfig;
    readonly accountCut: RuntimeInstanceAccountCut;
    readonly installation: RuntimeInstallationWitness;
    readonly witnessed: readonly RuntimeInstallationWitness[];
    readonly env: NodeJS.ProcessEnv;
    readonly credentialGeneration: string;
    readonly statFingerprint?: string;
    readonly result: RuntimeSubscriptionProbeResult;
  }): void {
    const id = recordInput.config.instanceId,
      nowIso = options.nowIso(),
      health = options.health(id);
    if (
      ttlMs <= 0 ||
      options.activeAuthSession(id) ||
      recordInput.result.readiness.status !== "ready" ||
      recordInput.result.readiness.code !== null ||
      projectRuntimeProviderHealth(health, nowIso).status !== "ready"
    ) {
      evict(id);
      return;
    }
    const nowMs = Date.parse(nowIso),
      probeTarget = probeTargetWitness(recordInput.config, recordInput.installation, recordInput.witnessed);
    if (!Number.isFinite(nowMs) || !probeTarget) {
      evict(id);
      return;
    }
    pruneExpired(nowMs);
    entries[id] = {
      cachedAtMs: nowMs,
      accountCut: { ...recordInput.accountCut },
      credentialGeneration: recordInput.credentialGeneration,
      executablePath: recordInput.installation.executablePath,
      version: recordInput.installation.version,
      probeExecutablePath: probeTarget.executablePath,
      probeVersion: probeTarget.version,
      isolationState: recordInput.config.isolationState,
      statFingerprint:
        recordInput.statFingerprint ??
        subscriptionAuthStatFingerprint(recordInput.config, recordInput.env, options.platform),
      healthFailureStreak: health.failureStreak,
      healthLastFailureAt: health.lastFailureAt,
      healthUsageUntil: health.quotaExhaustedUntil ?? null,
      healthUsageObservedAt: health.quotaObservedAt ?? null,
      result: cloneProbeResult(recordInput.result),
    };
  }

  async function recordVerified(input: {
    readonly config: RuntimeInstanceConfig;
    readonly aborted: boolean;
    readonly result: RuntimeSubscriptionProbeResult;
    readonly accountCut: RuntimeInstanceAccountCut;
    readonly installation: RuntimeInstallationWitness;
    readonly witnessed: readonly RuntimeInstallationWitness[];
    readonly env: NodeJS.ProcessEnv;
    readonly startCredentialGeneration: string;
    readonly startStatFingerprint: string;
    readonly copilotGithubToken?: string | null;
    readonly useResolvedCopilotToken?: boolean;
  }): Promise<void> {
    const id = input.config.instanceId;
    if (
      input.aborted ||
      input.result.readiness.status !== "ready" ||
      input.result.readiness.code !== null ||
      options.activeAuthSession(id)
    ) {
      evict(id);
      return;
    }
    const current = options.readCurrent(id);
    if (!current || !runtimeInstanceAccountCutMatches(current, input.accountCut, options.accountRevision(id))) {
      evict(id);
      return;
    }
    const token =
      input.useResolvedCopilotToken === true
        ? await options.resolveCopilotToken(current.kindId)
        : input.copilotGithubToken;
    const endCredentialGeneration = subscriptionCredentialGeneration(current.kindId, input.env, token);
    if (endCredentialGeneration !== input.startCredentialGeneration) {
      evict(id);
      return;
    }
    const endStatFingerprint = subscriptionAuthStatFingerprint(current, input.env, options.platform);
    if (endStatFingerprint !== input.startStatFingerprint) {
      evict(id);
      return;
    }
    remember({
      config: current,
      accountCut: input.accountCut,
      installation: input.installation,
      witnessed: input.witnessed,
      env: input.env,
      credentialGeneration: endCredentialGeneration,
      statFingerprint: endStatFingerprint,
      result: input.result,
    });
  }

  async function probeOrReuse(input: {
    readonly config: RuntimeInstanceConfig;
    readonly accountCut: RuntimeInstanceAccountCut;
    readonly installation: RuntimeInstallationWitness;
    readonly witnessed: readonly RuntimeInstallationWitness[];
    readonly env: NodeJS.ProcessEnv;
    readonly copilotGithubToken?: string | null;
    readonly runProbe: () => Promise<RuntimeSubscriptionProbeResult>;
  }): Promise<RuntimeSubscriptionProbeResult> {
    const startCredentialGeneration = subscriptionCredentialGeneration(
        input.config.kindId,
        input.env,
        input.copilotGithubToken,
      ),
      startStatFingerprint = subscriptionAuthStatFingerprint(input.config, input.env, options.platform),
      cached = lookup({
        config: input.config,
        installation: input.installation,
        witnessed: input.witnessed,
        env: input.env,
        credentialGeneration: startCredentialGeneration,
        statFingerprint: startStatFingerprint,
      });
    if (cached !== null) return cached;
    const probe = await input.runProbe();
    await recordVerified({
      config: input.config,
      aborted: false,
      result: probe,
      accountCut: input.accountCut,
      installation: input.installation,
      witnessed: input.witnessed,
      env: input.env,
      startCredentialGeneration,
      startStatFingerprint,
      copilotGithubToken: input.copilotGithubToken,
    });
    return probe;
  }

  return Object.freeze({ lookup, remember, evict, recordVerified, probeOrReuse });
}
