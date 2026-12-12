import { runtimeKindIds } from "./agent-runtime.ts";
import type { EntityActionContract, EntityKindContract, EntitySdkExposure } from "./entity-kind-registry.ts";
import { stateStoresForKind } from "./entity-state-stores.ts";
import type { OntologyPolicyDeclaration, OntologyJudgmentDeclaration } from "./ontology-source.ts";
import { runtimeSubscriptionQuotaSchema } from "./runtime-subscription-quota.ts";

interface RuntimeOperatorSubscriptionInstance {
  readonly instanceId: string;
  readonly installationId: string;
  readonly enabled: boolean;
  readonly credentialSource: "operator" | "instance";
  readonly auth: { readonly mode: "subscription" | "api-key" };
}

interface RuntimeOperatorSubscriptionConflict {
  readonly installationId: string;
  readonly existingInstanceId: string;
  readonly conflictingInstanceId: string;
}

export function findRuntimeOperatorSubscriptionConflict(
  instances: readonly RuntimeOperatorSubscriptionInstance[],
): RuntimeOperatorSubscriptionConflict | null {
  const owners = new Map<string, string>();
  for (const instance of instances) {
    if (!instance.enabled || instance.auth.mode !== "subscription" || instance.credentialSource !== "operator")
      continue;
    const existingInstanceId = owners.get(instance.installationId);
    if (existingInstanceId !== undefined && existingInstanceId !== instance.instanceId)
      return {
        installationId: instance.installationId,
        existingInstanceId,
        conflictingInstanceId: instance.instanceId,
      };
    owners.set(instance.installationId, instance.instanceId);
  }
  return null;
}

export interface RuntimeInstanceAccountCut {
  readonly instanceId: string;
  readonly installationId: string;
  readonly credentialSource: "operator" | "instance";
  readonly authMode: "subscription" | "api-key";
  readonly credentialRef?: string;
  readonly revision: number;
}

interface RuntimeInstanceAccountIdentity {
  readonly instanceId: string;
  readonly installationId: string;
  readonly credentialSource: "operator" | "instance";
  readonly auth: { readonly mode: "subscription" | "api-key"; readonly credentialRef?: string };
}

export function runtimeInstanceAccountCutMatches(
  current: RuntimeInstanceAccountIdentity,
  cut: RuntimeInstanceAccountCut,
  revision: number,
): boolean {
  return (
    current.instanceId === cut.instanceId &&
    revision === cut.revision &&
    current.installationId === cut.installationId &&
    current.credentialSource === cut.credentialSource &&
    current.auth.mode === cut.authMode &&
    (cut.authMode !== "api-key" || current.auth.credentialRef === cut.credentialRef)
  );
}

interface RuntimeModelCatalog {
  readonly kindId?: string;
  readonly models: readonly string[];
  readonly availableModels?: readonly string[];
  readonly credentialSource?: "operator" | "instance";
}

function observedModels(instance: RuntimeModelCatalog): readonly string[] {
  const available = new Set(instance.availableModels?.map((model) => model.toLowerCase()));
  return instance.models.filter((model) => available.has(model.toLowerCase()));
}

/** Codex model/list may lag exec. Only authored choices can be dispatched. */
export function runtimeInstanceDispatchModels(instance: RuntimeModelCatalog): readonly string[] {
  if (instance.availableModels === undefined) return instance.credentialSource === "instance" ? [] : instance.models;
  if (instance.kindId === "codex") return instance.models;
  const observed = observedModels(instance);
  return observed.length === 0 && instance.credentialSource !== "instance" ? instance.models : observed;
}

export function runtimeInstanceModelCatalogWarning(
  instance: RuntimeModelCatalog & { readonly instanceId: string },
): string {
  if (instance.availableModels === undefined) return "";
  const observed = observedModels(instance);
  if (observed.length === instance.models.length) return "";
  const missing = instance.models.filter((model) => !observed.includes(model));
  return (
    `Warning: ${instance.instanceId} configured models=${JSON.stringify(instance.models)}, ` +
    `probed availableModels=${JSON.stringify(instance.availableModels)}. ` +
    (observed.length === 0 ? "Empty intersection. " : `Missing ${JSON.stringify(missing)}. `) +
    (instance.kindId === "codex"
      ? "Check for a stale model_catalog_json override or catalog lag. "
      : "Check account access or catalog lag. ") +
    `Refresh with ha runtime instance show ${instance.instanceId} --probe.`
  );
}

export const runtimeInstanceAccountJudgments = [
  {
    id: "runtime-instance-account-model-eligibility",
    symbol: "packages/kernel/src/domain/runtime-instance-contract.ts#runtimeInstanceDispatchModels",
    inputs: ["RuntimeInstance kindId, authored models, observed availableModels and credentialSource"],
    output: "readonly string[]",
    failureCodes: ["invalid_runtime_model"],
    explain:
      "dec_DA1602487428A58E8B446ECE38/CH2: Refresh never authors choices. Independent accounts require a probe. Codex model/list is advisory because it can lag exec. Other accounts use the intersection except that an empty intersection keeps operator-login choices. Warn on missing configured models.",
    consumers: [
      "packages/daemon/src/daemon-host/agent-runtime-instance-store.ts",
      "packages/daemon/src/daemon-host/runtime-instance-selection.ts",
      "packages/daemon/src/daemon-host/runtime-spawn-mission.ts",
    ],
    sources: [],
  },
  {
    id: "operator-subscription-instance-uniqueness",
    symbol: "packages/kernel/src/domain/runtime-instance-contract.ts#findRuntimeOperatorSubscriptionConflict",
    inputs: ["readonly RuntimeOperatorSubscriptionInstance[]"],
    output: "RuntimeOperatorSubscriptionConflict | null",
    failureCodes: ["runtime_operator_instance_exists"],
    explain:
      "An installation can have at most one enabled subscription RuntimeInstance inheriting operator credentials; instance credentials and disabled rows do not consume the slot.",
    consumers: ["packages/daemon/src/daemon-host/agent-runtime-instance-store.ts"],
    sources: [],
  },
  {
    id: "runtime-instance-account-cut-current",
    symbol: "packages/kernel/src/domain/runtime-instance-contract.ts#runtimeInstanceAccountCutMatches",
    inputs: ["RuntimeInstance account identity", "RuntimeInstance account cut", "current revision"],
    output: "boolean",
    failureCodes: ["runtime_instance_probe_stale"],
    explain:
      "Asynchronous account probe results may update readiness, models or quota health only while the instance's installation, credential identity and revision still match the captured cut.",
    consumers: ["packages/daemon/src/daemon-host/agent-runtime-instance-store.ts"],
    sources: [],
  },
  {
    id: "runtime-subscription-quota-exhausted",
    symbol: "packages/kernel/src/domain/runtime-subscription-quota.ts#findExhaustedSubscriptionQuotaWindow",
    inputs: ["RuntimeSubscriptionQuotaV1", "optional current ISO timestamp", "optional instance models"],
    output: "{ window: RuntimeQuotaWindowV1; resetAt: string } | null",
    failureCodes: ["quota_exhausted"],
    explain:
      "dec_DA1602487428A58E8B446ECE38/CH1: selects the effective future reset timestamp when applicable subscription quota windows are exhausted without blocking healthy accounts, inapplicable buckets, or mixed-model instances with remaining capacity.",
    consumers: [
      "packages/daemon/src/daemon-host/agent-runtime-instance-store.ts",
      "packages/daemon/src/daemon-host/runtime-spawn-mission.ts",
      "packages/gui/src/renderer/components/runtime/RuntimeQuotaPanel.tsx",
    ],
    sources: [],
  },
] as const satisfies readonly OntologyJudgmentDeclaration[];

/** dec_DA1602487428A58E8B446ECE38/CH3: orthogonal priority and same-tier scheduling. */
const runtimeInstanceSchedulingPolicy = {
  id: "runtime-instance-scheduling",
  ownerRef: "runtime-instance",
  unit: "priority tier, same-tier strategy and node-local activity",
  bounds:
    "Model eligibility follows runtime-instance-account-model-eligibility. Independent accounts require a probe. Empty authored choices are allowed only for disabled independent subscription bootstrap; observed catalogs stay non-empty. Tier is an integer 1..9 (default 1), lower first after local model and health admission. Agent selectionStrategy overrides repository selectionStrategy (default sticky). Sticky prefers the first idle instance; lru minimizes this node's starting, active and unproven-stop attempt count across all repository/Fleet runtime owners, then O(1) node-local dispatch sequence. Selection never queries repository lifecycle or dispatch history for load. Recovery seeds existing bounded, owner-fenced local candidates before session/auth I/O. Activity is removed only for proven_stopped or explicit no-process start rejection; settlement alone does not prove a process stopped. Explicit pins and resumed sessions retain instance affinity. Model catalog exact/case-insensitive spelling resolves launch compatibility within an admitted pool.",
  defaultValue: { tier: 1, selectionStrategy: "sticky" },
  version: 2,
  scope: "RuntimeInstance, Agent scheduling configuration and dispatch receipts",
  reason: "Keep model isolation, cross-tier spillover and user-selected scheduling on the existing dispatch path.",
  fixtures: [
    "packages/daemon/test/runtime-tier-selection.test.ts",
    "packages/daemon/test/runtime-tier-store.integration.test.ts",
    "packages/daemon/test/runtime-node-load.integration.test.ts",
    "packages/daemon/test/runtime-node-load-resume.integration.test.ts",
    "packages/daemon/test/runtime-spawn-ownership.test.ts",
    "packages/cli/test/runtime-scheduling-command.test.ts",
  ],
  sources: [
    "policy:packages/daemon:packages/daemon/src/daemon-host/agent-runtime-instance-config.ts#normalizeModels:d7c6d4ad981133616fc1646f440138f9",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-spawn-adoption.ts#restoreRuntime:9a0e6b07a57082633ca0700fd2858b72",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-spawn-control.ts#cancelRuntime:e24c7b6e0a3bb22504cd1592af1366a0",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-spawn-control.ts#cancelRuntime:a22f56098e090c4d5670656446639576",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-instance-contract.ts#runtimeInstanceSchedulingPolicy.defaultValue.tier:821bfe01a65244f10d540222f09916f6",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-instance-contract.ts#runtimeInstanceSchedulingPolicy.defaultValue.selectionStrategy:a1358bf6095dc99e7266a6ad3a0ba520",
    "policy:packages/daemon:packages/daemon/src/daemon-host/agent-entities.ts#prepareAgentEntityInstall:c886eed6aa5d25854112e316ac7c5d46",
    "policy:packages/daemon:packages/daemon/src/daemon-host/agent-entities.ts#readAgentEntityDeclarationSource:caa2b93af60d561b44f2daf90459e33d",
    "policy:packages/daemon:packages/daemon/src/daemon-host/agent-entities.ts#readAgentEntityDeclarationSource.withOverride:8d72fef5d37afb67c4fa9bea0ad08c5c",
    "policy:packages/daemon:packages/daemon/src/daemon-host/protocol/daemon-protocol-action-routes.ts#runtimeInstanceMethods.params.payload.tier:acc03c13c18f8ae274913e40e4974761",
    "policy:packages/daemon:packages/daemon/src/daemon-host/protocol/daemon-protocol-action-routes.ts#runtimeInstanceMethods.params.payload.tier:acc03c13c18f8ae274913e40e4974761:2",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-instance-selection.ts#selectedRuntimeInstance:d9cf1d8e11919da4fa3d563e8d4731fb",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-instance-selection.ts#selectedRuntimeInstance:ff84d5a340b1c772396d64135e813469",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-instance-selection.ts#selectedRuntimeInstance:59c9fa40bfeef57ba7414a47635803af",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-spawn-mission.ts#resolveRuntimeInstanceCandidates:3f710d903f1a5de859753fc2d07b6038",
    "policy:packages/kernel:packages/kernel/src/domain/agent-squad-schema.ts#AGENT_DECLARATION_V1_SCHEMA.properties.selectionStrategy:86b9a384d9a86765a572550bcfdc8817",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-instance-contract.ts#runtimeInstanceSchema.properties.tier:bc69ddc1fd8c37f9832f20846ad21031",
  ].map((candidateId) => ({ candidateId, route: "runtime-instance scheduling" })),
} as const satisfies OntologyPolicyDeclaration;

/** dec_DA1602487428A58E8B446ECE38/CH1: read-only subscription quota probe budgets. */
export const runtimeSubscriptionQuotaPolicy = {
  id: "runtime-subscription-quota-probe",
  ownerRef: "runtime-instance",
  unit: "milliseconds / attempts",
  bounds:
    "Read-only subscription quota HTTP probes enforce redirect:error and cap requests at 15000ms. Non-interactive macOS Keychain fallback lookups cap at 2000ms. Read-only CLI credential file reads retry at most twice (3 total attempts) separated by 50ms without mutating CLI credential files.",
  defaultValue: {
    httpTimeoutMs: 15_000,
    keychainReadTimeoutMs: 2_000,
    credentialReadAttempts: 3,
    credentialReadRetryDelayMs: 50,
  },
  version: 1,
  scope: "RuntimeInstance read-only subscription quota probing and schema",
  reason:
    "Declare the read-only quota HTTP timeout and partial-write credential retry budgets once on the runtime-instance entity contract.",
  fixtures: [
    "packages/kernel/test/runtime-subscription-quota.test.ts",
    "packages/daemon/test/runtime-subscription-quota-probe.integration.test.ts",
  ],
  sources: [
    "policy:packages/kernel:packages/kernel/src/domain/runtime-subscription-quota.ts#runtimeSubscriptionQuotaSchema.properties.credits.properties.limit:561ca50d45e063b5f94e0d46b951b60a",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-subscription-quota.ts#runtimeSubscriptionQuotaSchema.properties.credits.properties.unlimited:aeb38062c6f16df69f2e77383fadf06a",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-subscription-quota.ts#validRuntimeSubscriptionQuota:799b1e77909a78c9ab437654331a87c5",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-instance-contract.ts#runtimeSubscriptionQuotaPolicy.defaultValue.httpTimeoutMs:1cdff304a559d7ba9f814b5ee3483b44",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-instance-contract.ts#runtimeSubscriptionQuotaPolicy.defaultValue.keychainReadTimeoutMs:b1bfba8c9c523b10bbb9185fdfd9345e",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-instance-contract.ts#runtimeSubscriptionQuotaPolicy.defaultValue.credentialReadAttempts:81246ed60d1cf8f23b1ebeb4a9c73963",
    "policy:packages/kernel:packages/kernel/src/domain/runtime-instance-contract.ts#runtimeSubscriptionQuotaPolicy.defaultValue.credentialReadRetryDelayMs:cf49d065af3e487c044efb7455becd55",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-subscription-quota-probe.ts#readClaudeMacOsKeychainCredentials.lookup.userInteractionAllowed:d4f92b820b86ad1e748567f64c0a7f3c",
    "policy:packages/daemon:packages/daemon/src/daemon-host/runtime-subscription-quota-probe.ts#readJsonFileReadOnly:c22f3094b5d2319b7f1265c430e53f65",
    "policy:packages/daemon:packages/daemon/src/daemon-host/agent-runtime-instance-store.ts#openRuntimeInstanceStore.authStatus.result:8ed210046ca5bd996ec03ac4ba76f907",
  ].map((candidateId) => ({ candidateId, route: "runtime-instance subscription quota" })),
} as const satisfies OntologyPolicyDeclaration;

export const runtimeInstanceSchema = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema" as const,
  $id: "runtime-instance/v1",
  type: "object" as const,
  properties: {
    instanceId: { type: "string" as const, pattern: "^[a-z0-9][a-z0-9-]{0,63}$", description: "Instance ID." },
    name: { type: "string" as const, minLength: 1, description: "Operator-facing instance name." },
    kindId: { type: "string" as const, enum: runtimeKindIds, description: "Built-in runtime adapter kind." },
    enabled: { type: "boolean" as const, description: "Whether this instance is enabled." },
    tier: {
      type: "integer" as const,
      minimum: 1,
      maximum: 9,
      default: 1,
      description: "Priority tier; lower tiers dispatch first.",
    },
    credentialSource: {
      type: "string" as const,
      enum: ["operator", "instance"] as const,
      description: "Whether a subscription instance inherits operator credentials or owns an isolated login.",
    },
    availableModels: {
      type: "array" as const,
      items: { type: "string" as const },
      description: "Models observed in this runtime instance's own credential environment.",
    },
    quota: runtimeSubscriptionQuotaSchema,
  },
  required: ["instanceId", "name", "kindId", "enabled", "credentialSource"],
  additionalProperties: true,
});

export function createRuntimeInstanceActionCatalog(input: {
  readonly identity: EntityKindContract["id"];
  readonly noSdkExposure: EntitySdkExposure;
  readonly entityAction: (
    kind: string,
    identity: EntityKindContract["id"],
    id: string,
    sdkExposure: EntitySdkExposure,
    execution: NonNullable<EntityActionContract["execution"]>,
  ) => EntityActionContract;
  readonly executionContract: (ingress: string, read: boolean) => NonNullable<EntityActionContract["execution"]>;
}): NonNullable<EntityKindContract["actionCatalog"]> {
  const action = (id: string, ingress: string, read = false) =>
    input.entityAction(
      "runtime-instance",
      input.identity,
      id,
      input.noSdkExposure,
      input.executionContract(ingress, read),
    );
  return Object.freeze({
    ref: "daemon/runtime-instance/v1",
    actions: Object.freeze([
      action("create", "runtime-instance-create"),
      action("update", "runtime-instance-update"),
      action("delete", "runtime-instance-delete"),
      action("probe", "runtime-instance-show", true),
    ]),
  });
}

export function createRuntimeInstanceKindContract(input: {
  readonly typeFields: Omit<
    EntityKindContract,
    | "kind"
    | "schema"
    | "relations"
    | "canonicalProjection"
    | "stateStores"
    | "statusVocabulary"
    | "actionCatalog"
    | "entityStore"
    | "authoring"
    | "sdkExposure"
  >;
  readonly actionCatalog: NonNullable<EntityKindContract["actionCatalog"]>;
  readonly noSdkExposure: EntitySdkExposure;
}): EntityKindContract {
  return {
    kind: "runtime-instance",
    ...input.typeFields,
    judgments: runtimeInstanceAccountJudgments,
    policies: [runtimeInstanceSchedulingPolicy, runtimeSubscriptionQuotaPolicy],
    schema: runtimeInstanceSchema,
    relations: { directions: [], edges: [] },
    canonicalProjection: null,
    stateStores: stateStoresForKind("runtime-instance"),
    statusVocabulary: [
      { field: "status", words: ["enabled", "disabled"] },
      { field: "kindId", words: runtimeKindIds },
    ],
    actionCatalog: input.actionCatalog,
    entityStore: null,
    authoring: null,
    sdkExposure: input.noSdkExposure,
  };
}
