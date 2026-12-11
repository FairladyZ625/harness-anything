import { runtimeInstanceDispatchModels } from "@harness-anything/kernel/internal/domain/runtime-instance-contract.ts";
import { createRuntimeInstanceDispatchState } from "./runtime-instance-selection.ts";
import {
  commandInterceptionNeedsFiles,
  compileCommandInterceptionFiles,
} from "./runtime-command-interception-files.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import {
  consumeKnownError,
  findExhaustedSubscriptionQuotaWindow,
  findRuntimeOperatorSubscriptionConflict,
  hasRecoveredSubscriptionQuota,
  mergeSubscriptionQuotaObservation,
  runtimeInstanceAccountCutMatches,
  subscriptionQuotaExhaustionScope,
  type RuntimeInstanceAccountCut,
  type RuntimeSubscriptionQuotaV1,
} from "@harness-anything/kernel";
import { writeFileDurably } from "../../../storage/src/durable-file.ts";
import { credentialPort } from "./agent-runtime-credential-port.ts";
import type { FlatRuntimeInstanceConfig, LegacyRuntimeInstanceConfig } from "./agent-runtime-instance-config.ts";
import {
  available,
  isRuntimeInstanceRecord,
  needsRuntimeInstanceNormalization,
  normalizeModels,
  requireBoolean,
  requiredRuntimeInstanceText,
  runtimeInstanceConfig,
  runtimeInstanceError,
  runtimeInstanceId,
  selectRuntimeEffort,
  selectRuntimeFast,
  selectRuntimeModel,
  unavailable,
} from "./agent-runtime-instance-config.ts";
import {
  definitionSnapshot,
  ensureSharedAuthFile,
  formatRuntimeInstanceListSummary,
  formatRuntimeInstanceShowSummary,
  installationEntryMatches,
  migrateLegacyInstallationIdentities,
  missingInstallationHint,
  providerAuthFile,
  providerConfigDirectory,
  publicConfig,
  readRecordedInstallationsFile,
  requireWitnessedInstallation,
  runtimeBaseUrl,
  runtimeInstanceKindConfig,
  sharedProviderDirectory,
  deepseekHarnessAcpModelOption,
  deepseekHarnessApiKeyEnvironment,
  withoutHostPaths,
  writeDeepseekHarnessPatch,
  writeCodexConfig,
  writeZcodeConfig,
} from "./agent-runtime-instance-storage.ts";
import type {
  PreparedRuntimeAuthCommand,
  PreparedRuntimeLaunch,
  RecordedRuntimeInstallation,
  RuntimeAuthReadiness,
  RuntimeInstallationIdentity,
  RuntimeInstallationWitness,
  RuntimeInstanceConfig,
  RuntimeInstanceKind,
  RuntimeInstanceSummary,
  RuntimeLaunchRequest,
} from "./agent-runtime-instance-types.ts";
import { runtimeProviderConfig } from "./agent-runtime-instance-types.ts";
import {
  credentialHint,
  credentialUnavailableHint,
  isolatedEnvironment,
  launchArgs,
  launchEnvironment,
  providerSubscriptionReadiness,
  resolveLinkedWorktreeGitRoots,
} from "./agent-runtime-launch-config.ts";
import {
  resolveRuntimeMcpPolicy,
  runtimeMcpPolicy,
  runtimePermissionMode,
  runtimeSupportsMcpPolicy,
  type RuntimeIsolationState,
} from "../runtime-engine/runtime-permissions.ts";
import { applyGithubLaunchCredential } from "./runtime-github-credentials.ts";
import {
  runtimeAuthArgs,
  runtimeEffortField,
  runtimeEffortRidesProviderConfig,
  runtimeKindForId,
  runtimeKindIds,
  supportsRuntimeSubscriptionMultiAccountIsolation,
} from "../runtime-engine/runtime-inventory.ts";
import { hostingCredentialReference } from "./runtime-hosting-credentials.ts";
import { runtimeVersionGate, runtimeWebSearchVersionGate } from "./runtime-version.ts";
import {
  readCodexManagedPolicyTexts,
  runtimeWebSearchGatewayProbeRequired,
  runtimeWebSearchModelGate,
  runtimeWebSearchPolicyConflict,
  verifyRuntimeWebSearchGateway,
} from "./agent-runtime-web-search.ts";
import { CloudDispatchRelay, relayPriceOf } from "./runtime/cloud-dispatch-relay.ts";
import {
  appendAgyAccountDirectories,
  createInFlightProbeDeduper,
  createRuntimeAuthWarmupCoordinator,
  createRuntimeInstanceAccountProbe,
  probeAccountModelCatalog,
  resolveRuntimeAccountProbeTarget,
  runtimeAuthProbeDedupKey,
} from "./runtime-instance-account-probe.ts";
import { subscriptionCredentialGeneration, type KeychainLookupRunner } from "./runtime-subscription-quota-probe.ts";
import {
  openRuntimeProviderHealthStore,
  type RuntimeProviderHealthStore,
} from "../runtime-engine/runtime-provider-health.ts";

/** Runtime session ids the spawner mints (`runtime_<24 hex>`). The per-run temp directory joins
 *  this id into a filesystem path that settlement recursively deletes, so the shape is pinned
 *  here: adopted dispatch-stream headers read the id back from disk, and the stream write
 *  boundary does not validate it. */
const runtimeTempSessionPattern = /^runtime_[0-9a-f]{24}$/u;

function requiredRuntimeSessionId(runtimeSessionId: string | undefined): string {
  if (!runtimeSessionId || !runtimeTempSessionPattern.test(runtimeSessionId))
    throw runtimeInstanceError(
      "invalid_runtime_session_id",
      "A per-run temp directory requires the spawner-minted runtime session id shape runtime_<24 hex>.",
    );
  return runtimeSessionId;
}

function runtimeTempDirectory(instancesRoot: string, instanceId: string, runtimeSessionId: string): string {
  return path.join(instancesRoot, instanceId, "tmp", requiredRuntimeSessionId(runtimeSessionId));
}

/** One entry the settled-session sweep could not reclaim; the daemon logs these and retries
 *  on its next start. */
export type RuntimeTempReclaimFailure = {
  readonly instanceId: string;
  readonly runtimeSessionId: string;
  readonly error: Error;
};

type RuntimeSubscriptionProbeResult = {
  readonly readiness: RuntimeAuthReadiness;
  readonly availableModels?: readonly string[];
  readonly modelCatalogReadiness?: RuntimeAuthReadiness;
};
type RuntimeAuthProbeSnapshot = {
  readonly witnessed: readonly RuntimeInstallationWitness[];
  readonly config: RuntimeInstanceConfig;
  readonly signal?: AbortSignal;
  readonly shareInFlight?: boolean;
};

export function openRuntimeInstanceStore(input: {
  readonly cloudRuntimeTargets?: import("@harness-anything/application/internal/commands/runtime-execution-target.ts").CloudRuntimeRegistration["instanceTargets"];
  readonly userRoot: string;
  readonly discover: () => readonly RuntimeInstallationWitness[];
  readonly refreshDiscovery?: () => Promise<readonly RuntimeInstallationWitness[]>;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly providerHealth?: RuntimeProviderHealthStore;
  readonly now?: () => string;
  readonly resolveCredential?: (reference: string) => Promise<string>;
  /**
   * Reads the operator's GitHub token for one launch. The daemon host supplies this (its own
   * `gh` login); a store opened without it injects no GitHub credential, so tests and embedded
   * stores never read the machine's login as a side effect of preparing a launch.
   */
  readonly resolveGithubToken?: (environment: NodeJS.ProcessEnv) => Promise<string | null>;
  readonly subscriptionReady?: (input: {
    readonly installation: RuntimeInstallationWitness;
    readonly env: NodeJS.ProcessEnv;
  }) => RuntimeAuthReadiness | Promise<RuntimeAuthReadiness>;
  /** Test/embedded seam for Codex's managed requirements. Production reads the host's
   *  administrator policy through the same default source Codex loads. */
  readonly managedPolicyTexts?: () => readonly string[] | Promise<readonly string[]>;
  /** Test/embedded seam for the one real gateway verification an opt-in search tier on a
   *  custom base URL needs. Production uses the process fetch. */
  readonly webSearchFetch?: typeof fetch;
  /** Test/embedded seam for read-only subscription quota HTTP probes. Production uses the process fetch. */
  readonly quotaFetch?: typeof fetch;
  /** Test/embedded seam for non-interactive macOS Keychain fallback lookups. */
  readonly quotaKeychainLookup?: KeychainLookupRunner;
  /** When true, mutations (create, login/logout completion, readiness-resetting updates) schedule a
   *  one-shot background readiness refresh for the affected enabled instance. Defaults to false. */
  readonly backgroundAuthWarmup?: boolean;
}) {
  const dispatchState = createRuntimeInstanceDispatchState();
  const platform = input.platform ?? process.platform,
    providerHealth = input.providerHealth ?? openRuntimeProviderHealthStore(input.userRoot),
    accountProbe = createRuntimeInstanceAccountProbe(platform),
    nowIso = input.now ?? (() => new Date().toISOString()),
    resolveCredential = input.resolveCredential ?? credentialPort(platform).resolve,
    // The operator environment is the daemon's own, never an instance state root: this is the
    // one place a launch reads a GitHub credential, and it reads the operator's own login.
    operatorEnvironment = input.env ?? process.env,
    resolveGithubToken = input.resolveGithubToken,
    managedPolicyTexts = input.managedPolicyTexts ?? (() => readCodexManagedPolicyTexts(platform)),
    webSearchFetch = input.webSearchFetch ?? fetch,
    quotaFetch = input.quotaFetch ?? fetch,
    quotaKeychainLookup = input.quotaKeychainLookup,
    target = path.join(input.userRoot, "runtime-instances.json"),
    installationsTarget = path.join(input.userRoot, "runtime-installations.json"),
    instancesRoot = path.join(input.userRoot, "runtime-instances"),
    readiness = new Map<string, RuntimeAuthReadiness | undefined>(),
    accountRevisions = new Map<string, number>(),
    activeAuthSessions = new Map<
      string,
      ReadonlyArray<{ readonly sessionKey: string; readonly cut: RuntimeInstanceAccountCut }>
    >(),
    probeSequences = new Map<string, number>(),
    committedProbeSequences = new Map<string, number>(),
    authDeduper = createInFlightProbeDeduper<RuntimeSubscriptionProbeResult>(),
    refreshDeduper = createInFlightProbeDeduper<{
      readonly readiness: RuntimeAuthReadiness;
      readonly modelCatalogReadiness: RuntimeAuthReadiness;
    }>(),
    isAuthUnchecked = (instanceId: string): boolean => {
      const state = readiness.get(instanceId);
      return state === undefined || state.code === "runtime_auth_not_checked";
    },
    shouldWarmConfig = (config: RuntimeInstanceConfig): boolean =>
      config.enabled &&
      !(input.cloudRuntimeTargets && Object.hasOwn(input.cloudRuntimeTargets, config.instanceId)) &&
      isAuthUnchecked(config.instanceId) &&
      !hasActiveAuthSession(config.instanceId),
    authWarmup = createRuntimeAuthWarmupCoordinator<RuntimeInstanceConfig, RuntimeInstallationWitness>({
      enabled: input.backgroundAuthWarmup === true,
      selectCandidates: () => read().filter(shouldWarmConfig),
      readTarget: (instanceId) => readOne(instanceId),
      shouldWarm: shouldWarmConfig,
      resolveBatchWitnessed: () => refreshInstallations(),
      resolveInstanceWitnessed: async (config) => {
        const cached = input.discover();
        return findInstallation(config, cached) ? cached : refreshInstallations();
      },
      refreshOne: (config, witnessed, signal) => refreshAccount(config.instanceId, { witnessed, config }, signal),
      onWarmFailure: (config, code, message) => {
        if (readOne(config.instanceId) && isAuthUnchecked(config.instanceId))
          rememberAuthReadiness(config.instanceId, unavailable(code, message));
      },
    });
  let cachedInstances: readonly RuntimeInstanceConfig[] | null = null,
    recordedInstallationsCache: readonly RecordedRuntimeInstallation[] | null = null,
    recordedInstallationsRead = false;
  function buildCreate(
    candidate: RuntimeInstanceConfig | LegacyRuntimeInstanceConfig | FlatRuntimeInstanceConfig,
  ): RuntimeInstanceConfig {
    const witnessed = input.discover(),
      installationId = resolveRuntimeInstallation(candidate.kindId, candidate.installationId, witnessed),
      config = runtimeInstanceConfig(
        {
          ...candidate,
          installationId,
          installationIdentity: "path-entry/v1",
        } as RuntimeInstanceConfig,
        platform,
      ),
      instances = read();
    if (instances.some(({ instanceId }) => instanceId === config.instanceId))
      throw runtimeInstanceError("runtime_instance_exists", `Runtime instance ${config.instanceId} already exists.`);
    ensureOperatorInstanceSlot(config, instances);
    const installation = witnessed.find(({ installationId: witnessedId }) => witnessedId === config.installationId);
    if (!installation || installation.kindId !== config.kindId)
      throw runtimeInstanceError(
        "runtime_installation_not_found",
        `Runtime installation ${config.installationId} is not currently witnessed for ${config.kindId}.`,
      );
    return config;
  }
  function ensureOperatorInstanceSlot(
    config: RuntimeInstanceConfig,
    instances: readonly RuntimeInstanceConfig[],
  ): void {
    const candidateInstances = instances.some(({ instanceId }) => instanceId === config.instanceId)
      ? instances
      : [...instances, config];
    const conflict = findRuntimeOperatorSubscriptionConflict(candidateInstances);
    if (conflict)
      throw runtimeInstanceError(
        "runtime_operator_instance_exists",
        `Installation ${conflict.installationId} already has enabled operator-credential subscription instances: ${conflict.existingInstanceId}, ${conflict.conflictingInstanceId}.`,
      );
  }
  function accountRevision(instanceId: string): number {
    return accountRevisions.get(instanceId) ?? 0;
  }
  function bumpAccountRevision(instanceId: string): void {
    accountRevisions.set(instanceId, accountRevision(instanceId) + 1);
    committedProbeSequences.set(instanceId, 0);
  }
  function nextProbeSequence(instanceId: string): number {
    const next = (probeSequences.get(instanceId) ?? 0) + 1;
    probeSequences.set(instanceId, next);
    return next;
  }
  function hasActiveAuthSession(instanceId: string): boolean {
    const current = readOne(instanceId);
    return (
      current !== null &&
      (activeAuthSessions.get(instanceId) ?? []).some((entry) =>
        runtimeInstanceAccountCutMatches(current, entry.cut, accountRevision(instanceId)),
      )
    );
  }
  function rejectActiveAuthSession(instanceId: string): void {
    const id = runtimeInstanceId(instanceId);
    if (hasActiveAuthSession(id))
      throw runtimeInstanceError(
        "runtime_auth_in_progress",
        "Provider-native authentication is already running in this instance terminal.",
      );
  }
  function beginAuthSession(
    instanceId: string,
    sessionKey: string,
    expectedCut?: RuntimeInstanceAccountCut,
    action: "login" | "logout" = "login",
  ): RuntimeInstanceAccountCut | null {
    const id = runtimeInstanceId(instanceId);
    const current = readOne(id);
    if (!current) return null;
    const active = activeAuthSessions.get(id) ?? [];
    const existing = active.find((entry) => entry.sessionKey === sessionKey);
    if (existing) return existing.cut;
    if (expectedCut !== undefined && !runtimeInstanceAccountCutMatches(current, expectedCut, accountRevision(id))) {
      return null;
    }
    bumpAccountRevision(id);
    const sessionCut = accountCut(current);
    activeAuthSessions.set(id, [...active, { sessionKey, cut: sessionCut }]);
    rememberAuthReadiness(
      id,
      unavailable("runtime_auth_in_progress", `Provider-native ${action} is running in this instance terminal.`),
    );
    return sessionCut;
  }
  function completeAuthSession(
    instanceId: string,
    sessionKey: string,
    _action: "login" | "logout",
    exitCode: number,
    expectedCut?: RuntimeInstanceAccountCut,
  ): void {
    const id = runtimeInstanceId(instanceId);
    const active = activeAuthSessions.get(id);
    const recordedEntry = active?.find((entry) => entry.sessionKey === sessionKey);
    if (active) {
      activeAuthSessions.set(
        id,
        active.filter((entry) => entry.sessionKey !== sessionKey),
      );
    }
    const current = readOne(id);
    const cutToVerify = expectedCut ?? recordedEntry?.cut;
    if (!current) return;
    if (cutToVerify !== undefined && !runtimeInstanceAccountCutMatches(current, cutToVerify, accountRevision(id))) {
      return;
    }
    bumpAccountRevision(id);
    if (exitCode === 0) {
      if (current.quota !== undefined || current.quotaAccountFingerprint !== undefined) {
        const cleared = runtimeInstanceConfig(
          { ...current, quota: undefined, quotaAccountFingerprint: undefined },
          platform,
        );
        persist(read().map((entry) => (entry.instanceId === id ? cleared : entry)));
      }
      readiness.set(id, undefined);
      providerHealth.clear(id);
      if (current.enabled && !hasActiveAuthSession(id)) authWarmup.scheduleInstance(id);
    } else if (readiness.get(id)?.code === "runtime_auth_in_progress" && !hasActiveAuthSession(id)) {
      readiness.set(id, undefined);
      if (current.enabled) authWarmup.scheduleInstance(id);
    }
  }
  function currentProbeCommit(
    cut: RuntimeInstanceAccountCut,
    probeSeq: number,
    expectedCredentialGeneration?: string,
    resolvedGithubToken?: string | null,
  ): RuntimeInstanceConfig {
    const current = currentAccountForCut(cut);
    if (hasActiveAuthSession(cut.instanceId))
      throw runtimeInstanceError(
        "runtime_instance_probe_stale",
        `Runtime instance ${cut.instanceId} is running a provider-native authentication session.`,
      );
    if ((committedProbeSequences.get(cut.instanceId) ?? 0) > probeSeq)
      throw runtimeInstanceError(
        "runtime_instance_probe_stale",
        `Runtime instance ${cut.instanceId} completed a newer account probe before this response arrived.`,
      );
    if (
      expectedCredentialGeneration !== undefined &&
      subscriptionCredentialGeneration(current.kindId, authEnvironment(current), resolvedGithubToken) !==
        expectedCredentialGeneration
    )
      throw runtimeInstanceError(
        "runtime_instance_probe_stale",
        `Runtime instance ${cut.instanceId} credentials changed while its account probe was running.`,
      );
    return current;
  }
  function markProbeCommitted(instanceId: string, probeSeq: number): void {
    committedProbeSequences.set(instanceId, Math.max(committedProbeSequences.get(instanceId) ?? 0, probeSeq));
  }
  function accountCut(config: RuntimeInstanceConfig): RuntimeInstanceAccountCut {
    return {
      instanceId: config.instanceId,
      installationId: config.installationId,
      credentialSource: config.credentialSource,
      authMode: config.auth.mode,
      ...(config.auth.mode === "api-key" ? { credentialRef: config.auth.credentialRef } : {}),
      revision: accountRevision(config.instanceId),
    };
  }
  function currentAccountForCut(cut: RuntimeInstanceAccountCut): RuntimeInstanceConfig {
    const current = readOne(cut.instanceId);
    if (!current || !runtimeInstanceAccountCutMatches(current, cut, accountRevision(cut.instanceId)))
      throw runtimeInstanceError(
        "runtime_instance_probe_stale",
        `Runtime instance ${cut.instanceId} changed while its account operation was running.`,
      );
    return current;
  }
  function accountIdentityChanged(before: RuntimeInstanceConfig, after: RuntimeInstanceConfig): boolean {
    return (
      before.installationId !== after.installationId ||
      before.credentialSource !== after.credentialSource ||
      before.auth.mode !== after.auth.mode ||
      (before.auth.mode === "api-key" &&
        after.auth.mode === "api-key" &&
        before.auth.credentialRef !== after.auth.credentialRef)
    );
  }
  function clearAccountState(config: RuntimeInstanceConfig): void {
    readiness.delete(config.instanceId);
    providerHealth.clear(config.instanceId);
  }
  function detachInstanceCredential(config: RuntimeInstanceConfig): void {
    const authFile = providerAuthFile(config.kindId);
    if (!authFile) return;
    const home = path.join(instancesRoot, config.instanceId, "home"),
      authPath = path.join(providerConfigDirectory(home, config.kindId), authFile);
    /* Removing only the instance-local path cannot mutate the operator source, including when
     * the path is a symlink created by ensureSharedAuthFile. */
    let destination: string;
    for (const suffix of authFile.endsWith(".db") ? ["", "-wal", "-shm"] : [""]) {
      destination = `${authPath}${suffix}`;
      /* @gate-identity state-store/runtime-instance.store */ rmSync(destination, { force: true });
    }
  }
  function isAgyAccountConfig(config: RuntimeInstanceConfig): boolean {
    return config.kindId === "agy" || runtimeKindForId(config.kindId).executable.credentialCommand === "agy";
  }
  function accountProbeTarget(
    config: RuntimeInstanceConfig,
    witnessed: readonly RuntimeInstallationWitness[],
  ): { readonly kindId: RuntimeInstanceKind; readonly installation: RuntimeInstallationWitness } {
    return resolveRuntimeAccountProbeTarget(config, witnessed);
  }
  async function currentAccountProbeTarget(
    config: RuntimeInstanceConfig,
    witnessed: readonly RuntimeInstallationWitness[],
  ): Promise<{ readonly kindId: RuntimeInstanceKind; readonly installation: RuntimeInstallationWitness }> {
    try {
      return accountProbeTarget(config, witnessed);
    } catch (error) {
      if (input.refreshDiscovery === undefined) throw error;
      consumeKnownError(error);
      return accountProbeTarget(config, await refreshInstallations());
    }
  }
  function persistAvailableModels(
    config: RuntimeInstanceConfig,
    models: readonly string[] | undefined,
    cut: RuntimeInstanceAccountCut,
  ): RuntimeInstanceConfig {
    const current = currentAccountForCut(cut);
    if (current.auth.mode !== "subscription")
      throw runtimeInstanceError(
        "runtime_instance_probe_stale",
        `Runtime instance ${config.instanceId} changed to a non-subscription account while its model probe was running.`,
      );
    const availableModels = models === undefined ? undefined : normalizeModels(models);
    if (
      current.availableModels === availableModels ||
      (current.availableModels !== undefined &&
        availableModels !== undefined &&
        current.availableModels.length === availableModels.length &&
        current.availableModels.every((model, index) => model === availableModels[index]))
    )
      return current;
    const updated = runtimeInstanceConfig({ ...current, availableModels }, platform);
    persist(read().map((entry) => (entry.instanceId === current.instanceId ? updated : entry)));
    return updated;
  }
  function persistQuota(
    config: RuntimeInstanceConfig,
    quota: RuntimeSubscriptionQuotaV1 | undefined,
    cut: RuntimeInstanceAccountCut,
    accountFingerprint?: string,
  ): RuntimeInstanceConfig {
    const current = currentAccountForCut(cut);
    if (current.auth.mode !== "subscription")
      throw runtimeInstanceError(
        "runtime_instance_probe_stale",
        `Runtime instance ${config.instanceId} changed to a non-subscription account while its quota probe was running.`,
      );
    const nextFingerprint = quota === undefined ? undefined : accountFingerprint;
    if (JSON.stringify(current.quota) === JSON.stringify(quota) && current.quotaAccountFingerprint === nextFingerprint)
      return current;
    const updated = runtimeInstanceConfig({ ...current, quota, quotaAccountFingerprint: nextFingerprint }, platform);
    persist(read().map((entry) => (entry.instanceId === current.instanceId ? updated : entry)));
    return updated;
  }
  function commitCreate(config: RuntimeInstanceConfig): RuntimeInstanceConfig {
    if (config.isolationState === "enforced") ensureStateRoot(config);
    if (!accountRevisions.has(config.instanceId)) accountRevisions.set(config.instanceId, 0);
    persist([...read(), config]);
    if (config.enabled) authWarmup.scheduleInstance(config.instanceId);
    return config;
  }
  function create(
    candidate: RuntimeInstanceConfig | LegacyRuntimeInstanceConfig | FlatRuntimeInstanceConfig,
  ): RuntimeInstanceConfig {
    const config = buildCreate(candidate);
    // A custom gateway can only be admitted by the command write path, which performs the
    // one real verification before this commit. The direct builder stays closed so no
    // in-process caller can turn on an unverified tier by skipping that step.
    if (runtimeWebSearchGatewayProbeRequired(config))
      throw runtimeInstanceError(
        "runtime_web_search_gateway_unverified",
        [
          `Runtime instance ${config.instanceId} requests webSearch on a custom gateway, which is verified once `,
          `by the update command. Create it with webSearch=disabled, then run ` +
            `\`ha runtime instance update ${config.instanceId} --web-search live\`.`,
        ].join(""),
      );
    return commitCreate(config);
  }
  /** The one write-boundary verification for an opt-in tier on a custom base URL. */
  async function assertGatewaySearchVerified(config: RuntimeInstanceConfig): Promise<void> {
    if (!runtimeWebSearchGatewayProbeRequired(config)) return;
    if (config.auth.mode !== "api-key")
      throw runtimeInstanceError(
        "runtime_web_search_gateway_unverified",
        [
          `Native web search on ${config.instanceId}'s custom gateway is verified with the instance's API key; `,
          "this instance uses subscription authentication. Recreate it with api-key authentication or set webSearch=disabled.",
        ].join(""),
      );
    const provider = runtimeProviderConfig(config);
    await verifyRuntimeWebSearchGateway(
      {
        baseUrl: provider.baseUrl!,
        model: selectRuntimeModel(config),
        credentialRef: config.auth.credentialRef,
        ...(provider.credentialHeader === undefined ? {} : { credentialHeader: provider.credentialHeader }),
        ...(provider.httpHeaders === undefined ? {} : { httpHeaders: provider.httpHeaders }),
        ...(provider.wireApi === undefined ? {} : { wireApi: provider.wireApi }),
      },
      resolveCredential,
      webSearchFetch,
    );
  }
  function resolveRuntimeInstallation(
    kindId: RuntimeInstanceKind,
    requested: string | undefined,
    witnessed: readonly RuntimeInstallationWitness[],
  ): string {
    if (requested !== undefined) return requiredRuntimeInstanceText(requested, "installationId");
    const candidates = witnessed.filter((installation) => installation.kindId === kindId);
    if (candidates.length === 1) return candidates[0]!.installationId;
    if (candidates.length === 0)
      throw runtimeInstanceError(
        "runtime_installation_not_found",
        `No witnessed ${kindId} installation is currently available.`,
      );
    throw runtimeInstanceError(
      "runtime_installation_ambiguous",
      [
        "Multiple witnessed ",
        `${kindId}`,
        " installations are available; specify --installation with one of: ",
        `${candidates.map(({ installationId, version }) => `${installationId} (${version})`).join(", ")}`,
        ".",
      ].join(""),
    );
  }
  function readOne(
    instanceId: string,
    witnessed?: readonly RuntimeInstallationWitness[],
  ): RuntimeInstanceConfig | null {
    return read(witnessed).find((config) => config.instanceId === runtimeInstanceId(instanceId)) ?? null;
  }
  function remove(instanceId: string): RuntimeInstanceConfig {
    const id = runtimeInstanceId(instanceId),
      instances = read(),
      config = instances.find((entry) => entry.instanceId === id);
    if (!config) throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${id} does not exist.`);
    persist(instances.filter((entry) => entry.instanceId !== id));
    activeAuthSessions.set(id, []);
    bumpAccountRevision(id);
    clearAccountState(config);
    /* @gate-identity state-store/runtime-instance.store */ rmSync(path.join(instancesRoot, id), {
      recursive: true,
      force: true,
    });
    return config;
  }
  const resolveCopilotToken = async (kindId: RuntimeInstanceKind): Promise<string | null | undefined> => {
    if (kindId !== "copilot" || !resolveGithubToken) return undefined;
    return resolveGithubToken(operatorEnvironment).then(
      (token) => token,
      () => null,
    );
  };
  const probeDedupKey = (
    config: RuntimeInstanceConfig,
    installation: RuntimeInstallationWitness | undefined,
    startCredentialGen?: string,
  ): string =>
    runtimeAuthProbeDedupKey(accountCut(config), config, installation, runtimeBaseUrl(config), startCredentialGen);
  function authStatus(instanceId: string, snapshot?: RuntimeAuthProbeSnapshot): Promise<RuntimeAuthReadiness>;
  function authStatus(
    instanceId: string,
    snapshot: RuntimeAuthProbeSnapshot,
    observation: true,
  ): Promise<RuntimeSubscriptionProbeResult>;
  async function authStatus(
    instanceId: string,
    snapshot?: RuntimeAuthProbeSnapshot,
    observation = false,
  ): Promise<RuntimeAuthReadiness | RuntimeSubscriptionProbeResult> {
    const observed = (state: RuntimeAuthReadiness, result?: RuntimeSubscriptionProbeResult) =>
      observation ? { ...result, readiness: state } : state;
    const witnessed = snapshot?.witnessed ?? (await refreshInstallations()),
      config = snapshot?.config ?? readOne(instanceId, witnessed);
    if (!config)
      throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
    if (hasActiveAuthSession(config.instanceId))
      return observed(
        unavailable("runtime_auth_in_progress", "Provider-native authentication is running in this instance terminal."),
      );
    const cut = accountCut(config),
      installation = witnessed.find(
        (entry) => entry.installationId === config.installationId && entry.kindId === config.kindId,
      );
    if (!installation)
      return observed(
        rememberAuthReadiness(
          config.instanceId,
          unavailable("runtime_installation_not_found", missingInstallationHint(config, witnessed)),
        ),
      );
    // The provider's own version floor outranks authentication: a build that cannot honor
    // this kind's launch contract is not "ready with a valid login", and reporting it as
    // ready is what let a dispatch spend a spawn on it.
    const versionRefusal = runtimeVersionGate(installation.kindId, installation.version);
    if (versionRefusal)
      return observed(rememberAuthReadiness(config.instanceId, unavailable(versionRefusal.code, versionRefusal.hint)));
    const webSearchRefusal = runtimeWebSearchVersionGate(config, installation.version);
    if (webSearchRefusal)
      return observed(
        rememberAuthReadiness(config.instanceId, unavailable(webSearchRefusal.code, webSearchRefusal.hint)),
      );
    const modelSearchRefusal = runtimeWebSearchModelGate(config, config.defaultModel, installation);
    if (modelSearchRefusal)
      return observed(
        rememberAuthReadiness(config.instanceId, unavailable(modelSearchRefusal.code, modelSearchRefusal.hint)),
      );
    const policyRefusal = await runtimeWebSearchPolicyConflict(config, managedPolicyTexts);
    currentAccountForCut(cut);
    if (policyRefusal)
      return observed(rememberAuthReadiness(config.instanceId, unavailable(policyRefusal.code, policyRefusal.hint)));
    if (config.isolationState === "enforced") ensureStateRoot(config);
    const env = authEnvironment(config);
    if (config.auth.mode === "subscription") {
      const startGithubToken = await resolveCopilotToken(config.kindId);
      currentAccountForCut(cut);
      const startCredentialGen = subscriptionCredentialGeneration(config.kindId, env, startGithubToken);
      const result = await authDeduper(
        config.instanceId,
        probeDedupKey(config, installation, startCredentialGen),
        snapshot?.signal,
        async (sharedSignal) => {
          const probeSeq = nextProbeSequence(config.instanceId),
            probeTarget =
              !input.subscriptionReady && isAgyAccountConfig(config)
                ? await currentAccountProbeTarget(config, witnessed)
                : undefined,
            quotaExecutablePath = probeTarget?.installation.executablePath ?? installation.executablePath;
          let accountFingerprint: string | undefined;
          const quotaProbeInput = {
            kindId: config.kindId,
            credentialSource: config.credentialSource,
            ...(quotaExecutablePath ? { executablePath: quotaExecutablePath } : {}),
            env,
            hasCustomProviderBaseUrl: runtimeBaseUrl(config) !== undefined,
            signal: sharedSignal,
            now: nowIso,
            fetchImpl: quotaFetch,
            ...(quotaKeychainLookup ? { runKeychainLookup: quotaKeychainLookup } : {}),
            ...(resolveGithubToken ? { resolveGithubToken: async () => startGithubToken ?? null } : {}),
            onCredentialFingerprint: (fingerprint: string) => {
              accountFingerprint = fingerprint;
            },
          };
          const accountChanged = (latest: RuntimeInstanceConfig): boolean =>
            accountFingerprint !== undefined &&
            latest.quotaAccountFingerprint !== accountFingerprint &&
            (accountFingerprint.startsWith("credential:") ||
              latest.quotaAccountFingerprint?.startsWith("credential:") === true ||
              latest.quotaAccountFingerprint?.startsWith("account:") === true);
          const applyQuotaObservation = (latest: RuntimeInstanceConfig, quota: RuntimeSubscriptionQuotaV1): void => {
            const observedNow = nowIso();
            const changed = accountChanged(latest);
            const previousQuota = changed ? undefined : latest.quota;
            const effectiveQuota = mergeSubscriptionQuotaObservation(previousQuota, quota, observedNow);
            markProbeCommitted(latest.instanceId, probeSeq);
            persistQuota(latest, effectiveQuota, cut, accountFingerprint ?? latest.quotaAccountFingerprint);
            const exhausted = findExhaustedSubscriptionQuotaWindow(effectiveQuota, observedNow, {
              models: latest.models,
            });
            if (exhausted) {
              const exhaustionScope = subscriptionQuotaExhaustionScope(effectiveQuota, exhausted.window, latest.models);
              providerHealth.recordQuotaExhausted({
                instanceId: latest.instanceId,
                occurredAt: observedNow,
                resetAt: exhausted.resetAt,
                scope: exhaustionScope.scope,
                ...(exhaustionScope.models ? { models: exhaustionScope.models } : {}),
              });
            } else if (
              changed ||
              hasRecoveredSubscriptionQuota(effectiveQuota, observedNow, {
                models: latest.models,
                previousQuota,
              })
            ) {
              providerHealth.clearQuotaExhausted(latest.instanceId, observedNow);
            }
          };
          // Read-only subscription readiness and quota probe: never falls through to active inference
          // (`codex exec`) and never overwrites a ready login status with `runtime_quota_unavailable`
          // when read-only quota endpoints are unavailable or rate-limited.
          let probed = await probeSubscription(
            installation,
            env,
            config.isolationState,
            config,
            witnessed,
            true,
            sharedSignal,
          );
          const abortedByCaller = (): boolean =>
            sharedSignal.aborted &&
            !(
              typeof sharedSignal.reason === "object" &&
              sharedSignal.reason !== null &&
              "name" in sharedSignal.reason &&
              sharedSignal.reason.name === "TimeoutError"
            );
          let current = currentProbeCommit(cut, probeSeq, startCredentialGen, await resolveCopilotToken(config.kindId));
          if (abortedByCaller()) return probed;
          if (probed.modelCatalogReadiness || probed.availableModels?.length) {
            markProbeCommitted(config.instanceId, probeSeq);
            persistAvailableModels(config, probed.availableModels, cut);
          }
          if (probed.readiness.status === "ready" && !input.subscriptionReady) {
            let quota: RuntimeSubscriptionQuotaV1 | null = null;
            try {
              quota = await accountProbe.probeQuota(quotaProbeInput);
            } catch (error) {
              if (error instanceof Error && "code" in error && error.code === "runtime_instance_probe_stale")
                throw error;
              consumeKnownError(error);
            }
            if (abortedByCaller()) return probed;
            current = currentProbeCommit(cut, probeSeq, startCredentialGen, await resolveCopilotToken(config.kindId));
            if (quota !== null) {
              applyQuotaObservation(current, quota);
              if (config.kindId === "codex" || config.kindId === "codex-acp") {
                probed = { ...probed, readiness: available("provider") };
              }
            } else if (accountChanged(current)) {
              persistQuota(current, undefined, cut);
              providerHealth.clearQuotaExhausted(current.instanceId, nowIso());
            }
          }
          if (abortedByCaller()) return probed;
          markProbeCommitted(current.instanceId, probeSeq);
          return { ...probed, readiness: rememberAuthReadiness(current.instanceId, probed.readiness) };
        },
        snapshot?.shareInFlight === true,
      );
      return observation ? result : result.readiness;
    }
    const credentialRef = config.auth.credentialRef;
    const credentialResult = await authDeduper(
      config.instanceId,
      probeDedupKey(config, installation),
      snapshot?.signal,
      async () => {
        let state: RuntimeAuthReadiness;
        try {
          const secret = await resolveCredential(credentialRef);
          state = secret ? available() : unavailable("runtime_credential_unavailable", credentialUnavailableHint);
        } catch (error) {
          consumeKnownError(error);
          state = unavailable("runtime_credential_unavailable", credentialHint(error));
        }
        const current = currentAccountForCut(cut);
        return { readiness: rememberAuthReadiness(current.instanceId, state) };
      },
      snapshot?.shareInFlight === true,
    );
    return observation ? credentialResult : credentialResult.readiness;
  }
  async function refreshAccount(
    instanceId: string,
    snapshot?: { readonly witnessed: readonly RuntimeInstallationWitness[]; readonly config: RuntimeInstanceConfig },
    signal?: AbortSignal,
  ): Promise<{ readonly readiness: RuntimeAuthReadiness; readonly modelCatalogReadiness: RuntimeAuthReadiness }> {
    const witnessed = snapshot?.witnessed ?? (await refreshInstallations()),
      config = snapshot?.config ?? readOne(instanceId, witnessed);
    if (!config)
      throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
    const cut = accountCut(config),
      installation = findInstallation(config, witnessed),
      env = authEnvironment(config),
      startCredentialGen =
        config.auth.mode === "subscription"
          ? subscriptionCredentialGeneration(config.kindId, env, await resolveCopilotToken(config.kindId))
          : undefined;
    return refreshDeduper(
      config.instanceId,
      probeDedupKey(config, installation, startCredentialGen),
      signal,
      async (sharedSignal) => {
        const observation = await authStatus(
            instanceId,
            { witnessed, config, signal: sharedSignal, shareInFlight: true },
            true,
          ),
          status = observation.readiness;
        currentAccountForCut(cut);
        if (observation.modelCatalogReadiness)
          return { readiness: status, modelCatalogReadiness: observation.modelCatalogReadiness };
        if (status.status !== "ready" || config.auth.mode !== "subscription")
          return {
            readiness: status,
            modelCatalogReadiness: unavailable(
              "runtime_model_catalog_not_probed",
              "Account models were not probed because subscription authentication is unavailable.",
            ),
          };
        if (isAgyAccountConfig(config)) return { readiness: status, modelCatalogReadiness: available("provider") };
        const declaration = runtimeKindForId(config.kindId);
        if (declaration.auth.accountModelProbe === undefined) {
          persistAvailableModels(config, undefined, cut);
          return {
            readiness: status,
            modelCatalogReadiness: unavailable(
              "runtime_model_catalog_unsupported",
              `${declaration.displayName} does not declare a verified account model catalog. Configured models are not an account entitlement observation.`,
            ),
          };
        }
        const outcome = await probeAccountCatalog(config, installation!, authEnvironment(config), status, sharedSignal);
        const current = currentAccountForCut(cut);
        persistAvailableModels(config, outcome.availableModels, cut);
        return {
          readiness: rememberAuthReadiness(current.instanceId, outcome.readiness),
          modelCatalogReadiness: outcome.modelCatalogReadiness!,
        };
      },
    );
  }
  function probeAccountCatalog(
    config: RuntimeInstanceConfig,
    installation: RuntimeInstallationWitness,
    env: NodeJS.ProcessEnv,
    status: RuntimeAuthReadiness,
    signal?: AbortSignal,
  ): Promise<RuntimeSubscriptionProbeResult> {
    return probeAccountModelCatalog(accountProbe, config, installation, env, status, signal);
  }
  async function ensureAuthInstallations(instanceId: string): Promise<void> {
    const config = readOne(instanceId);
    if (!config || config.auth.mode !== "subscription") return;
    const cached = input.discover();
    if (!findInstallation(config, cached)) {
      await refreshInstallations();
      return;
    }
    const credentialCommand = runtimeKindForId(config.kindId).executable.credentialCommand;
    if (
      credentialCommand &&
      !cached.some((entry) => runtimeKindForId(entry.kindId).executable.command === credentialCommand)
    ) {
      await refreshInstallations();
    }
  }
  function prepareAuthCommand(instanceId: string, action: "login" | "logout"): PreparedRuntimeAuthCommand {
    const config = readOne(instanceId);
    if (!config)
      throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
    if (config.auth.mode !== "subscription")
      throw runtimeInstanceError(
        "runtime_auth_mode_mismatch",
        "Provider-native sign-in is available only for subscription instances.",
      );
    if (
      config.credentialSource === "instance" &&
      !supportsRuntimeSubscriptionMultiAccountIsolation(config.kindId, platform)
    )
      throw runtimeInstanceError(
        "runtime_instance_isolation_unsupported",
        `Independent subscription credentials are not supported for ${config.kindId} on ${platform}.`,
      );
    if (isAgyAccountConfig(config) && action === "logout")
      throw runtimeInstanceError(
        "runtime_auth_unsupported",
        "AGY currently supports instance login, but does not declare a sign-out command.",
      );
    const witnessed = input.discover(),
      installation = witnessed.find(
        (entry) => entry.installationId === config.installationId && entry.kindId === config.kindId,
      );
    if (!installation)
      throw runtimeInstanceError("runtime_installation_not_found", missingInstallationHint(config, witnessed));
    if (config.isolationState === "enforced") ensureStateRoot(config);
    else
      /* @gate-identity state-store/runtime-instance.store */ mkdirSync(path.join(instancesRoot, config.instanceId), {
        recursive: true,
        mode: 0o700,
      });
    const cut = accountCut(config);
    const credentialInstallation = accountProbeTarget(config, witnessed).installation,
      authEnv = authEnvironment(config),
      args = [...runtimeAuthArgs(config.kindId, action)];
    if (isAgyAccountConfig(config)) appendAgyAccountDirectories("agy", authEnv, args);
    return {
      instanceId: config.instanceId,
      name: config.name,
      executablePath: credentialInstallation.executablePath,
      args,
      env: authEnv,
      cwd: path.join(instancesRoot, config.instanceId),
      accountCut: cut,
    };
  }
  async function prepareLaunch(instanceId: string, request: RuntimeLaunchRequest): Promise<PreparedRuntimeLaunch> {
    const config = readOne(instanceId);
    if (!config)
      throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
    // The launch may await discovery, policy checks, credential resolution, or a provider
    // probe. Keep the account generation captured before the first such await so a rebind or
    // delete/recreate cannot publish readiness or admit the old account's prepared launch.
    const launchCut = accountCut(config),
      rememberLaunchReadiness = (state: RuntimeAuthReadiness): RuntimeAuthReadiness => {
        const current = currentAccountForCut(launchCut);
        return rememberAuthReadiness(current.instanceId, state);
      };
    if (!config.enabled)
      throw runtimeInstanceError(
        "runtime_instance_disabled",
        `Runtime instance ${instanceId} is disabled; run ha runtime instance update ${instanceId} --enable.`,
      );
    const model = selectRuntimeModel(config, request.model),
      effort = selectRuntimeEffort(config, request.effort),
      fast = selectRuntimeFast(config, request.fast),
      permissionMode = runtimePermissionMode(request.permissionMode ?? config.permissionMode, config.kindId),
      mcpPolicy = resolveRuntimeMcpPolicy({
        kindId: config.kindId,
        dispatchMcpPolicy: request.mcpPolicy,
        instanceMcpPolicy: config.mcpPolicy,
      });
    const cloud =
      input.cloudRuntimeTargets && Object.hasOwn(input.cloudRuntimeTargets, instanceId)
        ? input.cloudRuntimeTargets[instanceId]
        : undefined;
    if (cloud) {
      const versionRefusal = runtimeVersionGate(config.kindId, cloud.version);
      if (versionRefusal) throw runtimeInstanceError(versionRefusal.code, versionRefusal.hint);
      const installation: RuntimeInstallationWitness = {
        installationId: config.installationId,
        kindId: config.kindId,
        executablePath: "",
        version: cloud.version,
        observedAt: nowIso(),
      };
      return {
        definition: definitionSnapshot(config, model, effort, fast, mcpPolicy),
        installation,
        protocolFamily: runtimeKindForId(config.kindId).protocolFamily,
        executablePath: installation.executablePath,
        args: [],
        env: {},
        cwd: request.cwd,
        prompt: request.prompt,
        ...(permissionMode === undefined ? {} : { permissionMode }),
        ...(mcpPolicy === undefined ? {} : { mcpPolicy }),
      };
    }
    let witnessed = input.discover(),
      installation = findInstallation(config, witnessed);
    if (!installation || !installationEntryMatches(installation)) {
      witnessed = await refreshInstallations();
      installation = findInstallation(config, witnessed);
    }
    if (!installation) {
      const hint = missingInstallationHint(config, witnessed);
      rememberLaunchReadiness(unavailable("runtime_installation_not_found", hint));
      throw runtimeInstanceError("runtime_installation_not_found", hint);
    }
    // Refuse an unusable build before anything is read for it: no credential lookup, no
    // secret written into an isolated HOME, no spawn. The dispatch precheck and the probe
    // share this one comparison, so neither can report ready while the other refuses.
    const versionRefusal = runtimeVersionGate(installation.kindId, installation.version);
    if (versionRefusal) {
      rememberLaunchReadiness(unavailable(versionRefusal.code, versionRefusal.hint));
      throw runtimeInstanceError(versionRefusal.code, versionRefusal.hint);
    }
    const webSearchRefusal = runtimeWebSearchVersionGate(config, installation.version);
    if (webSearchRefusal) {
      rememberLaunchReadiness(unavailable(webSearchRefusal.code, webSearchRefusal.hint));
      throw runtimeInstanceError(webSearchRefusal.code, webSearchRefusal.hint);
    }
    const modelSearchRefusal = runtimeWebSearchModelGate(config, model, installation);
    if (modelSearchRefusal) {
      rememberLaunchReadiness(unavailable(modelSearchRefusal.code, modelSearchRefusal.hint));
      throw runtimeInstanceError(modelSearchRefusal.code, modelSearchRefusal.hint);
    }
    const policyRefusal = await runtimeWebSearchPolicyConflict(config, managedPolicyTexts);
    currentAccountForCut(launchCut);
    if (policyRefusal) {
      rememberLaunchReadiness(unavailable(policyRefusal.code, policyRefusal.hint));
      throw runtimeInstanceError(policyRefusal.code, policyRefusal.hint);
    }
    if (!path.isAbsolute(request.cwd) || !request.prompt)
      throw runtimeInstanceError("invalid_runtime_launch", "Runtime cwd must be absolute and prompt is required.");
    if (config.isolationState === "enforced") ensureStateRoot(config);
    const declaration = runtimeKindForId(config.kindId),
      protocolFamily = declaration.protocolFamily,
      launchTempDirectory =
        config.isolationState === "enforced" && request.runtimeSessionId !== undefined
          ? runtimeTempDirectory(instancesRoot, config.instanceId, request.runtimeSessionId)
          : null,
      env = launchEnvironment(
        config,
        authEnvironment(config, launchTempDirectory ?? undefined),
        permissionMode,
        request.commandInterceptions,
      ),
      nativeInterceptionFiles =
        request.commandInterceptions?.length && commandInterceptionNeedsFiles(config.kindId)
          ? compileCommandInterceptionFiles(
              config.kindId,
              request.commandInterceptions,
              path.join(instancesRoot, config.instanceId, "hooks", requiredRuntimeSessionId(request.runtimeSessionId)),
            )
          : null,
      codexWritableRoots =
        config.kindId === "codex" && permissionMode === "workspace-write"
          ? resolveLinkedWorktreeGitRoots(request.cwd, request.repoRoot)
          : [],
      args = launchArgs(
        config,
        model,
        request.prompt,
        request.providerSessionId,
        request.effort === undefined && runtimeEffortRidesProviderConfig(config.kindId) ? null : effort,
        permissionMode,
        fast,
        request.callbackRelayPath,
        platform,
        request.commandInterceptions,
        nativeInterceptionFiles?.args,
        mcpPolicy,
        codexWritableRoots,
      ),
      definition = definitionSnapshot(config, model, effort, fast, mcpPolicy),
      // ACP agents take the model through the session handshake (a configOptions selector),
      // so it rides the launch manifest; argv-driven kinds already carry it in `args`.
      acpLaunch =
        protocolFamily === "acp"
          ? {
              model: deepseekHarnessAcpModelOption(config, model),
              ...(effort !== null ? { effort } : {}),
              ...(request.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: request.handshakeTimeoutMs } : {}),
            }
          : {},
      // The one GitHub injection point for both isolation states and both auth modes. DSH removes
      // credential-shaped names before spawning tools, so its workers do not receive the helper;
      // settlement pushes from the daemon. Other `env` values are already resolved (isolated HOME
      // or the operator environment). A store without a resolver injects nothing and owes no notice.
      githubCredentialNotice =
        resolveGithubToken && config.kindId !== "deepseek-harness"
          ? applyGithubLaunchCredential(env, await resolveGithubToken(operatorEnvironment))
          : undefined;
    currentAccountForCut(launchCut);
    // The three auth paths finish through the same per-launch scratch port. No
    // rejected credential probe leaves an unowned policy directory behind.
    const finishLaunch = (launch: PreparedRuntimeLaunch): PreparedRuntimeLaunch => {
      currentAccountForCut(launchCut);
      if (launchTempDirectory)
        /* @gate-identity non-state/environment-io.11ea73f113a7658b */ mkdirSync(launchTempDirectory, {
          recursive: true,
          mode: 0o700,
        });
      for (const file of nativeInterceptionFiles?.files ?? []) writeFileDurably(file.path, file.body, 0o600);
      return launch;
    };
    if (config.auth.mode === "subscription") {
      const probe = await probeSubscription(installation, env, config.isolationState, config, witnessed, true),
        readiness = rememberLaunchReadiness(probe.readiness);
      if (readiness.code !== null) throw runtimeInstanceError(readiness.code, readiness.hint!);
      // Authentication keeps its own refusal code. Before returning any launch, admit the
      // model against the current authored choices and the freshest account observation.
      selectRuntimeModel(
        {
          ...config,
          models: runtimeInstanceDispatchModels({
            ...currentAccountForCut(launchCut),
            ...(probe.availableModels === undefined ? {} : { availableModels: probe.availableModels }),
          }),
        },
        model,
      );
      return finishLaunch({
        definition,
        installation,
        protocolFamily,
        executablePath: installation.executablePath,
        args,
        env,
        cwd: request.cwd,
        prompt: request.prompt,
        authMode: config.auth.mode,
        ...(request.providerSessionId ? { providerSessionId: request.providerSessionId } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(runtimeSupportsMcpPolicy(config.kindId) ? { mcpPolicy } : {}),
        ...(githubCredentialNotice ? { githubCredentialNotice } : {}),
        ...acpLaunch,
      });
    }
    if (request.cloudRelay) {
      if (config.kindId !== "codex" || config.auth.mode !== "api-key")
        throw runtimeInstanceError(
          "invalid_runtime_launch",
          "Cloud relay launches require a Codex API-key runtime instance.",
        );
      const configPath = path.join(env.CODEX_HOME!, "config.toml");
      writeCodexConfig(configPath, config, request.cloudRelay.token, request.cloudRelay.baseUrl, platform);
      rememberLaunchReadiness(available());
      return finishLaunch({
        definition,
        installation,
        protocolFamily,
        executablePath: installation.executablePath,
        args,
        env,
        cwd: request.cwd,
        prompt: request.prompt,
        authMode: config.auth.mode,
        ...(request.providerSessionId ? { providerSessionId: request.providerSessionId } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(runtimeSupportsMcpPolicy(config.kindId) ? { mcpPolicy } : {}),
        ...(githubCredentialNotice ? { githubCredentialNotice } : {}),
        ...acpLaunch,
      });
    }
    let secret: string;
    try {
      secret = await resolveCredential(config.auth.credentialRef);
      currentAccountForCut(launchCut);
    } catch (error) {
      consumeKnownError(error);
      rememberLaunchReadiness(unavailable("runtime_credential_unavailable", credentialHint(error)));
      throw runtimeInstanceError("runtime_credential_unavailable", credentialHint(error));
    }
    if (!secret) {
      rememberLaunchReadiness(unavailable("runtime_credential_unavailable", credentialUnavailableHint));
      throw runtimeInstanceError("runtime_credential_unavailable", credentialUnavailableHint);
    }
    if (config.kindId === "codex") {
      const configPath = path.join(env.CODEX_HOME!, "config.toml");
      writeCodexConfig(configPath, config, secret, undefined, platform);
    } else if (config.kindId === "zcode") {
      const home = env.HOME ?? env.USERPROFILE;
      if (!home)
        throw runtimeInstanceError("invalid_runtime_launch", "ZCode launch environment has no home directory.");
      writeZcodeConfig(path.join(home, ".zcode", "cli", "config.json"), config, secret);
    } else if (config.kindId === "deepseek-harness") {
      env[deepseekHarnessApiKeyEnvironment] = secret;
    } else if (protocolFamily !== "acp") env.ANTHROPIC_API_KEY = secret;
    rememberLaunchReadiness(available());
    return finishLaunch({
      definition,
      installation,
      protocolFamily,
      executablePath: installation.executablePath,
      args,
      env,
      cwd: request.cwd,
      prompt: request.prompt,
      authMode: config.auth.mode,
      ...(request.providerSessionId ? { providerSessionId: request.providerSessionId } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(runtimeSupportsMcpPolicy(config.kindId) ? { mcpPolicy } : {}),
      ...(githubCredentialNotice ? { githubCredentialNotice } : {}),
      // ACP agents authenticate through the client handshake, so the key rides the
      // launch manifest rather than the provider's environment.
      ...(protocolFamily === "acp" && config.kindId !== "deepseek-harness" ? { acpApiKey: secret } : {}),
      ...acpLaunch,
    });
  }

  async function prepareCloudRelay(request: {
    readonly instanceId: string;
    readonly attemptId: string;
    readonly model: string;
    readonly budgetMicros: number;
    readonly maxGenerations?: number;
  }): Promise<{
    readonly baseUrl: string;
    readonly token: string;
    readonly close: () => Promise<void>;
  } | null> {
    const config = readOne(request.instanceId);
    if (!config || config.kindId !== "codex" || config.auth.mode !== "api-key") return null;
    const targetBaseUrl = runtimeBaseUrl(config);
    if (!targetBaseUrl) return null;
    const target = new URL(targetBaseUrl);
    if (target.protocol !== "https:" || target.pathname.replace(/\/$/u, "") !== "/v1") return null;
    if (!/^[A-Za-z0-9._:-]{1,120}$/u.test(request.model)) return null;
    const credentialRef = config.auth.credentialRef;
    const price = relayPriceOf(request.model);
    const relay = new CloudDispatchRelay({ allowedHosts: [target.hostname] });
    await relay.start();
    const registration = relay.register({
      attemptId: request.attemptId,
      targetBaseUrl,
      model: request.model,
      keyFor: () => resolveCredential(credentialRef),
      price,
      budgetMicros: request.budgetMicros,
      ...(request.maxGenerations === undefined ? {} : { maxGenerations: request.maxGenerations }),
    });
    return { ...registration, close: () => relay.close() };
  }
  async function prepareDaemonGitEnvironment(
    instanceId: string,
    provider: "github" | "gitlab",
    repoId: string,
  ): Promise<NodeJS.ProcessEnv | null> {
    const config = readOne(instanceId);
    if (!config)
      throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
    const reference = hostingCredentialReference(config, provider, repoId);
    if (reference === undefined) return null;
    let secret: string;
    try {
      secret = await resolveCredential(reference);
    } catch (error) {
      consumeKnownError(error);
      throw runtimeInstanceError(
        "runtime_credential_unavailable",
        `The configured ${provider} credential is unavailable.`,
      );
    }
    if (!secret)
      throw runtimeInstanceError(
        "runtime_credential_unavailable",
        `The configured ${provider} credential is unavailable.`,
      );
    return {
      ...(provider === "github"
        ? { GH_TOKEN: secret, HARNESS_GITHUB_TOKEN: secret }
        : { GITLAB_TOKEN: secret, HARNESS_GITLAB_TOKEN: secret }),
      GIT_ASKPASS_REQUIRE: "force",
      GIT_TERMINAL_PROMPT: "0",
    };
  }
  function command(
    action: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> | Promise<Record<string, unknown>> {
    const kind = String(action.kind),
      base = {
        schema: "command-receipt/v2",
        ok: true,
        command: kind,
        outcome: "applied",
        opId: `${kind}:${typeof action.instanceId === "string" ? action.instanceId : "all"}`,
      };
    if (kind === "runtime-instance-create") {
      if (
        !["subscription", "api-key"].includes(String(action.authMode)) ||
        (action.authMode === "subscription" && action.credentialRef !== undefined)
      )
        throw runtimeInstanceError(
          "invalid_runtime_auth",
          "Runtime instance auth must select exactly subscription or an opaque API-key reference.",
        );
      const auth =
          action.authMode === "subscription"
            ? { mode: "subscription" as const }
            : { mode: "api-key" as const, credentialRef: action.credentialRef },
        models = normalizeModels(action.models, true),
        defaultModel =
          action.defaultModel === undefined
            ? (models[0] ?? "")
            : models.length === 0 && action.defaultModel === ""
              ? ""
              : requiredRuntimeInstanceText(action.defaultModel, "defaultModel"),
        kindConfig = Object.fromEntries(
          runtimeKindIds
            .filter((candidate) => action[candidate] !== undefined || candidate === action.kindId)
            .map((candidate) => [candidate, action[candidate] ?? {}]),
        ),
        config = buildCreate({
          schemaVersion: 2,
          instanceId: action.instanceId,
          name: action.name,
          kindId: action.kindId,
          installationId: action.installationId,
          providerId: action.providerId,
          models,
          defaultModel,
          enabled: action.enabled === undefined ? true : requireBoolean(action.enabled, "enabled"),
          ...(action.tier === undefined ? {} : { tier: action.tier }),
          ...(action.credentialSource !== undefined ? { credentialSource: action.credentialSource } : {}),
          ...(action.permissionMode !== undefined ? { permissionMode: action.permissionMode } : {}),
          ...(action.mcpPolicy !== undefined ? { mcpPolicy: action.mcpPolicy } : {}),
          ...(action.isolationState !== undefined ? { isolationState: action.isolationState } : {}),
          ...kindConfig,
          auth,
          ...(action.hostingCredentialRefsByRepo === undefined
            ? {}
            : { hostingCredentialRefsByRepo: action.hostingCredentialRefsByRepo }),
        } as RuntimeInstanceConfig),
        receipt = () => {
          const instance = publicConfig(config, readiness.get(config.instanceId));
          return {
            ...base,
            instance,
            evidence: JSON.stringify(instance),
            summary: `runtime-instance-create: ${config.instanceId}`,
          };
        };
      if (runtimeWebSearchGatewayProbeRequired(config))
        return assertGatewaySearchVerified(config).then(() => {
          commitCreate(config);
          return receipt();
        });
      commitCreate(config);
      return receipt();
    }
    if (kind === "runtime-instance-list") {
      // A probe is the caller saying "observe this machine now", so it reads the live snapshot the
      // host just refreshed. Every other list reads this node's recorded observations: the read
      // never runs a provider CLI, and what it reports is what has actually been witnessed.
      const all = action.all === true,
        probe = action.probe === true,
        recorded = probe ? null : recordedInstallations(),
        // The live snapshot is only consulted when there is no record to read, or when the caller
        // asked to probe; both are the daemon's own memory, never a new observation.
        live = recorded === null ? input.discover() : null,
        configs = read(recorded ?? live ?? []).filter((config) => all || config.enabled),
        installations = recorded ?? (live ?? []).map(withoutHostPaths);
      const listed = (instances: readonly RuntimeInstanceSummary[]) => {
        const summary = formatRuntimeInstanceListSummary(instances, installations);
        return {
          ...base,
          instances,
          installations,
          subscriptionIsolationKinds: runtimeKindIds.filter((kindId) =>
            supportsRuntimeSubscriptionMultiAccountIsolation(kindId, platform),
          ),
          evidence: JSON.stringify({ instances, installations }),
          summary,
        };
      };
      if (probe)
        return Promise.all(
          configs.map(async (config) => {
            const cut = accountCut(config),
              result = await refreshAccount(config.instanceId, { witnessed: live ?? [], config });
            return {
              instance: publicConfig(currentAccountForCut(cut), result.readiness),
              modelCatalogReadiness: result.modelCatalogReadiness,
            };
          }),
        ).then((results) => ({
          ...listed(results.map((result) => result.instance)),
          modelCatalogReadiness: Object.fromEntries(
            results.map((result) => [result.instance.instanceId, result.modelCatalogReadiness]),
          ),
        }));
      const instances = configs.map((config) =>
        publicConfig(
          config,
          input.cloudRuntimeTargets && Object.hasOwn(input.cloudRuntimeTargets, config.instanceId)
            ? { status: "ready", code: null, hint: null }
            : readiness.get(config.instanceId),
        ),
      );
      return listed(instances);
    }
    const instanceId = requiredRuntimeInstanceText(action.instanceId, "instanceId");
    if (kind === "runtime-instance-hosting-credential-set" || kind === "runtime-instance-hosting-credential-unset") {
      const current = readOne(instanceId);
      if (!current)
        throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
      const provider = action.provider === "gitlab" || action.provider === "github" ? action.provider : null;
      if (!provider) throw runtimeInstanceError("invalid_command", "Hosting credential requires --provider.");
      const repoId = requiredRuntimeInstanceText(action.repoId, "repoId"),
        byRepo = current.hostingCredentialRefsByRepo ?? {},
        existingRefs = Object.hasOwn(byRepo, repoId) ? byRepo[repoId]! : {},
        refs = kind.endsWith("-set")
          ? { ...existingRefs, [provider]: action.credentialRef }
          : Object.fromEntries(Object.entries(existingRefs).filter(([candidate]) => candidate !== provider)),
        updated = runtimeInstanceConfig({
          ...current,
          hostingCredentialRefsByRepo: {
            ...Object.fromEntries(Object.entries(byRepo).filter(([candidate]) => candidate !== repoId)),
            ...(Object.keys(refs).length === 0 ? {} : { [repoId]: refs }),
          },
        }),
        instance = publicConfig(updated, readiness.get(updated.instanceId));
      persist(read().map((entry) => (entry.instanceId === current.instanceId ? updated : entry)));
      return {
        ...base,
        instance,
        evidence: JSON.stringify(instance),
        summary: `${kind}: ${instanceId}`,
      };
    }
    if (kind === "runtime-instance-update") {
      const current = readOne(instanceId);
      if (!current)
        throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
      const hasName = action.name !== undefined,
        hasInstallation = action.installationId !== undefined,
        hasModels = action.models !== undefined,
        hasDefault = action.defaultModel !== undefined,
        hasEnabled = action.enabled !== undefined,
        hasPermission = action.permissionMode !== undefined,
        hasMcpPolicy = action.mcpPolicy !== undefined,
        hasIsolation = action.isolationState !== undefined,
        hasCredentialSource = action.credentialSource !== undefined,
        hasFast = action.fast !== undefined,
        hasWebSearch = action.webSearch !== undefined,
        hasBaseUrl = action.baseUrl !== undefined,
        hasEffort = action.effort !== undefined,
        hasCredential = action.credentialRef !== undefined;
      if (hasCredential && current.auth.mode !== "api-key")
        throw runtimeInstanceError("runtime_auth_mode_mismatch", "Subscription instances cannot replace an API key.");
      if (
        !hasName &&
        !hasInstallation &&
        !hasModels &&
        !hasDefault &&
        action.tier === undefined &&
        !hasEnabled &&
        !hasPermission &&
        !hasMcpPolicy &&
        !hasIsolation &&
        !hasCredentialSource &&
        !hasFast &&
        !hasWebSearch &&
        !hasBaseUrl &&
        !hasEffort &&
        !hasCredential
      )
        throw runtimeInstanceError(
          "invalid_runtime_instance_update",
          [
            "Runtime instance update requires --name, --installation, --model, ",
            "--default-model, --web-search, --base-url, --effort, --permission-mode, --mcp-policy, --isolation, --fast, --enable, --disable, or a new API key.",
          ].join(""),
        );
      if (hasMcpPolicy && !runtimeSupportsMcpPolicy(current.kindId))
        throw runtimeInstanceError(
          "invalid_runtime_mcp_policy",
          `${runtimeKindForId(current.kindId).displayName} does not support host MCP policy configuration.`,
        );
      if (hasBaseUrl && current.kindId === "agy")
        throw runtimeInstanceError(
          "invalid_runtime_kind_config",
          "agy runtime instances support subscription OAuth only and have no base URL.",
        );
      if (hasFast && current.kindId !== "codex")
        throw runtimeInstanceError("invalid_runtime_fast", "Fast mode is supported only by Codex runtime instances.");
      if (hasWebSearch && !("webSearch" in runtimeKindForId(current.kindId).configuration.fields))
        throw runtimeInstanceError(
          "invalid_runtime_web_search",
          `web search updates are not supported by ${current.kindId} runtime instances.`,
        );
      if (hasEffort && runtimeEffortField(current.kindId) === undefined)
        throw runtimeInstanceError(
          "invalid_runtime_effort",
          `Reasoning effort updates are not supported by ${current.kindId} runtime instances.`,
        );
      const installationId = hasInstallation
          ? requireWitnessedInstallation(current.kindId, action.installationId, input.discover()).installationId
          : current.installationId,
        enabled = hasEnabled ? requireBoolean(action.enabled, "enabled") : current.enabled,
        credentialSource = hasCredentialSource ? action.credentialSource : current.credentialSource,
        autoFillObservedModels =
          !hasModels &&
          enabled &&
          current.models.length === 0 &&
          current.credentialSource === "instance" &&
          credentialSource === "instance" &&
          installationId === current.installationId &&
          current.auth.mode === "subscription" &&
          (current.availableModels?.length ?? 0) > 0,
        models = hasModels
          ? normalizeModels(action.models, true)
          : autoFillObservedModels
            ? current.kindId === "zcode"
              ? [current.availableModels![0]!]
              : [...current.availableModels!]
            : [...current.models],
        defaultModel = hasDefault
          ? models.length === 0 && action.defaultModel === ""
            ? ""
            : requiredRuntimeInstanceText(action.defaultModel, "defaultModel")
          : models.length === 0
            ? ""
            : current.defaultModel === ""
              ? models[0]!
              : current.defaultModel,
        // Base URL edit on the existing instance: a non-empty value replaces the current
        // endpoint (same secure validation as create); an explicit empty string clears it
        // back to the official endpoint. Omitted leaves it untouched. Effort follows the
        // same rule on every plane that declares an effort field, under that field's name.
        baseUrl = hasBaseUrl ? String(action.baseUrl).trim() : undefined,
        effort = hasEffort ? String(action.effort).trim() : undefined,
        webSearch = hasWebSearch ? String(action.webSearch).trim() : undefined,
        kindConfig = runtimeInstanceKindConfig(
          current,
          baseUrl,
          hasFast ? requireBoolean(action.fast, "fast") : undefined,
          effort,
          webSearch,
        );
      if (models.length > 0 && !models.includes(defaultModel))
        throw runtimeInstanceError(
          "invalid_runtime_model",
          `Default model ${defaultModel} is not in the instance model set. Supported models: ${models.join(", ")}.`,
        );
      const isolationState = hasIsolation
        ? action.isolationState
        : hasCredentialSource && credentialSource === "instance"
          ? "enforced"
          : current.isolationState;
      const updated = runtimeInstanceConfig(
        {
          ...current,
          name: hasName ? action.name : current.name,
          installationId,
          ...(hasInstallation ? { installationIdentity: "path-entry/v1" } : {}),
          models,
          defaultModel,
          enabled,
          ...(action.tier === undefined ? {} : { tier: action.tier }),
          credentialSource,
          ...(hasPermission ? { permissionMode: action.permissionMode } : {}),
          ...(hasMcpPolicy
            ? {
                mcpPolicy:
                  String(action.mcpPolicy).trim() === ""
                    ? undefined
                    : runtimeMcpPolicy(String(action.mcpPolicy).trim(), current.kindId),
              }
            : {}),
          isolationState,
          ...kindConfig,
          ...(hasCredential ? { auth: { mode: "api-key", credentialRef: action.credentialRef } } : {}),
        },
        platform,
      );
      const accountChanged = accountIdentityChanged(current, updated),
        dispatchModels = runtimeInstanceDispatchModels(
          accountChanged ? { ...updated, availableModels: undefined } : updated,
        );
      if (
        hasEnabled &&
        enabled &&
        (!dispatchModels.includes(updated.defaultModel) || dispatchModels.length !== updated.models.length)
      )
        throw runtimeInstanceError(
          "invalid_runtime_model",
          "Select models observed for this account before enabling it.",
        );
      ensureOperatorInstanceSlot(
        updated,
        read().filter((entry) => entry.instanceId !== current.instanceId),
      );
      const finish = () => {
        let next = updated;
        if (accountChanged) {
          detachInstanceCredential(current);
          clearAccountState(current);
          activeAuthSessions.set(current.instanceId, []);
          bumpAccountRevision(current.instanceId);
          next = runtimeInstanceConfig(
            { ...updated, availableModels: undefined, quota: undefined, quotaAccountFingerprint: undefined },
            platform,
          );
        }
        if (next.isolationState === "enforced") ensureStateRoot(next);
        persist(read().map((entry) => (entry.instanceId === current.instanceId ? next : entry)));
        const readinessReset = accountChanged || hasInstallation || hasBaseUrl || hasCredential;
        if (hasInstallation || hasBaseUrl || hasCredential) readiness.delete(next.instanceId);
        if (next.enabled && (readinessReset || (!current.enabled && isAuthUnchecked(next.instanceId))))
          authWarmup.scheduleInstance(next.instanceId);
        const instance = publicConfig(next, readiness.get(next.instanceId));
        return {
          ...base,
          instance,
          evidence: JSON.stringify(instance),
          summary: `runtime-instance-update: ${instanceId}`,
        };
      };
      // An opt-in tier on a custom gateway is admitted by the one real verification, and
      // only when the update itself touches the search endpoint, mode or credential.
      if ((hasWebSearch || hasBaseUrl || hasCredential) && runtimeWebSearchGatewayProbeRequired(updated))
        return assertGatewaySearchVerified(updated).then(finish);
      return finish();
    }
    if (kind === "runtime-instance-show") {
      const witnessed = action.probe === true ? input.discover() : undefined,
        config = readOne(instanceId, witnessed);
      if (!config)
        throw runtimeInstanceError("runtime_instance_not_found", `Runtime instance ${instanceId} does not exist.`);
      if (action.probe === true) {
        const cut = accountCut(config);
        return refreshAccount(instanceId, { witnessed: witnessed!, config }).then((result) => {
          const instance = publicConfig(currentAccountForCut(cut), result.readiness);
          return {
            ...base,
            instance,
            modelCatalogReadiness: result.modelCatalogReadiness,
            evidence: JSON.stringify({ ...instance, modelCatalogReadiness: result.modelCatalogReadiness }),
            summary: formatRuntimeInstanceShowSummary(instanceId, instance, result.modelCatalogReadiness),
          };
        });
      }
      const instance = publicConfig(config, readiness.get(config.instanceId));
      return {
        ...base,
        instance,
        evidence: JSON.stringify(instance),
        summary: formatRuntimeInstanceShowSummary(instanceId, instance),
      };
    }
    if (kind === "runtime-instance-delete") {
      remove(instanceId);
      return {
        ...base,
        deletedInstanceId: instanceId,
        evidence: `runtime-instance-deleted:${instanceId}`,
        summary: `runtime-instance-delete: ${instanceId}`,
      };
    }
    throw runtimeInstanceError("unsupported_command", `Unsupported runtime instance command: ${kind}.`);
  }
  /** Reclaims one runtime session's per-run temp directory. Returns the filesystem failure
   *  instead of throwing, so terminal settlement can record it; a session id outside the
   *  spawner-minted shape is a no-op. Operator instances own only hook scratch, never operator TMPDIR. */
  function reclaimRuntimeTempDirectory(instanceId: string, runtimeSessionId: string): Error | null {
    if (!runtimeTempSessionPattern.test(runtimeSessionId)) return null;
    const config = read().find((entry) => entry.instanceId === instanceId);
    if (!config) return null;
    try {
      for (const namespace of ["hooks", ...(config.isolationState === "enforced" ? ["tmp"] : [])]) {
        /* @gate-identity non-state/environment-io.53e36032a7e7b1b3 */
        rmSync(path.join(instancesRoot, config.instanceId, namespace, runtimeSessionId), {
          recursive: true,
          force: true,
        });
      }
      return null;
    } catch (error) {
      // The next daemon start's settled-session sweep (below) retries this directory.
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  /** Names the local per-run temp directories. The startup sweep point-reads these names so
   *  its cost follows local directories instead of every session the repository ever ran. */
  function listRuntimeTempSessionIds(): string[] {
    const runtimeSessionIds = new Set<string>();
    for (const config of read()) {
      for (const namespace of ["hooks", ...(config.isolationState === "enforced" ? ["tmp"] : [])]) {
        const instanceTmpRoot = path.join(instancesRoot, config.instanceId, namespace);
        if (!existsSync(instanceTmpRoot)) continue;
        for (const entry of readdirSync(instanceTmpRoot, { withFileTypes: true }))
          if (entry.isDirectory() && runtimeTempSessionPattern.test(entry.name)) runtimeSessionIds.add(entry.name);
      }
    }
    return [...runtimeSessionIds].sort();
  }

  /** Reclaims only directories named by the caller's repository-scoped terminal session set.
   *  Unknown ids may belong to another repository sharing this node's instances; directory
   *  absence from one repository's session table is never evidence of an orphan. Enumerating
   *  directories still retries settled runs after their dispatch streams are archived. */
  function reclaimSettledRuntimeTempDirectories(
    settledRuntimeSessionIds: readonly string[],
  ): RuntimeTempReclaimFailure[] {
    const failures: RuntimeTempReclaimFailure[] = [],
      settled = new Set(settledRuntimeSessionIds);
    for (const config of read()) {
      for (const namespace of ["hooks", ...(config.isolationState === "enforced" ? ["tmp"] : [])]) {
        const instanceTmpRoot = path.join(instancesRoot, config.instanceId, namespace);
        if (!existsSync(instanceTmpRoot)) continue;
        for (const entry of readdirSync(instanceTmpRoot, { withFileTypes: true })) {
          // Only spawner-minted session ids name per-run directories; anything else an operator
          // or provider left in the instance tmp root stays untouched.
          if (!entry.isDirectory() || !runtimeTempSessionPattern.test(entry.name)) continue;
          if (!settled.has(entry.name)) continue;
          const error = reclaimRuntimeTempDirectory(config.instanceId, entry.name);
          if (error) failures.push({ instanceId: config.instanceId, runtimeSessionId: entry.name, error });
        }
      }
    }
    return failures;
  }
  return {
    create,
    list: read,
    listPublic: (): readonly RuntimeInstanceSummary[] =>
      read()
        .filter((config) => config.enabled)
        .map((config) => publicConfig(config, readiness.get(config.instanceId))),
    read: readOne,
    delete: remove,
    authStatus,
    refreshAccount,
    warmAuthReadiness: authWarmup.warmAll,
    closeAuthWarmup: authWarmup.close,
    ensureAuthInstallations,
    prepareAuthCommand,
    rejectActiveAuthSession,
    beginAuthSession,
    completeAuthSession,
    prepareLaunch,
    prepareCloudRelay,
    reclaimRuntimeTempDirectory,
    listRuntimeTempSessionIds,
    reclaimSettledRuntimeTempDirectories,
    prepareDaemonGitEnvironment,
    runtimeProviderHealth: providerHealth,
    runtimeInstanceDispatchState: dispatchState,
    refreshInstallations,
    recordedInstallations,
    command,
  };
  async function refreshInstallations(): Promise<readonly RuntimeInstallationWitness[]> {
    const witnessed = input.refreshDiscovery ? await input.refreshDiscovery() : input.discover();
    recordInstallations(witnessed);
    return witnessed;
  }
  /** The installation observations this node last recorded, or null when it has never recorded
   *  any. Obtaining a witness means executing each provider CLI (`--version`, then its model
   *  probe), so an observation cannot be produced by a read; the record is what a read reports.
   *  The caller decides whether "never recorded" is worth one observation — this read never
   *  spawns. */
  function recordedInstallations(): readonly RecordedRuntimeInstallation[] | null {
    if (recordedInstallationsRead) return recordedInstallationsCache;
    recordedInstallationsRead = true;
    recordedInstallationsCache = readRecordedInstallationsFile(installationsTarget);
    return recordedInstallationsCache;
  }
  function recordInstallations(witnessed: readonly RuntimeInstallationWitness[]): void {
    const installations = witnessed.map(withoutHostPaths);
    writeFileDurably(
      installationsTarget,
      `${JSON.stringify({ schema: "runtime-installations/v1", installations }, null, 2)}\n`,
      0o600,
    );
    recordedInstallationsCache = installations;
    recordedInstallationsRead = true;
  }
  function findInstallation(
    config: RuntimeInstanceConfig,
    witnessed: readonly RuntimeInstallationWitness[],
  ): RuntimeInstallationWitness | undefined {
    return witnessed.find((entry) => entry.installationId === config.installationId && entry.kindId === config.kindId);
  }
  function read(witnessed?: readonly RuntimeInstallationIdentity[]): RuntimeInstanceConfig[] {
    if (cachedInstances) {
      if (existsSync(target)) chmodSync(target, 0o600);
      return [...cachedInstances];
    }
    if (!existsSync(target)) {
      cachedInstances = [];
      return [];
    }
    chmodSync(target, 0o600);
    const value: unknown = JSON.parse(readFileSync(target, "utf8"));
    if (
      !isRuntimeInstanceRecord(value) ||
      value.schema !== "runtime-instances/v1" ||
      !Array.isArray(value.instances) ||
      Object.keys(value).some((key) => !["schema", "instances"].includes(key))
    )
      throw runtimeInstanceError("invalid_runtime_instance_store", "Runtime instance metadata is invalid.");
    const normalized = value.instances.map((entry) => runtimeInstanceConfig(entry, platform)),
      requiresInstallationMigration = normalized.some((config) => config.installationIdentity !== "path-entry/v1"),
      migrated = requiresInstallationMigration
        ? migrateLegacyInstallationIdentities(normalized, witnessed ?? input.discover())
        : normalized,
      installationMigrated = migrated.some((entry, index) => entry !== normalized[index]),
      instances = migrated.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
    const operatorConflict = findRuntimeOperatorSubscriptionConflict(instances);
    if (operatorConflict)
      throw runtimeInstanceError(
        "runtime_operator_instance_exists",
        `Installation ${operatorConflict.installationId} already has enabled operator-credential subscription instances: ${operatorConflict.existingInstanceId}, ${operatorConflict.conflictingInstanceId}.`,
      );
    for (const config of instances)
      if (!accountRevisions.has(config.instanceId)) accountRevisions.set(config.instanceId, 0);
    if (value.instances.some(needsRuntimeInstanceNormalization) || installationMigrated) persist(instances);
    cachedInstances = instances;
    return [...instances];
  }
  function persist(instances: readonly RuntimeInstanceConfig[]): void {
    /* @gate-identity state-store/runtime-instance.store */ mkdirSync(input.userRoot, {
      recursive: true,
      mode: 0o700,
    });
    const temp = `${target}.${process.pid}.tmp`,
      value = JSON.stringify(
        {
          schema: "runtime-instances/v1",
          instances: [...instances].sort((left, right) => left.instanceId.localeCompare(right.instanceId)),
        },
        null,
        2,
      );
    try {
      /* @gate-identity state-store/runtime-instance.store */ writeFileSync(temp, ["", value, "\n"].join(""), {
        encoding: "utf8",
        mode: 0o600,
      });
      /* @gate-identity state-store/runtime-instance.store */ renameSync(temp, target);
    } catch (error) {
      /* @gate-identity state-store/runtime-instance.store */ rmSync(temp, { force: true });
      throw error;
    }
    cachedInstances = [...instances].sort((left, right) => left.instanceId.localeCompare(right.instanceId));
  }
  function ensureStateRoot(config: RuntimeInstanceConfig): void {
    const root = path.join(instancesRoot, config.instanceId),
      home = path.join(root, "home"),
      provider = providerConfigDirectory(home, config.kindId);
    for (const directory of [root, home, ...["tmp", "run"].map((name) => path.join(root, name)), provider]) {
      /* @gate-identity state-store/runtime-instance.store */ mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
    }
    if (isAgyAccountConfig(config)) {
      const appData = path.join(provider, "antigravity-cli");
      /* @gate-identity state-store/runtime-instance.store */ mkdirSync(appData, { recursive: true, mode: 0o700 });
      chmodSync(appData, 0o700);
    }
    if (config.kindId === "zcode") {
      const cli = path.join(provider, "cli");
      /* @gate-identity state-store/runtime-instance.store */ mkdirSync(cli, { recursive: true, mode: 0o700 });
      chmodSync(cli, 0o700);
    }
    if (config.kindId === "deepseek-harness" && config.auth.mode === "api-key")
      writeDeepseekHarnessPatch(path.join(provider, "profiles", "acp", "cordis.patch.yml"), config);
    // Materialize non-secret defaults at creation. Each API-key launch atomically
    // publishes the current resolved bearer; metadata edits keep the previous
    // complete native config until that launch is ready.
    if (config.kindId === "codex" || config.kindId === "codex-acp") {
      const configPath = path.join(provider, "config.toml");
      if (config.auth.mode === "subscription" || !existsSync(configPath))
        writeCodexConfig(configPath, config, undefined, undefined, platform);
    }
    if (config.auth.mode === "subscription" && config.credentialSource === "operator") {
      const authFile = providerAuthFile(config.kindId),
        shared = sharedProviderDirectory(input.env ?? process.env, config.kindId, platform);
      if (authFile && !authFile.endsWith(".db") && shared)
        ensureSharedAuthFile(path.join(shared, authFile), path.join(provider, authFile));
    }
  }
  function authEnvironment(config: RuntimeInstanceConfig, tempDirectory?: string): NodeJS.ProcessEnv {
    const env =
      config.isolationState === "enforced"
        ? isolatedEnvironment(
            input.env ?? process.env,
            path.join(instancesRoot, config.instanceId),
            config.kindId,
            platform,
            tempDirectory,
          )
        : { ...(input.env ?? process.env) };
    if (platform === "darwin" && config.kindId === "claude" && config.isolationState === "operator-environment")
      env.USER = userInfo().username;
    const baseUrl = runtimeBaseUrl(config);
    if (baseUrl && (config.kindId === "claude" || config.providerId === "openai"))
      env[config.kindId === "claude" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL"] = baseUrl;
    return env;
  }
  function rememberAuthReadiness(instanceId: string, state: RuntimeAuthReadiness): RuntimeAuthReadiness {
    readiness.set(instanceId, state);
    return state;
  }
  async function probeSubscription(
    installation: RuntimeInstallationWitness,
    env: NodeJS.ProcessEnv,
    isolationState: RuntimeIsolationState,
    config?: RuntimeInstanceConfig,
    witnessed: readonly RuntimeInstallationWitness[] = [],
    captureCatalog = false,
    signal?: AbortSignal,
  ): Promise<RuntimeSubscriptionProbeResult> {
    try {
      if (input.subscriptionReady) return { readiness: await input.subscriptionReady({ installation, env }) };
      if (config && isAgyAccountConfig(config)) {
        const target = await currentAccountProbeTarget(config, witnessed),
          catalog = await accountProbe.probeModels({
            kindId: target.kindId,
            executablePath: target.installation.executablePath,
            env,
            signal,
          });
        return catalog
          ? {
              readiness: available(),
              ...(captureCatalog ? { availableModels: catalog.models } : {}),
            }
          : {
              readiness: unavailable(
                "runtime_subscription_required",
                isolationState === "operator-environment"
                  ? "Provider subscription authentication is unavailable in the operator environment."
                  : "Provider subscription authentication is unavailable in this instance state root.",
              ),
            };
      }
      const target = config
          ? await currentAccountProbeTarget(config, witnessed)
          : { kindId: installation.kindId, installation },
        readiness = await providerSubscriptionReadiness(
          { installation: target.installation, env, isolationState },
          platform,
        );
      if (
        config &&
        readiness.status === "ready" &&
        runtimeKindForId(config.kindId).auth.accountModelProbe?.kind === "acp"
      )
        return probeAccountCatalog(config, installation, env, readiness, signal);
      return { readiness };
    } catch (error) {
      consumeKnownError(error);
      const terminated =
          typeof error === "object" &&
          error !== null &&
          ((error as { readonly killed?: unknown }).killed === true ||
            (error as { readonly signal?: unknown }).signal != null),
        status =
          typeof error === "object" && error !== null && "status" in error
            ? (error as { readonly status?: unknown }).status
            : undefined;
      return {
        readiness:
          !terminated && typeof status === "number" && Number.isInteger(status)
            ? unavailable(
                "runtime_subscription_required",
                isolationState === "operator-environment"
                  ? "Provider subscription authentication is unavailable in the operator environment."
                  : "Provider subscription authentication is unavailable in this instance state root.",
              )
            : unavailable(
                "runtime_auth_probe_failed",
                terminated
                  ? "Provider authentication probe was terminated before it could report readiness."
                  : "Provider authentication probe could not determine readiness.",
              ),
      };
    }
  }
}
