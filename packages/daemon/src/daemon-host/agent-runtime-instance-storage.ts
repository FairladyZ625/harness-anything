import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { agentDefinitionSnapshotEndpoint } from "./agent-runtime-snapshot.ts";
import {
  formatSubscriptionQuotaSummary,
  type AgentDefinitionSnapshot,
  type RuntimeMcpPolicy,
} from "@harness-anything/kernel";
import { resolveRuntimeMcpPolicy, runtimeSupportsMcpPolicy } from "../runtime-engine/runtime-permissions.ts";
import { consumeKnownError } from "@harness-anything/kernel";
import { writeFileDurably } from "../../../storage/src/durable-file.ts";
import {
  identifier,
  isRuntimeInstanceRecord,
  runtimeInstanceError,
  unavailable,
} from "./agent-runtime-instance-values.ts";
import type {
  RecordedRuntimeInstallation,
  RuntimeAuthReadiness,
  RuntimeInstallationIdentity,
  RuntimeInstallationWitness,
  RuntimeInstanceConfig,
  RuntimeInstanceKind,
  RuntimeInstanceSummary,
} from "./agent-runtime-instance-types.ts";
import { runtimeProviderConfig } from "./agent-runtime-instance-types.ts";
import { runtimeEffortField, runtimeKindForId } from "../runtime-engine/runtime-inventory.ts";
import { runtimeWebSearchForConfig } from "./agent-runtime-web-search.ts";

export function migrateLegacyInstallationIdentities(
  instances: readonly RuntimeInstanceConfig[],
  witnessed: readonly RuntimeInstallationIdentity[],
): RuntimeInstanceConfig[] {
  return instances.map((config) => {
    if (config.installationIdentity === "path-entry/v1") return config;
    const candidates = witnessed.filter((installation) => installation.kindId === config.kindId);
    return candidates.length === 1
      ? {
          ...config,
          installationId: candidates[0]!.installationId,
          installationIdentity: "path-entry/v1",
        }
      : config;
  });
}

export function requireWitnessedInstallation(
  kindId: RuntimeInstanceKind,
  value: unknown,
  witnessed: readonly RuntimeInstallationWitness[],
): RuntimeInstallationWitness {
  const installationId = identifier(value, "installationId"),
    installation = witnessed.find(
      (candidate) => candidate.installationId === installationId && candidate.kindId === kindId,
    );
  if (installation) return installation;
  const candidates = witnessed.filter((candidate) => candidate.kindId === kindId),
    available = candidates.length
      ? ` Available ${kindId} installations: ${candidates.map(installationLabel).join(", ")}.`
      : ` No ${kindId} installation is currently witnessed.`;
  throw runtimeInstanceError(
    "runtime_installation_not_found",
    [
      "Runtime installation ",
      `${installationId}`,
      " is not currently witnessed for ",
      `${kindId}`,
      ".",
      `${available}`,
      " Run ha runtime instance list and retry with --installation ",
      "<installation-id>.",
    ].join(""),
  );
}

export function missingInstallationHint(
  config: RuntimeInstanceConfig,
  witnessed: readonly RuntimeInstallationWitness[],
): string {
  const prefix = `Runtime installation ${config.installationId} is no longer witnessed for ${config.kindId}.`,
    candidates = witnessed.filter((installation) => installation.kindId === config.kindId);
  if (candidates.length === 0)
    return [
      "",
      `${prefix}`,
      " Run ha runtime instance list; after a ",
      `${config.kindId}`,
      " installation is witnessed, run ha runtime instance update ",
      `${config.instanceId}`,
      " --installation <installation-id>.",
    ].join("");
  if (candidates.length === 1)
    return [
      "",
      `${prefix}`,
      " Witnessed candidate: ",
      `${installationLabel(candidates[0]!)}`,
      ". Run ha runtime instance update ",
      `${config.instanceId}`,
      " --installation ",
      `${candidates[0]!.installationId}`,
      ".",
    ].join("");
  const updateCommands = candidates
    .map(({ installationId }) => `ha runtime instance update ${config.instanceId} --installation ${installationId}`)
    .join("; ");
  return [
    "",
    `${prefix}`,
    " Witnessed candidates: ",
    `${candidates.map(installationLabel).join(", ")}`,
    ". Run one of: ",
    updateCommands,
    ".",
  ].join("");
}

export function installationLabel(installation: RuntimeInstallationWitness): string {
  return `${installation.installationId} (${installation.version})`;
}

/** Rebuilds the kind-scoped configuration after a base URL, fast, effort, or native-search
 *  edit. For each edit `undefined` means the update did not touch it (keep the stored value);
 *  a non-empty value replaces it; an explicit empty string clears it back to the provider
 *  default. The editable keys come from the kind's catalog entry, so each kind keeps its own
 *  field names (codex stores effort as `reasoningEffort`) and fields a kind does not declare
 *  never move. */
export function runtimeInstanceKindConfig(
  current: RuntimeInstanceConfig,
  baseUrl: string | undefined,
  fast: boolean | undefined,
  effort: string | undefined,
  webSearch: string | undefined,
):
  | { readonly claude?: unknown }
  | { readonly codex?: unknown }
  | { readonly zcode?: unknown }
  | { readonly agy?: unknown } {
  const effortField = runtimeEffortField(current.kindId),
    provider = runtimeProviderConfig(current),
    editable = new Set(
      ["baseUrl", "fast", "webSearch", effortField].filter(
        (field): field is string =>
          field !== undefined && field in runtimeKindForId(current.kindId).configuration.fields,
      ),
    ),
    rest = Object.fromEntries(Object.entries(provider).filter(([field]) => !editable.has(field))),
    nextBaseUrl = editable.has("baseUrl")
      ? baseUrl === undefined
        ? provider.baseUrl
        : baseUrl || undefined
      : undefined,
    nextFast = editable.has("fast") ? (fast === undefined ? provider.fast : fast) : undefined,
    nextWebSearch = editable.has("webSearch")
      ? webSearch === undefined
        ? provider.webSearch
        : webSearch || undefined
      : undefined,
    nextEffort =
      effortField === undefined ? undefined : effort === undefined ? provider[effortField] : effort || undefined;
  return {
    [current.kindId]: {
      ...rest,
      ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
      ...(nextFast === undefined ? {} : { fast: nextFast }),
      ...(nextWebSearch === undefined ? {} : { webSearch: nextWebSearch }),
      ...(effortField !== undefined && nextEffort ? { [effortField]: nextEffort } : {}),
    },
  };
}

export function publicConfig(
  config: RuntimeInstanceConfig,
  authReadiness: RuntimeAuthReadiness = unavailable(
    "runtime_auth_not_checked",
    "Authentication has not been verified in this daemon generation.",
  ),
): RuntimeInstanceSummary {
  const common = {
    schemaVersion: config.schemaVersion,
    instanceId: config.instanceId,
    name: config.name,
    installationId: config.installationId,
    providerId: config.providerId,
    models: config.models,
    ...(config.availableModels === undefined ? {} : { availableModels: config.availableModels }),
    ...(config.quota === undefined ? {} : { quota: config.quota }),
    defaultModel: config.defaultModel,
    enabled: config.enabled,
    tier: config.tier ?? 1,
    credentialSource: config.credentialSource,
    permissionMode: config.permissionMode ?? null,
    mcpPolicy: runtimeSupportsMcpPolicy(config.kindId) ? (config.mcpPolicy ?? "disabled") : null,
    authMode: config.auth.mode,
    authState:
      config.auth.mode === "api-key"
        ? ("configured" as const)
        : authReadiness.status === "ready" || authReadiness.code === "runtime_quota_unavailable"
          ? ("authenticated" as const)
          : [
                "runtime_subscription_required",
                "runtime_subscription_invalid",
                "runtime_subscription_expired",
                "runtime_authentication_failed",
                "runtime_refresh_token_invalid",
              ].includes(String(authReadiness.code))
            ? ("unauthenticated" as const)
            : ("unknown" as const),
    authReadiness,
    ...(Object.values(config.hostingCredentialRefsByRepo ?? {}).some(
      (refs) => refs.github !== undefined || refs.gitlab !== undefined,
    )
      ? { hostingCredentialState: "configured" as const }
      : {}),
    isolationState: config.isolationState,
  };
  const provider = runtimeProviderConfig(config),
    declaration = runtimeKindForId(config.kindId),
    configuration: Record<string, unknown> = { ...declaration.configuration.publicDefaults };
  for (const [source, target] of Object.entries(declaration.configuration.publicFields)) {
    const value = source === "baseUrlConfigured" ? provider.baseUrl !== undefined : provider[source];
    if (value !== undefined) configuration[target] = value;
  }
  return { ...common, kindId: config.kindId, configuration, capabilities: declaration.capabilities };
}

export function definitionSnapshot(
  config: RuntimeInstanceConfig,
  model: string,
  effort: string | null,
  fast: boolean,
  mcpPolicy?: RuntimeMcpPolicy,
): AgentDefinitionSnapshot {
  const webSearch = runtimeWebSearchForConfig(config),
    effectiveMcpPolicy = runtimeSupportsMcpPolicy(config.kindId)
      ? resolveRuntimeMcpPolicy({
          kindId: config.kindId,
          dispatchMcpPolicy: mcpPolicy,
          instanceMcpPolicy: config.mcpPolicy,
        })
      : undefined;
  return {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId: config.instanceId,
    installationId: config.installationId,
    kindId: config.kindId,
    providerId: config.providerId,
    model,
    reasoningEffort: effort,
    fast,
    ...(webSearch === null ? {} : { webSearch }),
    ...(effectiveMcpPolicy === undefined ? {} : { mcpPolicy: effectiveMcpPolicy }),
    ...agentDefinitionSnapshotEndpoint(runtimeBaseUrl(config)),
    authMode: config.auth.mode,
  } as unknown as AgentDefinitionSnapshot;
}

export function providerConfigDirectory(home: string, kindId: RuntimeInstanceKind): string {
  return path.join(home, runtimeKindForId(kindId).executable.configDirectory);
}

// Operator-login reuse under enforced isolation, after Multica's per-task CODEX_HOME
// shape (fact F-8A1A2D66): the provider's credential file alone links back to the
// operator's shared provider home so login and token refreshes propagate, while the
// generated config and skill mounts stay inside the per-instance state root. Only
// subscription instances link: an api-key instance's credential is the broker key
// in the generated config (codex 0.147.0 sends that bearer even with auth.json
// present — a custom provider without one sends no Authorization header at all),
// so the operator's subscription file there would be dead weight and a footgun. A
// missing operator file is a no-op, leaving any instance-local login in place. The
// diagnosis surface is the file kind alone — lstat/readlink of runtime-instances/
// <id>/home/<kind>/<authFile> says symlink (with target) or copy; contents are never
// read into memory or logged, and the copy fallback streams file-to-file.
export function providerAuthFile(kindId: RuntimeInstanceKind): string | null {
  return runtimeKindForId(kindId).executable.authFile;
}

export function sharedProviderDirectory(
  env: NodeJS.ProcessEnv,
  kindId: RuntimeInstanceKind,
  platform: NodeJS.Platform,
): string | null {
  const environment = runtimeKindForId(kindId).executable.configHomeEnvironment,
    explicit = environment ? env[environment] : undefined;
  if (explicit) return path.resolve(explicit);
  const home = platform === "win32" ? (env.USERPROFILE ?? env.HOME) : env.HOME;
  return home ? providerConfigDirectory(path.resolve(home), kindId) : null;
}

// Ensures dst tracks the operator's src across re-ensures (create, update, auth
// probes, login, every launch): a correct symlink stays, anything else — a
// wrong-target link, or a stale copy left by a platform where symlinks fail — is
// dropped and re-created so a once-stale copy can never stick (Multica issue
// #2081). Symlink failure falls back to a 0600 copy (Windows without Developer
// Mode); if even that fails, sharing is best-effort skipped and the provider's own
// subscription probe reports the consequence instead of failing the launch.
export function ensureSharedAuthFile(src: string, dst: string): void {
  if (path.resolve(src) === path.resolve(dst))
    throw runtimeInstanceError(
      "runtime_auth_share_self_reference",
      `Runtime auth sharing source and destination resolve to the same path: ${path.resolve(src)}.`,
    );
  if (!existsSync(src)) return;
  const existing = lstatSync(dst, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() && readlinkSync(dst) === src) return;
  try {
    if (existing)
      /* @gate-identity state-store/runtime-instance.provider-home */ rmSync(dst, {
        force: true,
        maxRetries: daemonRuntimePolicy.defaultValue.process.authFileRemovalRetries,
        retryDelay: daemonRuntimePolicy.defaultValue.process.authFileRemovalRetryDelayMs,
      });
    /* @gate-identity state-store/runtime-instance.provider-home */ symlinkSync(src, dst);
  } catch (error) {
    consumeKnownError(error);
    try {
      /* @gate-identity state-store/runtime-instance.provider-home */ copyFileSync(src, dst);
      chmodSync(dst, 0o600);
    } catch (copyError) {
      consumeKnownError(copyError);
    }
  }
}

export function runtimeBaseUrl(config: RuntimeInstanceConfig): string | undefined {
  return runtimeProviderConfig(config).baseUrl;
}

export function parseCodexChatgptBaseUrl(tomlText: string): string | null {
  for (const rawLine of tomlText.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[")) break;
    const match = /^chatgpt_base_url\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)')$/u.exec(line);
    if (!match) continue;
    const raw = match[1] !== undefined ? match[1].replace(/\\"/gu, '"').replace(/\\\\/gu, "\\") : (match[2] ?? "");
    const trimmed = raw.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (char === "'") inSingle = false;
      continue;
    }
    if (char === '"') inDouble = true;
    else if (char === "'") inSingle = true;
    else if (char === "#") return line.slice(0, index);
  }
  return line;
}

export function writeCodexConfig(
  target: string,
  config: RuntimeInstanceConfig,
  bearerToken?: string,
  baseUrlOverride?: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const existingChatgptBaseUrl = existsSync(target) ? parseCodexChatgptBaseUrl(readFileSync(target, "utf8")) : null;
  const provider = runtimeProviderConfig(config),
    effort = provider.reasoningEffort,
    headers =
      bearerToken && provider.credentialHeader
        ? { ...(provider.httpHeaders ?? {}), [provider.credentialHeader]: bearerToken }
        : provider.httpHeaders,
    lines = [
      `model_provider = ${tomlString(config.providerId)}`,
      ...(existingChatgptBaseUrl ? [`chatgpt_base_url = ${tomlString(existingChatgptBaseUrl)}`] : []),
      ...(effort ? [`model_reasoning_effort = ${tomlString(effort)}`] : []),
      "allow_login_shell = false",
      // Bind authentication before login/app-server startup, including on macOS.
      'cli_auth_credentials_store = "file"',
      // An isolated CODEX_HOME has no Windows sandbox selection. Codex rejects
      // restricted commands before process creation when that backend is disabled.
      // Restricted-token execution needs no host account or firewall provisioning.
      ...(platform === "win32" ? ['windows.sandbox = "unelevated"'] : []),
    ];
  if (config.providerId !== "openai" || bearerToken)
    lines.push(
      "",
      `[model_providers.${tomlString(config.providerId)}]`,
      `name = ${tomlString(config.providerId)}`,
      ...(baseUrlOverride || provider.baseUrl
        ? [`base_url = ${tomlString(baseUrlOverride ?? provider.baseUrl!)}`]
        : []),
      ...(provider.wireApi ? [`wire_api = ${tomlString(provider.wireApi)}`] : []),
      ...(provider.requiresOpenAiAuth === undefined && config.providerId !== "openai"
        ? ["requires_openai_auth = false"]
        : provider.requiresOpenAiAuth === undefined
          ? []
          : [`requires_openai_auth = ${provider.requiresOpenAiAuth}`]),
      `request_max_retries = ${String(daemonRuntimePolicy.defaultValue.runtime.codexProviderRequestMaxRetries)}`,
      `stream_max_retries = ${String(daemonRuntimePolicy.defaultValue.runtime.codexProviderStreamMaxRetries)}`,
      ...(headers
        ? [
            [
              "http_headers = { ",
              `${Object.entries(headers)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, value]) => `${tomlString(key)} = ${tomlString(value)}`)
                .join(", ")}`,
              " }",
            ].join(""),
          ]
        : []),
      ...(bearerToken && !provider.credentialHeader ? [`experimental_bearer_token = ${tomlString(bearerToken)}`] : []),
    );
  const temp = `${target}.${process.pid}.tmp`;
  // The leftover of a failed write here is a 0600 config carrying the broker bearer token,
  // and its name binds it to a pid that nothing else will look up. Whoever throws owns it.
  try {
    /* @gate-identity state-store/runtime-instance.provider-home */ writeFileSync(temp, `${lines.join("\n")}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    /* @gate-identity state-store/runtime-instance.provider-home */ renameSync(temp, target);
  } catch (error) {
    /* @gate-identity state-store/runtime-instance.provider-home */ rmSync(temp, { force: true });
    throw error;
  }
  chmodSync(target, 0o600);
}

export function writeZcodeConfig(target: string, config: RuntimeInstanceConfig, apiKey: string): void {
  const provider = runtimeProviderConfig(config),
    model = config.models[0]!,
    value = {
      provider: {
        [config.providerId]: {
          name: config.providerId,
          kind: "anthropic",
          options: { apiKey, baseURL: provider.baseUrl },
          enabled: true,
          models: { [model]: {} },
        },
      },
      model: { main: `${config.providerId}/${model}` },
    },
    temp = `${target}.${process.pid}.tmp`;
  try {
    /* @gate-identity state-store/runtime-instance.provider-home */ writeFileSync(
      temp,
      `${JSON.stringify(value, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    /* @gate-identity state-store/runtime-instance.provider-home */ renameSync(temp, target);
  } catch (error) {
    /* @gate-identity state-store/runtime-instance.provider-home */ rmSync(temp, { force: true });
    throw error;
  }
  chmodSync(target, 0o600);
}

export const deepseekHarnessApiKeyEnvironment = "HARNESS_DEEPSEEK_API_KEY";

function deepseekHarnessProviderId(config: RuntimeInstanceConfig): string {
  const provider = runtimeProviderConfig(config);
  return provider.wireApi ? config.providerId : "deepseek-official";
}

function deepseekHarnessModelTuple(model: string): readonly [string, string] | null {
  // Validate JSON string escapes before parsing so invalid model IDs need no catch path.
  const match =
    /^\[[ \t\r\n]*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")[ \t\r\n]*,[ \t\r\n]*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")[ \t\r\n]*\]$/u.exec(
      model,
    );
  if (!match) return null;
  const providerId: unknown = JSON.parse(match[1]!),
    modelId: unknown = JSON.parse(match[2]!);
  return typeof providerId === "string" && providerId.length > 0 && typeof modelId === "string" && modelId.length > 0
    ? [providerId, modelId]
    : null;
}

function deepseekHarnessModelMapping(
  config: RuntimeInstanceConfig,
  model: string,
): { providerModelId: string; acpModelOption: string } {
  if (config.kindId !== "deepseek-harness" || config.auth.mode !== "api-key")
    return { providerModelId: model, acpModelOption: model };
  const providerId = deepseekHarnessProviderId(config),
    tuple = deepseekHarnessModelTuple(model);
  if (tuple) {
    if (tuple[0] !== providerId)
      throw runtimeInstanceError(
        "invalid_runtime_model",
        `Model ${model} selects DeepSeek provider ${tuple[0]}, but runtime instance ${config.instanceId} uses ${providerId}.`,
      );
    return { providerModelId: tuple[1], acpModelOption: model };
  }
  return {
    providerModelId: model,
    acpModelOption: JSON.stringify([providerId, model]),
  };
}

export function deepseekHarnessAcpModelOption(config: RuntimeInstanceConfig, model: string): string {
  return deepseekHarnessModelMapping(config, model).acpModelOption;
}

export function writeDeepseekHarnessPatch(target: string, config: RuntimeInstanceConfig): void {
  const provider = runtimeProviderConfig(config),
    providerId = deepseekHarnessProviderId(config),
    defaultModel = deepseekHarnessModelMapping(config, config.defaultModel).providerModelId,
    models = [...new Set(config.models.map((model) => deepseekHarnessModelMapping(config, model).providerModelId))].map(
      (id) => ({ id }),
    ),
    patch = [
      { id: "agent-default-model", config: { provider: providerId, model: defaultModel } },
      { id: "acp", config: { provider: providerId, model: defaultModel } },
      provider.wireApi
        ? {
            id: "llm-pi-ai",
            config: {
              providers: {
                [providerId]: {
                  api: provider.wireApi,
                  ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
                  apiKeyEnv: deepseekHarnessApiKeyEnvironment,
                  displayName: providerId,
                  models,
                },
              },
            },
          }
        : {
            id: "llm-deepseek",
            config: {
              apiKeyEnv: deepseekHarnessApiKeyEnvironment,
              ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
              models,
            },
          },
    ],
    directory = path.dirname(target);
  /* @gate-identity state-store/runtime-instance.provider-home */ mkdirSync(directory, {
    recursive: true,
    mode: 0o700,
  });
  chmodSync(directory, 0o700);
  writeFileDurably(target, `${JSON.stringify(patch, null, 2)}\n`, 0o600);
}

export function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** The receipt's installation row: a witness minus the host paths the command contract keeps
 *  out of every runtime-instance reply. */
export function withoutHostPaths({
  executableEntryPath: _entry,
  executablePath: _path,
  ...installation
}: RuntimeInstallationWitness): RecordedRuntimeInstallation {
  return installation;
}

export function installationEntryMatches(installation: RuntimeInstallationWitness): boolean {
  if (!installation.executableEntryPath) return true;
  // A vanished entry reads as undefined rather than throwing; any other failure stays loud.
  const entry = statSync(installation.executableEntryPath, { throwIfNoEntry: false });
  return (
    entry !== undefined &&
    entry.isFile() &&
    (process.platform === "win32" || (entry.mode & 0o111) !== 0) &&
    realpathSync.native(installation.executableEntryPath) === installation.executablePath
  );
}

export function readRecordedInstallationsFile(
  installationsTarget: string,
): readonly RecordedRuntimeInstallation[] | null {
  if (!existsSync(installationsTarget)) return null;
  const value: unknown = JSON.parse(readFileSync(installationsTarget, "utf8"));
  if (
    !isRuntimeInstanceRecord(value) ||
    value.schema !== "runtime-installations/v1" ||
    !Array.isArray(value.installations) ||
    Object.keys(value).some((key) => !["schema", "installations"].includes(key))
  )
    throw runtimeInstanceError("invalid_runtime_installation_store", "Recorded runtime installations are invalid.");
  return value.installations as readonly RecordedRuntimeInstallation[];
}

export function authReadinessLabel(readiness: RuntimeAuthReadiness): string {
  if (readiness.code === "runtime_auth_not_checked") return "not-checked";
  return readiness.status === "ready" && readiness.basis === "metadata" ? "ready (metadata)" : readiness.status;
}

export function formatRuntimeInstanceListSummary(
  instances: readonly RuntimeInstanceSummary[],
  installations: readonly RecordedRuntimeInstallation[],
): string {
  return [
    "ID\tNAME\tKIND\tMODEL\tENABLED\tAUTH MODE\tCREDENTIAL SOURCE\tAVAILABLE MODELS\tLOGIN STATUS\tPERMISSION MODE\tMCP POLICY\tQUOTA",
    ...instances.map((instance) =>
      [
        instance.instanceId,
        instance.name,
        instance.kindId,
        instance.models.join(","),
        instance.enabled ? "enabled" : "disabled",
        instance.authMode,
        instance.credentialSource,
        instance.availableModels?.join(",") ?? "(not probed)",
        authReadinessLabel(instance.authReadiness),
        `${instance.permissionMode}`,
        instance.mcpPolicy ?? "unsupported",
        formatSubscriptionQuotaSummary(instance.quota),
      ].join("\t"),
    ),
    "",
    "INSTALLATION\tKIND\tVERSION\tOBSERVED AT",
    ...installations.map(
      ({ installationId, kindId, version, observedAt }) => `${installationId}\t${kindId}\t${version}\t${observedAt}`,
    ),
  ].join("\n");
}

export function formatRuntimeInstanceShowSummary(
  instanceId: string,
  instance: RuntimeInstanceSummary,
  modelCatalogReadiness?: RuntimeAuthReadiness,
): string {
  const prefix = modelCatalogReadiness
    ? `modelCatalog: ${modelCatalogReadiness.code ?? "ready"}${modelCatalogReadiness.hint ? ` · ${modelCatalogReadiness.hint}` : ""}\n`
    : "";
  return `${prefix}runtime-instance-show: ${instanceId}\ntier: ${instance.tier}\nmodels: ${instance.models.join(", ")}\navailableModels: ${instance.availableModels?.join(", ") ?? "(not probed)"}\ncredentialSource: ${instance.credentialSource}\nauth: ${authReadinessLabel(instance.authReadiness)}\npermissionMode: ${instance.permissionMode}\nmcpPolicy: ${instance.mcpPolicy ?? "unsupported"}${instance.quota ? `\nquota: ${formatSubscriptionQuotaSummary(instance.quota)}` : ""}`;
}

const RECLAIM_PERMISSION_RETRY_CODES = new Set<unknown>(["EACCES", "EPERM", "ENOTEMPTY"]);

function relaxEntryPermissions(entry: string): void {
  const stat = lstatSync(entry, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if ((stat.mode & 0o700) !== 0o700) chmodSync(entry, (stat.mode & 0o777) | 0o700);
    for (const child of readdirSync(entry)) relaxEntryPermissions(path.join(entry, child));
    return;
  }
  if (stat.isFile() && (stat.mode & 0o200) === 0) chmodSync(entry, (stat.mode & 0o777) | 0o200);
}

function attemptTempCleanup(operation: () => void): Error | null {
  try {
    operation();
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** Lists spawner-minted per-run session temp directory names across runtime instances. */
export function listRuntimeTempSessionIdsInRoot(
  instancesRoot: string,
  configs: readonly Pick<RuntimeInstanceConfig, "instanceId" | "isolationState">[],
  sessionPattern: RegExp,
): string[] {
  const runtimeSessionIds = new Set<string>();
  for (const config of configs) {
    for (const namespace of ["hooks", ...(config.isolationState === "enforced" ? ["tmp"] : [])]) {
      const instanceTmpRoot = path.join(instancesRoot, config.instanceId, namespace);
      if (!existsSync(instanceTmpRoot)) continue;
      for (const entry of readdirSync(instanceTmpRoot, { withFileTypes: true }))
        if (entry.isDirectory() && sessionPattern.test(entry.name)) runtimeSessionIds.add(entry.name);
    }
  }
  return [...runtimeSessionIds].sort();
}

/** Retries temp-directory cleanup once after relaxing owner modes strictly inside `target` without following symlinks. */
export function retryTempCleanupAfterRelaxingReadOnlyModes(target: string, operation: () => void): void {
  const firstError = attemptTempCleanup(operation);
  if (firstError === null) return;
  const code = (firstError as { readonly code?: unknown }).code;
  if (!RECLAIM_PERMISSION_RETRY_CODES.has(code)) throw firstError;
  relaxEntryPermissions(target);
  operation();
}
