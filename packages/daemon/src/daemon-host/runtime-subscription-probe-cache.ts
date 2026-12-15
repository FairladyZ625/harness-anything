import { lstatSync, statSync, type BigIntStats } from "node:fs";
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
import type { RuntimeProviderHealth, RuntimeProviderHealthStore } from "../runtime-engine/runtime-provider-health.ts";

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

function tryStatPath(
  targetPath: string,
  followSymlink: boolean,
): { readonly ok: true; readonly value: BigIntStats | undefined } | { readonly ok: false } {
  try {
    return {
      ok: true,
      value: followSymlink
        ? statSync(targetPath, { throwIfNoEntry: false, bigint: true })
        : lstatSync(targetPath, { throwIfNoEntry: false, bigint: true }),
    };
  } catch {
    return { ok: false };
  }
}

function statEntryToken(targetPath: string, includeDirectoryMtime = true): string | null {
  const linkResult = tryStatPath(targetPath, false);
  if (!linkResult.ok) return null;
  const linkStat = linkResult.value;
  if (linkStat === undefined) return "absent";
  if (linkStat.isSymbolicLink()) {
    const base = `symlink:${linkStat.ino}:${linkStat.size}:${linkStat.mtimeNs}`;
    const resolvedResult = tryStatPath(targetPath, true);
    if (!resolvedResult.ok) return null;
    const resolvedStat = resolvedResult.value;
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
): string | null {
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
  for (const { targetPath, includeDirectoryMtime } of statTargetPaths(config, env)) {
    const token = statEntryToken(targetPath, includeDirectoryMtime);
    if (token === null) return null;
    parts.push(`stat:${targetPath}=${token}`);
  }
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

type RuntimeSubscriptionProbeToken = {
  readonly instanceId: string;
  readonly invalidationGeneration: number;
  readonly probeSequence: number;
};

type ProbeCacheEntry = {
  readonly cachedAtMs: number;
  readonly probeSequence: number;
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
  readonly healthLastResetAt: string | null;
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

function hasProviderHealthFault(health: RuntimeProviderHealth): boolean {
  return (
    health.failureStreak > 0 ||
    health.frozen ||
    health.cooldownUntil !== null ||
    health.frozenUntil !== null ||
    health.lastFailureAt !== null ||
    (health.quotaExhaustedUntil ?? null) !== null
  );
}

function healthMatchesEntry(entry: ProbeCacheEntry, health: RuntimeProviderHealth, nowIso: string): boolean {
  if (projectRuntimeProviderHealth(health, nowIso).status !== "ready") return false;
  if (health.failureStreak !== entry.healthFailureStreak) return false;
  if (health.lastFailureAt !== entry.healthLastFailureAt) return false;
  if (health.lastResetAt !== entry.healthLastResetAt) return false;
  if (health.lastFailureAt !== null) {
    const failureMs = Date.parse(health.lastFailureAt);
    if (Number.isFinite(failureMs) && failureMs >= entry.cachedAtMs) return false;
  }
  const usageUntil = health.quotaExhaustedUntil ?? null,
    usageObservedAt = health.quotaObservedAt ?? null;
  if (usageUntil !== entry.healthUsageUntil || usageObservedAt !== entry.healthUsageObservedAt) return false;
  if (usageUntil !== null && usageObservedAt !== null) {
    const observedMs = Date.parse(usageObservedAt);
    if (Number.isFinite(observedMs) && observedMs >= entry.cachedAtMs) return false;
  }
  return true;
}

export function createRuntimeSubscriptionProbeCache(options: {
  readonly ttlMs: number;
  readonly platform: NodeJS.Platform;
  readonly readCurrent: (instanceId: string) => RuntimeInstanceConfig | null;
  readonly accountRevision: (instanceId: string) => number;
  readonly activeAuthSession: (instanceId: string) => boolean;
  readonly providerHealth: RuntimeProviderHealthStore;
  readonly resolveCopilotToken: (kindId: RuntimeInstanceKind) => Promise<string | null | undefined>;
  readonly nowIso: () => string;
}) {
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : 0;
  const entries: Record<string, ProbeCacheEntry> = {};
  const invalidationGenerations: Record<string, number> = {};
  const probeSequences: Record<string, number> = {};
  const highestCommittedProbeSequences: Record<string, number> = {};

  function currentInvalidationGeneration(instanceId: string): number {
    return Object.hasOwn(invalidationGenerations, instanceId) ? invalidationGenerations[instanceId]! : 0;
  }

  function highestCommittedSequence(instanceId: string): number {
    return Object.hasOwn(highestCommittedProbeSequences, instanceId) ? highestCommittedProbeSequences[instanceId]! : 0;
  }

  function evict(instanceId: string): void {
    Reflect.deleteProperty(entries, instanceId);
    invalidationGenerations[instanceId] = currentInvalidationGeneration(instanceId) + 1;
  }

  function beginProbe(instanceId: string): RuntimeSubscriptionProbeToken {
    const nextSequence = (Object.hasOwn(probeSequences, instanceId) ? probeSequences[instanceId]! : 0) + 1;
    probeSequences[instanceId] = nextSequence;
    return {
      instanceId,
      invalidationGeneration: currentInvalidationGeneration(instanceId),
      probeSequence: nextSequence,
    };
  }

  function tokenCanCommit(token: RuntimeSubscriptionProbeToken): boolean {
    return (
      token.invalidationGeneration === currentInvalidationGeneration(token.instanceId) &&
      token.probeSequence > highestCommittedSequence(token.instanceId)
    );
  }

  function tokenCanInvalidate(token: RuntimeSubscriptionProbeToken): boolean {
    return (
      token.invalidationGeneration === currentInvalidationGeneration(token.instanceId) &&
      token.probeSequence >= highestCommittedSequence(token.instanceId)
    );
  }

  function syncHealthyReset(instanceId: string, previousResetAt: string | null, nextResetAt: string | null): void {
    const entry = Object.hasOwn(entries, instanceId) ? entries[instanceId] : undefined;
    if (!entry || entry.healthLastResetAt !== previousResetAt) return;
    entries[instanceId] = { ...entry, healthLastResetAt: nextResetAt };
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
    readonly statFingerprint?: string | null;
  }): RuntimeSubscriptionProbeResult | null {
    const id = query.config.instanceId;
    if (ttlMs <= 0 || options.activeAuthSession(id)) return null;
    const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;
    if (!entry) return null;
    const nowIso = options.nowIso(),
      nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs) || !Number.isFinite(entry.cachedAtMs)) return null;
    if (nowMs < entry.cachedAtMs || nowMs - entry.cachedAtMs > ttlMs) {
      Reflect.deleteProperty(entries, id);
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
    if (!healthMatchesEntry(entry, options.providerHealth.get(id), nowIso)) {
      evict(id);
      return null;
    }
    const fingerprint =
      query.statFingerprint !== undefined
        ? query.statFingerprint
        : subscriptionAuthStatFingerprint(query.config, query.env, options.platform);
    if (fingerprint === null) {
      Reflect.deleteProperty(entries, id);
      return null;
    }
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
    readonly statFingerprint?: string | null;
    readonly probeSequence?: number;
    readonly result: RuntimeSubscriptionProbeResult;
  }): void {
    const id = recordInput.config.instanceId,
      nowIso = options.nowIso(),
      health = options.providerHealth.get(id),
      fingerprint =
        recordInput.statFingerprint !== undefined
          ? recordInput.statFingerprint
          : subscriptionAuthStatFingerprint(recordInput.config, recordInput.env, options.platform);
    if (
      ttlMs <= 0 ||
      fingerprint === null ||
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
    const sequence = recordInput.probeSequence ?? highestCommittedSequence(id) + 1;
    pruneExpired(nowMs);
    highestCommittedProbeSequences[id] = Math.max(highestCommittedSequence(id), sequence);
    entries[id] = {
      cachedAtMs: nowMs,
      probeSequence: sequence,
      accountCut: { ...recordInput.accountCut },
      credentialGeneration: recordInput.credentialGeneration,
      executablePath: recordInput.installation.executablePath,
      version: recordInput.installation.version,
      probeExecutablePath: probeTarget.executablePath,
      probeVersion: probeTarget.version,
      isolationState: recordInput.config.isolationState,
      statFingerprint: fingerprint,
      healthFailureStreak: health.failureStreak,
      healthLastFailureAt: health.lastFailureAt,
      healthLastResetAt: health.lastResetAt,
      healthUsageUntil: health.quotaExhaustedUntil ?? null,
      healthUsageObservedAt: health.quotaObservedAt ?? null,
      result: cloneProbeResult(recordInput.result),
    };
  }

  async function recordVerified(input: {
    readonly config: RuntimeInstanceConfig;
    readonly probeToken: RuntimeSubscriptionProbeToken;
    readonly aborted: boolean;
    readonly result: RuntimeSubscriptionProbeResult;
    readonly accountCut: RuntimeInstanceAccountCut;
    readonly installation: RuntimeInstallationWitness;
    readonly witnessed: readonly RuntimeInstallationWitness[];
    readonly env: NodeJS.ProcessEnv;
    readonly startCredentialGeneration: string;
    readonly startStatFingerprint: string | null;
    readonly copilotGithubToken?: string | null;
    readonly useResolvedCopilotToken?: boolean;
  }): Promise<RuntimeSubscriptionProbeResult> {
    const id = input.config.instanceId;
    if (
      input.aborted ||
      input.result.readiness.status !== "ready" ||
      input.result.readiness.code !== null ||
      options.activeAuthSession(id)
    ) {
      if (options.activeAuthSession(id) || (!input.aborted && tokenCanInvalidate(input.probeToken))) evict(id);
      return input.result;
    }
    if (input.probeToken.instanceId !== id || !tokenCanCommit(input.probeToken)) return input.result;
    if (input.startStatFingerprint === null) {
      Reflect.deleteProperty(entries, id);
      return input.result;
    }
    const current = options.readCurrent(id);
    if (!current || !runtimeInstanceAccountCutMatches(current, input.accountCut, options.accountRevision(id))) {
      evict(id);
      return input.result;
    }
    const token =
      input.useResolvedCopilotToken === true
        ? await options.resolveCopilotToken(current.kindId)
        : input.copilotGithubToken;
    if (!tokenCanCommit(input.probeToken)) return input.result;
    const endCredentialGeneration = subscriptionCredentialGeneration(current.kindId, input.env, token);
    if (endCredentialGeneration !== input.startCredentialGeneration) {
      evict(id);
      return input.result;
    }
    const endStatFingerprint = subscriptionAuthStatFingerprint(current, input.env, options.platform);
    if (endStatFingerprint === null || endStatFingerprint !== input.startStatFingerprint) {
      evict(id);
      return input.result;
    }
    remember({
      config: current,
      accountCut: input.accountCut,
      installation: input.installation,
      witnessed: input.witnessed,
      env: input.env,
      credentialGeneration: endCredentialGeneration,
      statFingerprint: endStatFingerprint,
      probeSequence: input.probeToken.probeSequence,
      result: input.result,
    });
    return input.result;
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
      cached =
        startStatFingerprint === null
          ? null
          : lookup({
              config: input.config,
              installation: input.installation,
              witnessed: input.witnessed,
              env: input.env,
              credentialGeneration: startCredentialGeneration,
              statFingerprint: startStatFingerprint,
            });
    if (cached !== null) return cached;
    const probeToken = beginProbe(input.config.instanceId);
    let probe: RuntimeSubscriptionProbeResult;
    try {
      probe = await input.runProbe();
    } catch (error) {
      if (tokenCanInvalidate(probeToken)) evict(input.config.instanceId);
      throw error;
    }
    return recordVerified({
      config: input.config,
      probeToken,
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
  }

  const rawHealth = options.providerHealth;
  const providerHealth: RuntimeProviderHealthStore = Object.freeze({
    get: rawHealth.get,
    list: rawHealth.list,
    reset: (instanceId, at) => {
      const next = rawHealth.reset(instanceId, at);
      evict(instanceId);
      return next;
    },
    clear: (instanceId) => {
      rawHealth.clear(instanceId);
      evict(instanceId);
    },
    recordFailure: (input) => {
      const next = rawHealth.recordFailure(input);
      evict(input.instanceId);
      return next;
    },
    recordQuotaExhausted: (input) => {
      const next = rawHealth.recordQuotaExhausted(input);
      evict(input.instanceId);
      return next;
    },
    clearQuotaExhausted: (instanceId, at) => {
      const before = rawHealth.get(instanceId),
        next = rawHealth.clearQuotaExhausted(instanceId, at);
      if (
        (before.quotaExhaustedUntil ?? null) !== null ||
        (next.quotaObservedAt ?? null) !== (before.quotaObservedAt ?? null)
      )
        evict(instanceId);
      return next;
    },
    recordSuccess: (instanceId, attemptStartedAt, successOptions) => {
      const before = rawHealth.get(instanceId),
        hadFault = hasProviderHealthFault(before),
        next = rawHealth.recordSuccess(instanceId, attemptStartedAt, successOptions);
      if (hadFault) {
        if (
          next.lastResetAt !== before.lastResetAt ||
          (next.quotaExhaustedUntil ?? null) !== (before.quotaExhaustedUntil ?? null) ||
          (next.quotaObservedAt ?? null) !== (before.quotaObservedAt ?? null)
        )
          evict(instanceId);
      } else if (next.lastResetAt !== before.lastResetAt) {
        syncHealthyReset(instanceId, before.lastResetAt, next.lastResetAt);
      }
      return next;
    },
  });

  return Object.freeze({ lookup, remember, evict, beginProbe, recordVerified, probeOrReuse, providerHealth });
}
