import { agentRuntimeSessionGroupStatusWords } from "@harness-anything/kernel/internal/domain/client-view-status.ts";
import { validRuntimeInstanceTier } from "@harness-anything/kernel/internal/domain/runtime-instance-scheduling.ts";
import {
  validRuntimeSubscriptionQuota,
  type RuntimeSubscriptionQuotaV1,
} from "@harness-anything/kernel/internal/domain/runtime-subscription-quota.ts";
import type { RuntimeLiveness } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import type { DispatchAttemptOutcome } from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import type { LeasePhase } from "@harness-anything/kernel/internal/domain/execution.ts";
import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import type * as ProjectionStatus from "@harness-anything/kernel/internal/domain/task-read-set.ts";
import {
  validDispatchLifecycleSummary,
  validEffectivePermissionMode,
  validPermissionModeSource,
  validRequestedPermissionMode,
  validTaskDispatchRow,
} from "./protocol/daemon-protocol-validate-relation-query.ts";
import {
  agentRuntimeUnattributedGroupKeys,
  type AgentRuntimeUnattributedGroupKey,
} from "./protocol/daemon-protocol-vocabulary.ts";
import type { TaskDispatchRow } from "./protocol/task-dispatch-contract.ts";
import type {
  DispatchLifecycleSummary,
  EffectiveRuntimePermissionMode,
  EffectiveRuntimePermissionModeSource,
  RuntimeLaunchPermissionMode,
} from "@harness-anything/kernel";
import type { RuntimeCapabilitySupport } from "../runtime-engine/runtime-inventory-types.ts";
import { isRuntimeMcpPolicy } from "../runtime-engine/runtime-inventory.ts";
import type {
  ActorIdentity,
  AgentDefinitionSnapshot,
  AgentRuntimeEventV1,
  RuntimeControlReceiptStatus,
  RuntimeInstallationState,
  RuntimeSessionSemanticState,
} from "@harness-anything/kernel";
import { validAgentRuntimeAttemptChain, type AgentRuntimeAttemptChainDto } from "./runtime-attempt-contract.ts";
import type { ProviderUnreachableEvidence } from "./protocol/task-dispatch-contract.ts";
export type { AgentRuntimeAttemptChainDto } from "./runtime-attempt-contract.ts";
export type { AgentRuntimeTargetV1, RuntimeInstallationState } from "@harness-anything/kernel";

export interface AgentRuntimeInstallationDto {
  readonly installationId: string;
  readonly kindId: string;
  readonly protocolFamily: string;
  readonly version: string;
  readonly attachCapability: "supported" | "unsupported";
  readonly lastObservedAt: string;
}
interface AgentRuntimeInstanceCommonDto {
  readonly schemaVersion: 2;
  readonly instanceId: string;
  readonly name: string;
  readonly installationId: string;
  readonly providerId: string;
  readonly models: readonly string[];
  readonly availableModels?: readonly string[];
  readonly quota?: RuntimeSubscriptionQuotaV1;
  readonly defaultModel: string;
  readonly enabled: boolean;
  /** Optional only for previous-version peer DTOs; the node emits the effective default 1. */
  readonly tier?: number;
  readonly credentialSource: "operator" | "instance";
  readonly permissionMode: "bypass" | "workspace-write" | "read-only" | null;
  readonly mcpPolicy?: "disabled" | "inherit" | null;
  readonly authMode: "subscription" | "api-key";
  readonly authState: OperationalStatus.RuntimeAuthState;
  readonly authReadiness: {
    readonly status: OperationalStatus.RuntimeAuthReadinessStatus;
    readonly code: string | null;
    readonly hint: string | null;
    /** `"metadata"` observes local auth state; `"provider"` observes a completed authenticated request. */
    readonly basis?: "metadata" | "provider";
  };
  readonly hostingCredentialState?: "configured";
  readonly isolationState: OperationalStatus.RuntimeIsolationState;
  readonly configuration: Readonly<Record<string, unknown>>;
  /** Current HA integration capabilities, from the built-in provider declaration. */
  readonly capabilities?: Readonly<Record<string, RuntimeCapabilitySupport>>;
}
export interface AgentRuntimeInstanceDto extends AgentRuntimeInstanceCommonDto {
  readonly kindId: string;
  readonly providerHealth?: {
    readonly nodeId: string;
    readonly failureStreak: number;
    readonly cooldownUntil: string | null;
    readonly frozen: boolean;
    readonly frozenUntil: string | null;
    readonly reason: string | null;
    readonly lastFailureAt: string | null;
    readonly lastResetAt: string | null;
    readonly quotaExhaustedUntil?: string | null;
    readonly quotaObservedAt?: string | null;
  };
}
export interface AgentRuntimeAssociationDto {
  readonly taskId: string;
  readonly executionId: string;
  readonly holder: { readonly personId: string; readonly executorId: string | null } | null;
  readonly lease: { readonly phase: LeasePhase; readonly expiresAt: string } | null;
}
export interface AgentRuntimeInstallationErrorDto {
  readonly code: "runtime_installation_not_found";
  readonly hint: string;
}
/** An empty target set accepts every runtime kind; otherwise the instance kind must appear as a row. */
export const agentRuntimeKindMatches = (
  runtimes: readonly { readonly type: string }[],
  kindId: AgentRuntimeInstanceDto["kindId"],
): boolean => runtimes.length === 0 || runtimes.some((target) => target.type === kindId);
/** The declaration row binding a runtime kind, used to resolve that kind's declared model. */
export const agentRuntimeTargetForKind = <T extends { readonly type: string }>(
  runtimes: readonly T[],
  kindId: AgentRuntimeInstanceDto["kindId"],
): T | undefined => runtimes.find((target) => target.type === kindId);
export const agentRuntimeTargetSummary = (runtimes: readonly { readonly type: string }[]): string =>
  runtimes.length === 0 ? "any" : runtimes.map((target) => target.type).join(", ");
/**
 * How well one instance's model catalog answers a declared model: 3 when the exact string is
 * listed, 2 when only a case-insensitive spelling is (providers publish `Deepseek-V4.1-Flash`
 * where a declaration writes `deepseek-v4.1-flash`), and 0 when absent.
 *
 * Model ids are provider identifiers, so the resolver does not infer compatibility from a shared
 * vendor or version prefix.
 */
export type AgentRuntimeModelMatchTier = 0 | 2 | 3;
export interface AgentRuntimeModelResolution {
  readonly model: string;
  readonly tier: Exclude<AgentRuntimeModelMatchTier, 0>;
}
function modelIntent(value: string): string {
  // ACP providers may serialize a provider/model choice as ["provider", "model"], while an
  // instance catalog exposes only the model id. Resolve that authored intent against the leaf id.
  return /^\[\s*"[^"]+"\s*,\s*"([^"]+)"\s*\]$/u.exec(value)?.[1] ?? value;
}
/** The sole implementation for exact and case-insensitive model resolution. */
export const agentRuntimeModelResolution = (
  models: readonly string[],
  requested: string | undefined,
): AgentRuntimeModelResolution | null => {
  if (requested === undefined) return null;
  if (models.includes(requested)) return { model: requested, tier: 3 };
  const intent = modelIntent(requested);
  if (models.includes(intent)) return { model: intent, tier: 3 };
  const foldedRequest = requested.toLowerCase(),
    caseInsensitiveRequest = models.find((model) => model.toLowerCase() === foldedRequest);
  if (caseInsensitiveRequest !== undefined) return { model: caseInsensitiveRequest, tier: 2 };
  const foldedIntent = intent.toLowerCase(),
    caseInsensitive = models.find((model) => model.toLowerCase() === foldedIntent);
  if (caseInsensitive !== undefined) return { model: caseInsensitive, tier: 2 };
  return null;
};
export const agentRuntimeModelTier = (
  models: readonly string[],
  requested: string | undefined,
): AgentRuntimeModelMatchTier =>
  requested === undefined ? 3 : (agentRuntimeModelResolution(models, requested)?.tier ?? 0);
/** Whether an instance's catalog can serve the requested model at all (any tier above zero). */
export const agentRuntimeModelMatches = (models: readonly string[], requested: string | undefined): boolean =>
  agentRuntimeModelTier(models, requested) > 0;
/**
 * The catalog entry chosen for a request; the instance store validates its model list verbatim.
 */
export const agentRuntimeModelSpelling = (models: readonly string[], requested: string): string | null => {
  return agentRuntimeModelResolution(models, requested)?.model ?? null;
};
/** Every declared runtime row pins a model, so no dispatch can land on an instance default. */
export const agentDeclaresExplicitModels = (
  runtimes: readonly { readonly type: string; readonly model?: string }[],
): boolean => runtimes.length > 0 && runtimes.every((target) => target.model !== undefined);
export interface AgentRuntimeSessionMetricsDto {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly toolCallCount: number;
  readonly compacted: boolean | null;
  /** True when the provider reports no token usage, so the counters mean absence, not consumption. */
  readonly usageUnavailable: boolean;
}
/** Provider-reported context-window fill: the numbers a window meter may divide. */
export interface AgentRuntimeSessionContextDto {
  readonly usedTokens: number;
  readonly windowTokens: number;
}
export interface AgentRuntimeControlReceiptDto {
  readonly action: "steer";
  readonly controlRequestId: string;
  readonly requestOpId: string;
  readonly status: RuntimeControlReceiptStatus;
  readonly dispatchId?: string;
  readonly steerVersion?: number;
  readonly reasonCode?: string;
  readonly message?: string;
  readonly occurredAt: string;
}
export type AgentRuntimeChildProcessCategory = "test" | "download" | "build" | "other";
export interface AgentRuntimeRecentCommandDto {
  readonly command: string;
  readonly repeatCount: number;
  readonly lastObservedAt: string;
}
export interface AgentRuntimeChildProcessDto {
  readonly pid: number;
  readonly command: string;
  readonly category: AgentRuntimeChildProcessCategory;
}
export interface AgentRuntimeActiveChildProcessesDto {
  readonly available: boolean;
  readonly processes: readonly AgentRuntimeChildProcessDto[];
}
export interface AgentRuntimeSessionProgressSummaryDto {
  readonly elapsedSec: number;
  readonly sinceLastWorktreeChangeSec: number | null;
  readonly recentCommands: readonly AgentRuntimeRecentCommandDto[];
  readonly suspectedPollingLoop: boolean;
  readonly activeChildProcesses: AgentRuntimeActiveChildProcessesDto;
}
export interface AgentRuntimeSessionDto {
  /** Absent only on previous-version peers; remove optionality 2026-12-07. */
  readonly lifecycle?: DispatchLifecycleSummary;
  readonly runtimeSessionId: string;
  /** Absent on previous peers that have not negotiated the session DTO extension. */
  readonly nodeId?: string | null;
  readonly providerSessionId: string | null;
  readonly instanceId: string;
  readonly installationId: string;
  readonly kindId: string;
  /** Omitted while the referenced installation is still witnessed, preserving the established DTO bytes. */
  readonly installationState?: Exclude<RuntimeInstallationState, "present">;
  readonly installationError?: AgentRuntimeInstallationErrorDto;
  /** Latest dispatch-stream consumption metrics; omitted until the worker emits them. */
  readonly metrics?: AgentRuntimeSessionMetricsDto;
  /** Context-window fill the provider itself reported; omitted when it reports no window, so
   * the renderer draws no percentage rather than guessing a default. */
  readonly context?: AgentRuntimeSessionContextDto;
  readonly definitionSnapshotRef: string;
  readonly definitionSnapshot: AgentDefinitionSnapshot | null;
  readonly definitionSnapshotPersisted: boolean;
  /** @deprecated Observation display only; remove 2026-12-07. */
  readonly liveness: RuntimeLiveness;
  /** @deprecated Previous display word; remove 2026-12-07. */
  readonly semanticState?: RuntimeSessionSemanticState;
  /** Absent only on previous-version peers; remove optionality 2026-12-07. */
  readonly effectivePermissionMode?: EffectiveRuntimePermissionMode;
  /** Absent only on previous-version peers; remove optionality 2026-12-07. */
  readonly requestedPermissionMode?: RuntimeLaunchPermissionMode | null;
  /** Absent only on previous-version peers; remove optionality 2026-12-07. */
  readonly permissionModeSource?: EffectiveRuntimePermissionModeSource;
  readonly attachCapability: "supported" | "unsupported";
  readonly streamCursor: string | null;
  readonly associations: readonly AgentRuntimeAssociationDto[];
  readonly attemptChain?: AgentRuntimeAttemptChainDto;
  readonly controlReceipts?: readonly AgentRuntimeControlReceiptDto[];
  readonly progressSummary?: AgentRuntimeSessionProgressSummaryDto;
  readonly activity: {
    readonly lastObservedAt: string;
    readonly outcome: DispatchAttemptOutcome | null;
    readonly exitCode: number | null;
    readonly resultRef: string | null;
    readonly missingEvidence: "exit-code-and-result" | "exit-code" | "result" | null;
    readonly reasonCode?: string;
    readonly cancelledBy?: ActorIdentity;
    /** Present only while a live session is judged stuck on an unreachable provider. */
    readonly providerUnreachable?: ProviderUnreachableEvidence;
  };
}
export function agentRuntimeInstallationState(
  session: Pick<AgentRuntimeSessionDto, "installationState">,
): RuntimeInstallationState {
  return session.installationState ?? "present";
}
export interface AgentRuntimeLifecycleDto {
  readonly cursor: string;
  readonly runtimeSessionId: string;
  readonly type: AgentRuntimeEventV1["type"];
  readonly occurredAt: string;
}
export type AgentRuntimeOverviewResult = {
  readonly ok: true;
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly installations: readonly AgentRuntimeInstallationDto[];
  readonly instances: readonly AgentRuntimeInstanceDto[];
  readonly sessions: readonly AgentRuntimeSessionDto[];
  readonly page?: {
    readonly limit: number;
    readonly cursor: string | null;
    readonly nextCursor: string | null;
    readonly remainingCount: number | null;
  };
  readonly watermark: number;
  readonly sourceRevision: number;
};
/** The daemon-authoritative terminal verdict for one runtime session: outcome, receipt exit code,
 * and the failure code/reason a transport renders verbatim. Null until the session settles. */
export interface AgentRuntimeSettlement {
  readonly outcome: DispatchAttemptOutcome;
  readonly exitCode: number;
  readonly code: string | null;
  readonly reason: string | null;
}
export interface AgentRuntimeControlReceiptsPageDto {
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}
export type AgentRuntimeSessionResult = {
  readonly ok: true;
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly session: AgentRuntimeSessionDto;
  readonly result: { readonly ref: string; readonly text: string } | null;
  readonly settlement: AgentRuntimeSettlement | null;
  readonly controlReceiptsPage?: AgentRuntimeControlReceiptsPageDto;
  readonly watermark: number;
  readonly sourceRevision: number;
};
export type AgentRuntimeEventsResult = {
  readonly ok: true;
  readonly runtimeSessionId: string;
  readonly events: readonly AgentRuntimeLifecycleDto[];
  readonly cursor: string;
  /** End of the projection snapshot that supplied this page; it never describes a newer canonical-store cut. */
  readonly sourceCursor: string;
  /** Whether this page reached sourceCursor within that same projection snapshot. */
  readonly done: boolean;
};
export type AgentRuntimeSessionGroupBy = "task" | "squad" | "agent" | "day";
export type AgentRuntimeSessionGroupKind = AgentRuntimeSessionGroupBy | "decision" | "unattributed";
export type AgentRuntimeSessionGroupStatus = RuntimeSessionSemanticState | "unknown" | "blocked" | "lost";
/**
 * The runtime value half of `AgentRuntimeSessionGroupStatus`, so the status filter admits exactly
 * the words the group DTO can report. The kernel domain owns the frozen word list; the exactness
 * witness below pins both halves together at compile time.
 */
export { agentRuntimeSessionGroupStatusWords };
export const agentRuntimeSessionGroupStatusWordsAreExact: [
  AgentRuntimeSessionGroupStatus,
  (typeof agentRuntimeSessionGroupStatusWords)[number],
] extends [(typeof agentRuntimeSessionGroupStatusWords)[number], AgentRuntimeSessionGroupStatus]
  ? true
  : never = true;
/**
 * A session lands outside every named group for one of three reasons, and they are not the same
 * question for the operator: no task binding, a dispatch row that names no squad, or no dispatch
 * row at all (a direct session, or one dispatched on another node — dispatch rows are node-local
 * while sessions replicate). One bucket labelled "Unattributed" said all three at once.
 */
export { agentRuntimeUnattributedGroupKeys, type AgentRuntimeUnattributedGroupKey };
export interface AgentRuntimeSessionGroupRoundDto {
  readonly runtimeSessionId: string;
  readonly dispatchId: string | null;
  readonly agentName: string | null;
  readonly instanceId: string;
  readonly status: AgentRuntimeSessionGroupStatus;
  readonly classification?:
    | "provider_fault"
    | "provider_quota"
    | "worker_stop"
    | "dispatch_stalled"
    | "awaiting_ruling"
    | "needs_attention"
    | "gate_red"
    | "completed_without_final_text"
    | null;
  readonly reason?: string | null;
  readonly startedAt: string;
}
export interface AgentRuntimeSessionGroupDto {
  /** Attribution of the latest round, when it has a dispatch. */
  readonly personId?: string | null;
  readonly nodeId?: string | null;
  readonly key: string;
  readonly kind: AgentRuntimeSessionGroupKind;
  readonly label: string;
  readonly taskId?: string;
  readonly decisionId?: string;
  readonly squadId?: string;
  readonly agentId?: string;
  readonly day?: string;
  readonly latestStatus: AgentRuntimeSessionGroupStatus;
  readonly latestActivityAt: string;
  readonly runningCount: number;
  readonly sessionCount: number;
  readonly roundCount: number;
  readonly latestRound: AgentRuntimeSessionGroupRoundDto | null;
}
export type AgentRuntimeSessionGroupsResult = {
  readonly ok: true;
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly groups: readonly AgentRuntimeSessionGroupDto[];
  /** Declared identity for the requested lease sessions, from repository runtime dispatch events. */
  readonly sessionAgents: readonly {
    readonly runtimeSessionId: string;
    readonly agentId: string;
    readonly label: string;
  }[];
  readonly totals: { readonly groups: number; readonly sessions: number };
  readonly truncated: boolean;
  readonly watermark: number;
  readonly sourceRevision: number;
};
export type AgentRuntimeSessionGroupMembersResult = {
  readonly ok: true;
  readonly status: ProjectionStatus.ReadSetProjectionCut["status"];
  readonly groupKey: AgentRuntimeUnattributedGroupKey;
  readonly groupBy: AgentRuntimeSessionGroupBy;
  readonly dispatches: readonly TaskDispatchRow[];
  readonly sessions: readonly AgentRuntimeSessionDto[];
  readonly watermark: number;
  readonly sourceRevision: number;
};
export function successfulAgentRuntimeResult(value: AgentRuntimeSessionResult): string | null {
  return value.session.activity.outcome === "succeeded" && value.result?.text ? value.result.text : null;
}
export function coded(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}
const liveness = ["live", "stale", "unknown", "exited"];
const semanticStates = ["running", "succeeded", "failed", "cancelled", "stopped", "ended-indeterminate", "unavailable"];
const attachCapabilities = ["supported", "unsupported"];
export function validateAgentRuntimeOverview(value: unknown): readonly string[] {
  return isAgentRuntimeContractRecord(value) &&
    hasAgentRuntimeContractFields(
      value,
      ["ok", "status", "installations", "instances", "sessions", "watermark", "sourceRevision"],
      ["page"],
    ) &&
    value.ok === true &&
    ["ready", "pending"].includes(String(value.status)) &&
    Array.isArray(value.installations) &&
    value.installations.every(validInstallation) &&
    Array.isArray(value.instances) &&
    value.instances.every(validInstance) &&
    Array.isArray(value.sessions) &&
    value.sessions.every(validSession) &&
    (value.page === undefined || validPage(value.page)) &&
    Number.isInteger(value.watermark) &&
    Number.isInteger(value.sourceRevision) &&
    safeKeys(value)
    ? []
    : ["agent runtime overview is invalid"];
}
export function validateAgentRuntimeSession(value: unknown): readonly string[] {
  return isAgentRuntimeContractRecord(value) &&
    hasAgentRuntimeContractFields(
      value,
      ["ok", "status", "session", "result", "settlement", "watermark", "sourceRevision"],
      ["controlReceiptsPage"],
    ) &&
    value.ok === true &&
    ["ready", "pending"].includes(String(value.status)) &&
    validSession(value.session) &&
    (value.result === null ||
      (isAgentRuntimeContractRecord(value.result) &&
        hasExactAgentRuntimeContractFields(value.result, ["ref", "text"]) &&
        typeof value.result.ref === "string" &&
        typeof value.result.text === "string")) &&
    validSettlement(value.settlement) &&
    (value.controlReceiptsPage === undefined || validControlReceiptsPage(value.controlReceiptsPage)) &&
    Number.isInteger(value.watermark) &&
    Number.isInteger(value.sourceRevision) &&
    safeKeys(value)
    ? []
    : ["agent runtime session is invalid"];
}
function validControlReceiptsPage(value: unknown): value is AgentRuntimeControlReceiptsPageDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["cursor", "nextCursor", "hasMore"]) &&
    (value.cursor === null || /^receipt:\d+$/u.test(String(value.cursor))) &&
    (value.nextCursor === null || /^receipt:\d+$/u.test(String(value.nextCursor))) &&
    typeof value.hasMore === "boolean"
  );
}
export function validateAgentRuntimeEvents(value: unknown): readonly string[] {
  return isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["ok", "runtimeSessionId", "events", "cursor", "sourceCursor", "done"]) &&
    value.ok === true &&
    typeof value.runtimeSessionId === "string" &&
    Array.isArray(value.events) &&
    value.events.every(
      (event) =>
        isAgentRuntimeContractRecord(event) &&
        hasExactAgentRuntimeContractFields(event, ["cursor", "runtimeSessionId", "type", "occurredAt"]) &&
        /^lifecycle:\d+$/u.test(String(event.cursor)) &&
        event.runtimeSessionId === value.runtimeSessionId &&
        typeof event.type === "string" &&
        typeof event.occurredAt === "string",
    ) &&
    /^lifecycle:\d+$/u.test(String(value.cursor)) &&
    /^lifecycle:\d+$/u.test(String(value.sourceCursor)) &&
    typeof value.done === "boolean" &&
    safeKeys(value)
    ? []
    : ["agent runtime lifecycle events are invalid"];
}
export function validateAgentRuntimeSessionGroups(value: unknown): readonly string[] {
  return isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, [
      "ok",
      "status",
      "groups",
      "sessionAgents",
      "totals",
      "truncated",
      "watermark",
      "sourceRevision",
    ]) &&
    value.ok === true &&
    ["ready", "pending"].includes(String(value.status)) &&
    Array.isArray(value.groups) &&
    value.groups.every(validSessionGroup) &&
    Array.isArray(value.sessionAgents) &&
    value.sessionAgents.every(
      (entry: unknown) =>
        isAgentRuntimeContractRecord(entry) &&
        hasExactAgentRuntimeContractFields(entry, ["runtimeSessionId", "agentId", "label"]) &&
        [entry.runtimeSessionId, entry.agentId, entry.label].every(sessionGroupText),
    ) &&
    isAgentRuntimeContractRecord(value.totals) &&
    hasExactAgentRuntimeContractFields(value.totals, ["groups", "sessions"]) &&
    [value.totals.groups, value.totals.sessions].every(sessionGroupCount) &&
    typeof value.truncated === "boolean" &&
    sessionGroupCount(value.watermark) &&
    sessionGroupCount(value.sourceRevision) &&
    safeKeys(value)
    ? []
    : ["agent runtime session groups are invalid"];
}
export function validateAgentRuntimeSessionGroupMembers(value: unknown): readonly string[] {
  return isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, [
      "ok",
      "status",
      "groupKey",
      "groupBy",
      "dispatches",
      "sessions",
      "watermark",
      "sourceRevision",
    ]) &&
    value.ok === true &&
    ["ready", "pending"].includes(String(value.status)) &&
    (Object.values(agentRuntimeUnattributedGroupKeys) as readonly string[]).includes(String(value.groupKey)) &&
    ["task", "squad", "agent", "day"].includes(String(value.groupBy)) &&
    Array.isArray(value.dispatches) &&
    value.dispatches.every(validTaskDispatchRow) &&
    Array.isArray(value.sessions) &&
    value.sessions.every(validSession) &&
    sessionGroupCount(value.watermark) &&
    sessionGroupCount(value.sourceRevision) &&
    safeKeys(value)
    ? []
    : ["agent runtime session group members are invalid"];
}
function validInstallation(value: unknown): value is AgentRuntimeInstallationDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, [
      "installationId",
      "kindId",
      "protocolFamily",
      "version",
      "attachCapability",
      "lastObservedAt",
    ]) &&
    typeof value.installationId === "string" &&
    typeof value.kindId === "string" &&
    value.kindId.length > 0 &&
    typeof value.protocolFamily === "string" &&
    value.protocolFamily.length > 0 &&
    typeof value.version === "string" &&
    attachCapabilities.includes(String(value.attachCapability)) &&
    typeof value.lastObservedAt === "string"
  );
}
function validInstance(value: unknown): value is AgentRuntimeInstanceDto {
  if (!isAgentRuntimeContractRecord(value)) return false;
  const common =
    hasAgentRuntimeContractFields(
      value,
      [
        "schemaVersion",
        "instanceId",
        "name",
        "kindId",
        "installationId",
        "providerId",
        "models",
        "defaultModel",
        "enabled",
        "credentialSource",
        "permissionMode",
        "configuration",
        "authMode",
        "authState",
        "authReadiness",
        "isolationState",
      ],
      ["availableModels", "hostingCredentialState", "mcpPolicy", "quota", "tier"],
    ) &&
    value.schemaVersion === 2 &&
    Array.isArray(value.models) &&
    (value.models.length > 0 ||
      (value.enabled === false && value.credentialSource === "instance" && value.authMode === "subscription")) &&
    value.models.every((item) => typeof item === "string" && item.length > 0) &&
    (value.availableModels === undefined ||
      (Array.isArray(value.availableModels) &&
        value.availableModels.length > 0 &&
        value.availableModels.every((item) => typeof item === "string" && item.length > 0))) &&
    (value.quota === undefined || validRuntimeSubscriptionQuota(value.quota)) &&
    typeof value.defaultModel === "string" &&
    (value.models.includes(value.defaultModel) || (value.models.length === 0 && value.defaultModel === "")) &&
    typeof value.enabled === "boolean" &&
    (value.tier === undefined || validRuntimeInstanceTier(value.tier)) &&
    ["operator", "instance"].includes(String(value.credentialSource)) &&
    (value.permissionMode === null ||
      ["bypass", "workspace-write", "read-only"].includes(String(value.permissionMode))) &&
    (value.mcpPolicy === undefined || value.mcpPolicy === null || isRuntimeMcpPolicy(value.mcpPolicy)) &&
    [value.instanceId, value.name, value.installationId, value.providerId].every(
      (item) => typeof item === "string" && item.length > 0,
    ) &&
    ["subscription", "api-key"].includes(String(value.authMode)) &&
    ["configured", "authenticated", "unauthenticated", "unknown"].includes(String(value.authState)) &&
    (value.hostingCredentialState === undefined || value.hostingCredentialState === "configured") &&
    ["enforced", "operator-environment"].includes(String(value.isolationState)) &&
    validReadiness(value.authReadiness);
  return (
    common &&
    typeof value.kindId === "string" &&
    value.kindId.length > 0 &&
    isAgentRuntimeContractRecord(value.configuration) &&
    safeKeys(value.configuration)
  );
}
function validReadiness(value: unknown): boolean {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasAgentRuntimeContractFields(value, ["status", "code", "hint"], ["basis"]) &&
    ["ready", "not-ready"].includes(String(value.status)) &&
    (value.basis === undefined || value.basis === "metadata" || value.basis === "provider") &&
    (value.code === null || typeof value.code === "string") &&
    (value.hint === null || typeof value.hint === "string") &&
    (value.status === "ready"
      ? value.code === null && value.hint === null
      : typeof value.code === "string" && typeof value.hint === "string" && value.basis === undefined)
  );
}
function validSettlement(value: unknown): value is AgentRuntimeSettlement | null {
  return (
    value === null ||
    (isAgentRuntimeContractRecord(value) &&
      hasExactAgentRuntimeContractFields(value, ["outcome", "exitCode", "code", "reason"]) &&
      ["succeeded", "failed", "unknown", "cancelled", "stopped"].includes(String(value.outcome)) &&
      Number.isInteger(value.exitCode) &&
      (value.code === null || typeof value.code === "string") &&
      (value.reason === null || typeof value.reason === "string"))
  );
}
function validSession(value: unknown): value is AgentRuntimeSessionDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasAgentRuntimeContractFields(
      value,
      [
        "runtimeSessionId",
        "providerSessionId",
        "instanceId",
        "installationId",
        "kindId",
        "definitionSnapshotRef",
        "definitionSnapshot",
        "definitionSnapshotPersisted",
        "liveness",
        "attachCapability",
        "streamCursor",
        "associations",
        "activity",
      ],
      [
        "installationState",
        "installationError",
        "semanticState",
        "attemptChain",
        "metrics",
        "context",
        "lifecycle",
        "nodeId",
        "effectivePermissionMode",
        "requestedPermissionMode",
        "permissionModeSource",
        "controlReceipts",
        "progressSummary",
      ],
    ) &&
    typeof value.runtimeSessionId === "string" &&
    (value.nodeId === undefined || value.nodeId === null || typeof value.nodeId === "string") &&
    (value.providerSessionId === null || typeof value.providerSessionId === "string") &&
    [value.instanceId, value.installationId, value.definitionSnapshotRef].every(
      (item) => typeof item === "string" && item.length > 0,
    ) &&
    typeof value.kindId === "string" &&
    value.kindId.length > 0 &&
    validInstallationState(value.installationState, value.installationError) &&
    (value.metrics === undefined || validSessionMetrics(value.metrics)) &&
    (value.context === undefined || validSessionContext(value.context)) &&
    typeof value.definitionSnapshotPersisted === "boolean" &&
    (value.definitionSnapshot === null ||
      (validAgentDefinitionSnapshotDto(value.definitionSnapshot) &&
        value.definitionSnapshot.instanceId === value.instanceId &&
        value.definitionSnapshot.installationId === value.installationId)) &&
    (!value.definitionSnapshotPersisted || value.definitionSnapshot !== null) &&
    (value.lifecycle === undefined || validDispatchLifecycleSummary(value.lifecycle)) &&
    liveness.includes(String(value.liveness)) &&
    (value.semanticState === undefined || semanticStates.includes(String(value.semanticState))) &&
    (value.effectivePermissionMode === undefined || validEffectivePermissionMode(value.effectivePermissionMode)) &&
    (value.requestedPermissionMode === undefined || validRequestedPermissionMode(value.requestedPermissionMode)) &&
    (value.permissionModeSource === undefined || validPermissionModeSource(value.permissionModeSource)) &&
    attachCapabilities.includes(String(value.attachCapability)) &&
    (value.streamCursor === null || /^stream:\d+$/u.test(String(value.streamCursor))) &&
    Array.isArray(value.associations) &&
    value.associations.every(validAssociation) &&
    (value.attemptChain === undefined || validAgentRuntimeAttemptChain(value.attemptChain)) &&
    (value.controlReceipts === undefined ||
      (Array.isArray(value.controlReceipts) && value.controlReceipts.every(validControlReceipt))) &&
    (value.progressSummary === undefined || validSessionProgressSummary(value.progressSummary)) &&
    isAgentRuntimeContractRecord(value.activity) &&
    hasAgentRuntimeContractFields(
      value.activity,
      ["lastObservedAt", "outcome", "exitCode", "resultRef", "missingEvidence"],
      ["reasonCode", "cancelledBy", "providerUnreachable"],
    ) &&
    typeof value.activity.lastObservedAt === "string" &&
    (value.activity.outcome === null ||
      ["succeeded", "failed", "unknown", "cancelled", "stopped"].includes(String(value.activity.outcome))) &&
    (value.activity.exitCode === null ||
      (Number.isInteger(value.activity.exitCode) && (value.activity.exitCode as number) >= 0)) &&
    (value.activity.resultRef === null || typeof value.activity.resultRef === "string") &&
    (value.activity.missingEvidence === null ||
      ["exit-code-and-result", "exit-code", "result"].includes(String(value.activity.missingEvidence))) &&
    (value.activity.reasonCode === undefined ||
      (typeof value.activity.reasonCode === "string" && value.activity.reasonCode.length > 0)) &&
    (value.activity.cancelledBy === undefined || validCancellationActor(value.activity.cancelledBy)) &&
    (value.activity.providerUnreachable === undefined || validProviderUnreachable(value.activity.providerUnreachable))
  );
}

function validControlReceipt(value: unknown): value is AgentRuntimeControlReceiptDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasAgentRuntimeContractFields(
      value,
      ["action", "controlRequestId", "requestOpId", "status", "occurredAt"],
      ["dispatchId", "steerVersion", "reasonCode", "message"],
    ) &&
    value.action === "steer" &&
    typeof value.controlRequestId === "string" &&
    value.controlRequestId.length > 0 &&
    typeof value.requestOpId === "string" &&
    value.requestOpId.length > 0 &&
    (value.status === "applied" || value.status === "rejected") &&
    typeof value.occurredAt === "string" &&
    value.occurredAt.length > 0 &&
    (value.dispatchId === undefined || (typeof value.dispatchId === "string" && value.dispatchId.length > 0)) &&
    (value.steerVersion === undefined ||
      (Number.isSafeInteger(value.steerVersion) && Number(value.steerVersion) >= 0)) &&
    (value.reasonCode === undefined || (typeof value.reasonCode === "string" && value.reasonCode.length > 0)) &&
    (value.message === undefined || (typeof value.message === "string" && value.message.length > 0))
  );
}

function validProviderUnreachable(value: unknown): value is ProviderUnreachableEvidence {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["state", "lastProgressAt", "lastErrorAt", "lastError"]) &&
    value.state === "provider_unreachable" &&
    [value.lastProgressAt, value.lastErrorAt, value.lastError].every(
      (field) => typeof field === "string" && field.length > 0,
    )
  );
}

function validCancellationActor(value: unknown): value is ActorIdentity {
  if (!isAgentRuntimeContractRecord(value) || !hasAgentRuntimeContractFields(value, ["principal", "executor"], []))
    return false;
  const principal = value.principal,
    executor = value.executor;
  return (
    isAgentRuntimeContractRecord(principal) &&
    hasAgentRuntimeContractFields(principal, ["personId"], []) &&
    typeof principal.personId === "string" &&
    principal.personId.length > 0 &&
    (executor === null ||
      (isAgentRuntimeContractRecord(executor) &&
        hasAgentRuntimeContractFields(executor, ["kind", "id"], []) &&
        executor.kind === "agent" &&
        typeof executor.id === "string" &&
        executor.id.length > 0))
  );
}
const sessionMetricsCounters = ["inputTokens", "cacheReadTokens", "outputTokens", "totalTokens", "toolCallCount"];

function validSessionMetrics(value: unknown): value is AgentRuntimeSessionMetricsDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, [...sessionMetricsCounters, "compacted", "usageUnavailable"]) &&
    sessionMetricsCounters.every((field) => Number.isSafeInteger(value[field]) && Number(value[field]) >= 0) &&
    (value.compacted === null || typeof value.compacted === "boolean") &&
    typeof value.usageUnavailable === "boolean"
  );
}

/** Fill can exceed the window a provider once reported (a window shrinks between builds), so
 * used is any non-negative integer while the window must be positive: no divide-by-zero meter. */
function validSessionContext(value: unknown): value is AgentRuntimeSessionContextDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["usedTokens", "windowTokens"]) &&
    Number.isSafeInteger(value.usedTokens) &&
    Number(value.usedTokens) >= 0 &&
    Number.isSafeInteger(value.windowTokens) &&
    Number(value.windowTokens) > 0
  );
}

function validSessionProgressSummary(value: unknown): value is AgentRuntimeSessionProgressSummaryDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, [
      "elapsedSec",
      "sinceLastWorktreeChangeSec",
      "recentCommands",
      "suspectedPollingLoop",
      "activeChildProcesses",
    ]) &&
    Number.isSafeInteger(value.elapsedSec) &&
    Number(value.elapsedSec) >= 0 &&
    (value.sinceLastWorktreeChangeSec === null ||
      (Number.isSafeInteger(value.sinceLastWorktreeChangeSec) && Number(value.sinceLastWorktreeChangeSec) >= 0)) &&
    Array.isArray(value.recentCommands) &&
    value.recentCommands.every(validRecentCommand) &&
    typeof value.suspectedPollingLoop === "boolean" &&
    validActiveChildProcesses(value.activeChildProcesses)
  );
}

function validRecentCommand(value: unknown): value is AgentRuntimeRecentCommandDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["command", "repeatCount", "lastObservedAt"]) &&
    typeof value.command === "string" &&
    value.command.length > 0 &&
    Number.isSafeInteger(value.repeatCount) &&
    Number(value.repeatCount) >= 1 &&
    typeof value.lastObservedAt === "string"
  );
}

function validActiveChildProcesses(value: unknown): value is AgentRuntimeActiveChildProcessesDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["available", "processes"]) &&
    typeof value.available === "boolean" &&
    Array.isArray(value.processes) &&
    value.processes.every(validChildProcess)
  );
}

function validChildProcess(value: unknown): value is AgentRuntimeChildProcessDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["pid", "command", "category"]) &&
    Number.isSafeInteger(value.pid) &&
    Number(value.pid) > 0 &&
    typeof value.command === "string" &&
    ["test", "download", "build", "other"].includes(String(value.category))
  );
}

function validInstallationState(state: unknown, error: unknown): boolean {
  if (state === undefined && error === undefined) return true;
  return (
    state === "missing" &&
    isAgentRuntimeContractRecord(error) &&
    hasExactAgentRuntimeContractFields(error, ["code", "hint"]) &&
    error.code === "runtime_installation_not_found" &&
    typeof error.hint === "string" &&
    error.hint.length > 0
  );
}

function validPage(value: unknown): boolean {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["limit", "cursor", "nextCursor", "remainingCount"]) &&
    Number.isInteger(value.limit) &&
    (value.limit as number) >= 1 &&
    (value.limit as number) <= 64 &&
    (value.cursor === null || typeof value.cursor === "string") &&
    (value.nextCursor === null || typeof value.nextCursor === "string") &&
    (value.remainingCount === null || (Number.isInteger(value.remainingCount) && (value.remainingCount as number) >= 0))
  );
}
function validAgentDefinitionSnapshotDto(value: unknown): value is AgentDefinitionSnapshot {
  if (
    !isAgentRuntimeContractRecord(value) ||
    !hasAgentRuntimeContractFields(
      value,
      [
        "schema",
        "configVersion",
        "instanceId",
        "installationId",
        "kindId",
        "providerId",
        "model",
        "reasoningEffort",
        "authMode",
      ],
      ["baseUrl", "endpointKind", "baseUrlHash", "fast", "webSearch", "mcpPolicy"],
    )
  )
    return false;
  return validCurrentAgentDefinitionSnapshot(value);
}

function validCurrentAgentDefinitionSnapshot(value: Record<string, unknown>): boolean {
  return (
    !Object.hasOwn(value, "baseUrl") &&
    value.schema === "agent-definition-snapshot/v1" &&
    value.configVersion === 1 &&
    typeof value.instanceId === "string" &&
    value.instanceId.length > 0 &&
    typeof value.installationId === "string" &&
    value.installationId.length > 0 &&
    typeof value.kindId === "string" &&
    value.kindId.length > 0 &&
    typeof value.providerId === "string" &&
    value.providerId.length > 0 &&
    typeof value.model === "string" &&
    value.model.length > 0 &&
    (value.reasoningEffort === null ||
      (typeof value.reasoningEffort === "string" && value.reasoningEffort.length > 0)) &&
    ["subscription", "api-key"].includes(String(value.authMode)) &&
    ["official", "custom"].includes(String(value.endpointKind)) &&
    (value.endpointKind === "official"
      ? value.baseUrlHash === null
      : typeof value.baseUrlHash === "string" && /^sha256:[0-9a-f]{16}$/u.test(value.baseUrlHash)) &&
    (value.fast === undefined || typeof value.fast === "boolean") &&
    (value.webSearch === undefined || ["disabled", "cached", "live"].includes(String(value.webSearch))) &&
    (value.mcpPolicy === undefined || ["disabled", "inherit"].includes(String(value.mcpPolicy)))
  );
}

function validAssociation(value: unknown): value is AgentRuntimeAssociationDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasExactAgentRuntimeContractFields(value, ["taskId", "executionId", "holder", "lease"]) &&
    typeof value.taskId === "string" &&
    typeof value.executionId === "string" &&
    (value.holder === null ||
      (isAgentRuntimeContractRecord(value.holder) &&
        hasExactAgentRuntimeContractFields(value.holder, ["personId", "executorId"]) &&
        typeof value.holder.personId === "string" &&
        (value.holder.executorId === null || typeof value.holder.executorId === "string"))) &&
    (value.lease === null ||
      (isAgentRuntimeContractRecord(value.lease) &&
        hasExactAgentRuntimeContractFields(value.lease, ["phase", "expiresAt"]) &&
        ["reserving", "held", "released", "orphaned"].includes(String(value.lease.phase)) &&
        typeof value.lease.expiresAt === "string"))
  );
}
function safeKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(safeKeys);
  if (!isAgentRuntimeContractRecord(value)) return true;
  for (const [key, nested] of Object.entries(value)) {
    if (
      [
        "credential",
        "credentialValue",
        "secret",
        "token",
        "environment",
        "argv",
        "transcript",
        "stdout",
        "stderr",
      ].includes(key) ||
      !safeKeys(nested)
    )
      return false;
  }
  return true;
}
export const serializeAgentRuntimeOverview = (value: unknown): string => serialize(value, validateAgentRuntimeOverview),
  serializeAgentRuntimeSession = (value: unknown): string => serialize(value, validateAgentRuntimeSession),
  serializeAgentRuntimeEvents = (value: unknown): string => serialize(value, validateAgentRuntimeEvents),
  serializeAgentRuntimeSessionGroups = (value: unknown): string => serialize(value, validateAgentRuntimeSessionGroups);
export function serialize(value: unknown, validate: (candidate: unknown) => readonly string[]): string {
  const errors = validate(value);
  if (errors.length) throw coded("invalid_result", errors.join("; "));
  return `${JSON.stringify(value)}\n`;
}
function isAgentRuntimeContractRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function hasExactAgentRuntimeContractFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}
function hasAgentRuntimeContractFields(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  return (
    required.every((field) => Object.hasOwn(value, field)) &&
    Object.keys(value).every((field) => required.includes(field) || optional.includes(field))
  );
}

const sessionGroupKinds: readonly AgentRuntimeSessionGroupKind[] = [
  "task",
  "decision",
  "squad",
  "agent",
  "day",
  "unattributed",
];

function validSessionGroup(value: unknown): value is AgentRuntimeSessionGroupDto {
  if (!isAgentRuntimeContractRecord(value)) return false;
  const identityFields = ["taskId", "decisionId", "squadId", "agentId", "day"].filter(
      (field) => value[field] !== undefined,
    ),
    required = [
      "key",
      "kind",
      "label",
      "latestStatus",
      "latestActivityAt",
      "runningCount",
      "sessionCount",
      "roundCount",
      "latestRound",
    ];
  return (
    hasAgentRuntimeContractFields(value, required, [
      "taskId",
      "decisionId",
      "squadId",
      "agentId",
      "day",
      "personId",
      "nodeId",
    ]) &&
    [value.personId, value.nodeId].every((id) => id === undefined || id === null || sessionGroupText(id)) &&
    [value.key, value.label].every(sessionGroupText) &&
    sessionGroupKinds.includes(value.kind as AgentRuntimeSessionGroupKind) &&
    validSessionGroupIdentity(value, identityFields) &&
    agentRuntimeSessionGroupStatusWords.includes(value.latestStatus as AgentRuntimeSessionGroupStatus) &&
    sessionGroupIso(value.latestActivityAt) &&
    [value.runningCount, value.sessionCount, value.roundCount].every(sessionGroupCount) &&
    (value.latestRound === null || validSessionGroupRound(value.latestRound))
  );
}

function validSessionGroupIdentity(value: Record<string, unknown>, fields: readonly string[]): boolean {
  if (value.kind === "task") return fields.length === 1 && fields[0] === "taskId" && sessionGroupText(value.taskId);
  if (value.kind === "decision")
    return fields.length === 1 && fields[0] === "decisionId" && sessionGroupText(value.decisionId);
  if (value.kind === "squad") return fields.length === 1 && fields[0] === "squadId" && sessionGroupText(value.squadId);
  if (value.kind === "day")
    return fields.length === 1 && fields[0] === "day" && /^\d{4}-\d{2}-\d{2}$/u.test(String(value.day));
  if (value.kind === "agent")
    return fields.length === 0 || (fields.length === 1 && fields[0] === "agentId" && sessionGroupText(value.agentId));
  return value.kind === "unattributed" && fields.length === 0;
}

function validSessionGroupRound(value: unknown): value is AgentRuntimeSessionGroupRoundDto {
  return (
    isAgentRuntimeContractRecord(value) &&
    hasAgentRuntimeContractFields(
      value,
      ["runtimeSessionId", "dispatchId", "agentName", "instanceId", "status", "startedAt"],
      ["classification", "reason"],
    ) &&
    [value.runtimeSessionId, value.instanceId].every(sessionGroupText) &&
    (value.dispatchId === null || sessionGroupText(value.dispatchId)) &&
    (value.agentName === null || sessionGroupText(value.agentName)) &&
    agentRuntimeSessionGroupStatusWords.includes(value.status as AgentRuntimeSessionGroupStatus) &&
    (value.classification === undefined ||
      value.classification === null ||
      [
        "provider_fault",
        "provider_quota",
        "worker_stop",
        "dispatch_stalled",
        "awaiting_ruling",
        "needs_attention",
        "gate_red",
        "completed_without_final_text",
      ].includes(String(value.classification))) &&
    (value.reason === undefined || value.reason === null || sessionGroupText(value.reason)) &&
    sessionGroupIso(value.startedAt)
  );
}

function sessionGroupText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
function sessionGroupIso(value: unknown): value is string {
  return sessionGroupText(value) && Number.isFinite(Date.parse(value));
}
function sessionGroupCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}
