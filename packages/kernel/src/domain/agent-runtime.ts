import { isCloudRuntimeExecutionTarget, type CloudRuntimeExecutionTarget } from "./runtime-execution-target.ts";
import { isOrphanRuntimeRecoveryAudit, type OrphanRuntimeRecoveryAudit } from "./orphan-runtime-recovery.ts";
import { writeSourceRuntimeSessionId } from "./write-source.ts";
import {
  validSquadDispatchContext,
  validSquadRunObservation,
  type SquadDispatchContext,
  type SquadRunObservation,
} from "./squad-run.ts";
import {
  hasOnlyFields,
  hasRequiredFields,
  isNonEmptyString,
  isRecord,
  validateEventEnvelopeIdentity,
  type ActorIdentity,
  type EventEnvelope,
} from "./write-chain.contract.ts";
import type { EntityDocumentJsonSchema } from "./entity-json-schema.ts";
import { deriveRelationId, type EntityRelationRecord } from "./entity-relation.ts";
import { timestamp } from "./timestamp.ts";
import { digest as isSha256Digest } from "./digest.ts";
import {
  inboxEventTypes,
  inboxOptionalPayloadFields,
  inboxPayloadFields,
  isInboxEventType,
  validateInboxEventPayload,
  type InboxEventPayloads,
} from "./inbox.ts";
import { sha256Text, stableStringify } from "../integrity/stable-hash.ts";

export class RuntimeSessionAdoptionStaleError extends Error {
  override name = "RuntimeSessionAdoptionStaleError";
}
export class RuntimeSessionFieldConflictError extends Error {
  override name = "RuntimeSessionFieldConflictError";
}

export const runtimeCapabilities = ["structured_witness", "resume", "attach", "session_identity"] as const;
export const runtimeLivenessStates = ["live", "stale", "unknown", "exited"] as const;
export const transcriptReachabilityStates = ["by_session_id", "dispatch_stream_only", "unavailable"] as const;
export const agentRuntimeEventTypes = [
  "runtime_installation_observed",
  "runtime_dispatch_requested",
  "runtime_squad_run_observed",
  "runtime_session_started",
  "runtime_session_provider_bound",
  "runtime_session_task_bound",
  "runtime_session_liveness_changed",
  "runtime_session_cancelled",
  "runtime_session_exited",
  "runtime_session_outcome_observed",
  "runtime_dispatch_outcome_unknown",
  "runtime_handoff_exported",
  "runtime_handoff_revoked",
  "runtime_cancel_requested",
  "runtime_steer_requested",
  ...inboxEventTypes,
] as const;

export function runtimeTaskExecutionRelation(runtimeSessionId: string, taskId: string): EntityRelationRecord {
  const identity = {
    source: `runtime-session/${runtimeSessionId}`,
    target: `task/${taskId}`,
    type: "executes" as const,
    direction: "directed" as const,
  };
  return {
    relation_id: deriveRelationId(identity),
    ...identity,
    strength: "strong",
    origin: "generated",
    state: "active",
    rationale: "Runtime session is bound to the task execution.",
  };
}
export type RuntimeProtocolFamily = string;
export type RuntimeCapability = (typeof runtimeCapabilities)[number];
export type RuntimeLiveness = (typeof runtimeLivenessStates)[number];
export type AgentRuntimeEventType = (typeof agentRuntimeEventTypes)[number];
export type TranscriptReachability = (typeof transcriptReachabilityStates)[number];
export interface SessionIdentity {
  readonly runtime: string;
  readonly sessionId: string | null;
  readonly transcriptReachability: TranscriptReachability;
}
export interface SessionProvenanceV1 extends SessionIdentity {
  readonly boundAt: string;
}
export interface SessionIdentityResolverInput {
  readonly runtime: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dispatchEvents?: readonly unknown[];
  readonly providerBinding?: { readonly sessionId: string; readonly transcriptRef: string };
}
export interface SessionIdentityResolver {
  readonly resolve: (input: SessionIdentityResolverInput) => SessionIdentity;
}
export type RuntimeWebSearchMode = "disabled" | "cached" | "live";
export type RuntimeMcpPolicy = "disabled" | "inherit";
export const runtimeLaunchPermissionModes = ["read-only", "workspace-write", "bypass"] as const;
export type RuntimeLaunchPermissionMode = (typeof runtimeLaunchPermissionModes)[number];
export const runtimePermissionModeSources = ["dispatch", "agent", "instance", "default"] as const;
export type RuntimePermissionModeSource = (typeof runtimePermissionModeSources)[number];
export type EffectiveRuntimePermissionMode = RuntimeLaunchPermissionMode | "unknown";
export type EffectiveRuntimePermissionModeSource = RuntimePermissionModeSource | "unknown";
export interface AgentDefinitionSnapshot {
  readonly schema: "agent-definition-snapshot/v1";
  readonly configVersion: 1;
  readonly instanceId: string;
  readonly installationId: string;
  readonly kindId: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly fast?: boolean;
  /** Effective Codex hosted-search tier; absent on kinds that do not declare one. */
  readonly webSearch?: RuntimeWebSearchMode;
  /** Effective host MCP inheritance policy resolved for the launch. */
  readonly mcpPolicy?: RuntimeMcpPolicy;
  readonly endpointKind: "official" | "custom";
  readonly baseUrlHash?: string | null;
  /** Historical event compatibility only. New dispatches omit this field. */
  readonly baseUrl?: string | null;
  readonly authMode: "subscription" | "api-key";
}

export interface RuntimeKind {
  readonly kindId: string;
  readonly protocolFamily: RuntimeProtocolFamily;
  readonly declaredCapabilities: readonly RuntimeCapability[];
}
export const runtimeKindIds = Object.freeze([
  "claude",
  "codex",
  "agy",
  "zcode",
  "devin",
  "cursor",
  "codex-acp",
  "claude-acp",
  "copilot",
  "auggie",
  "droid",
  "grok",
  "kimi",
  "qwen-code",
  "minimax-code",
  "mistral-vibe",
  "junie",
  "codebuddy",
  "glm-acp",
  "agy-acp",
  "opencode",
  "deepseek-harness",
] as const);
export type RuntimeKindId = (typeof runtimeKindIds)[number];
export interface RuntimeResultClaim {
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: "text/plain; charset=utf-8";
}

export function runtimeArchiveText(value: string): string {
  return value.replace(/\r\n?/gu, "\n");
}

interface RuntimeDefinitionSnapshotClaim {
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: "application/vnd.harness.agent-definition-snapshot+json";
}
export interface RuntimeInstallation {
  readonly installationId: string;
  readonly kindId: string;
  readonly protocolFamily: RuntimeProtocolFamily;
  readonly hostRef: string;
  readonly version: string;
  readonly discoverySource: "wrapper" | "hook";
  readonly effectiveCapabilities: readonly RuntimeCapability[];
  readonly lastObservedAt: string;
}
export interface RuntimeTaskSessionLink {
  readonly taskId: string;
  readonly executionId: string;
  readonly providerSessionId: string | null;
  readonly transcriptRef: string | null;
  readonly boundAt: string;
}
/** A live session whose last provider signal is a failed connection while no real progress has
 * happened for the frozen stall threshold. The executing node makes this judgment and reports it
 * through `runtime_session_liveness_changed`; the center only re-serves the reported value. */
export interface RuntimeProviderUnreachable {
  readonly state: "provider_unreachable";
  /** Last provider or workspace progress; reconnect attempts are not progress. */
  readonly lastProgressAt: string;
  /** When the provider reported the most recent failed connection attempt. */
  readonly lastErrorAt: string;
  readonly lastError: string;
}

export interface RuntimeSteerRequestedExpected {
  readonly repoId?: string;
  readonly taskless?: true;
  readonly taskId?: string;
  readonly executionId?: string;
  readonly dispatchId?: string;
  readonly version?: number;
}

/**
 * Expand-Contract Step 1 / Reader-First (dec_659E15CF, dec_A7A88E2079CA1DE548234A6CC3):
 * optional steer delivery mode tolerated by readers before PR 1B emits it on the wire.
 */
const runtimeSteerModes = ["auto", "queue", "interrupt"] as const;
export type RuntimeSteerMode = (typeof runtimeSteerModes)[number];

/**
 * Expand-contract Step-1 (dec_659E15CF, expiry 2027-02-06): carried on `runtime_session_liveness_changed`
 * during the N/N-1 compatibility window so previous-version Edge nodes can hydrate PG seeds and replay WAL.
 */
export type RuntimeControlRequest =
  | {
      readonly action: "cancel";
      readonly controlRequestId: string;
      readonly targetNodeId: string;
      readonly reason?: string;
    }
  | {
      readonly action: "steer";
      readonly controlRequestId: string;
      readonly targetNodeId: string;
      readonly dispatchId: string;
      readonly prompt: string;
      readonly mode?: RuntimeSteerMode;
      readonly expected?: RuntimeSteerRequestedExpected;
    };

/** Registered status vocabulary for correlated Edge->Center remote runtime control receipts. */
export const runtimeControlReceiptStatuses = ["applied", "rejected"] as const;
export type RuntimeControlReceiptStatus = (typeof runtimeControlReceiptStatuses)[number];

/** Correlated Edge->Center execution/rejection receipt for a remote runtime steer request. */
export interface RuntimeControlReceipt {
  readonly action: "steer";
  readonly controlRequestId: string;
  readonly requestOpId: string;
  readonly status: RuntimeControlReceiptStatus;
  readonly dispatchId?: string;
  readonly steerVersion?: number;
  readonly reasonCode?: string;
  readonly message?: string;
}

export interface RuntimeSession {
  readonly runtimeSessionId: string;
  readonly instanceId: string;
  readonly installationId: string;
  readonly kindId: string;
  readonly definitionSnapshotRef: string;
  readonly providerSessionId: string | null;
  readonly transcriptRef: string | null;
  readonly launchGeneration: number;
  readonly liveness: RuntimeLiveness;
  readonly attachable: boolean;
  readonly taskBindings: readonly RuntimeTaskSessionLink[];
  readonly outcome: "succeeded" | "failed" | "unknown" | "cancelled" | "stopped" | null;
  readonly exitCode: number | null;
  readonly resultRef: string | null;
  readonly reasonCode?: string;
  readonly cancelledBy?: ActorIdentity;
  readonly lastObservedAt: string;
  /** Reported by the executing node; absent on sessions that never classified a connection fault. */
  readonly providerUnreachable?: RuntimeProviderUnreachable | null;
}
export type RuntimeInstallationState = "present" | "missing";
export type RuntimeSessionSemanticState =
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "stopped"
  | "ended-indeterminate"
  | "unavailable";

const runtimeSessionSemanticStates = [
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "stopped",
  "ended-indeterminate",
  "unavailable",
] as const;

const runtimeSessionTaskLinkSchema = {
  type: "object" as const,
  additionalProperties: false as const,
  required: ["taskId", "executionId"] as const,
  properties: {
    taskId: { type: "string" as const, minLength: 1, description: "Task bound during runtime handoff." },
    executionId: { type: "string" as const, minLength: 1, description: "Execution opened by the task lease." },
  },
  description: "Task handoffs represented by the runtime-session executes edge.",
};

export const runtimeSessionEntityV1Schema = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "runtime-session/v1",
  type: "object",
  additionalProperties: false,
  required: ["schema", "runtimeSessionId", "taskBindings", "liveness", "outcome", "semanticState"],
  properties: {
    schema: { type: "string", const: "runtime-session/v1", description: "Schema discriminator." },
    runtimeSessionId: {
      type: "string",
      pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$",
      minLength: 1,
      description: "Stable runtime session identity.",
    },
    taskBindings: {
      type: "array",
      items: runtimeSessionTaskLinkSchema,
      description: "Tasks this session executes after authenticated handoff.",
    },
    liveness: {
      type: "string",
      enum: runtimeLivenessStates,
      description: "Provider/process liveness vocabulary.",
    },
    outcome: {
      type: "string",
      enum: ["succeeded", "failed", "unknown", "cancelled", "stopped"],
      "x-nullable": true,
      description: "Provider outcome, null before settlement.",
    },
    semanticState: {
      type: "string",
      enum: runtimeSessionSemanticStates,
      description: "Derived semantic state from liveness and outcome.",
    },
  },
}) as EntityDocumentJsonSchema;
/** The terminal verdict evidenced by the canonical outcome declaration. A declared
 * `unknown` stays unknown: a zero exit plus a result reference is not positive evidence,
 * because settlement always writes a result reference, even for an empty fallback body.
 * Only a non-zero exit restates an undeclared or unknown outcome, as failure. */
export function runtimeSessionOutcomeFromEvidence(
  session: Pick<RuntimeSession, "outcome"> & Partial<Pick<RuntimeSession, "exitCode" | "resultRef" | "reasonCode">>,
): RuntimeSession["outcome"] {
  if (
    session.outcome === "succeeded" ||
    session.outcome === "failed" ||
    session.outcome === "cancelled" ||
    session.outcome === "stopped"
  )
    return session.outcome;
  if (session.reasonCode) return "failed";
  if (session.exitCode === undefined || session.exitCode === null || !session.resultRef) return session.outcome;
  return session.exitCode === 0 ? session.outcome : "failed";
}

export function runtimeSessionMissingOutcomeEvidence(
  session: Pick<RuntimeSession, "outcome"> & Partial<Pick<RuntimeSession, "exitCode" | "resultRef" | "reasonCode">>,
): "exit-code-and-result" | "exit-code" | "result" | null {
  if (runtimeSessionOutcomeFromEvidence(session) !== "unknown") return null;
  if (session.exitCode === undefined || session.exitCode === null)
    return session.resultRef ? "exit-code" : "exit-code-and-result";
  return session.resultRef ? null : "result";
}

/** A domain judgment over independent liveness and outcome evidence. */
function runtimeSessionSemanticState(
  session: Pick<RuntimeSession, "liveness" | "outcome"> &
    Partial<Pick<RuntimeSession, "exitCode" | "resultRef" | "reasonCode">>,
): RuntimeSessionSemanticState {
  const outcome = runtimeSessionOutcomeFromEvidence(session);
  if (outcome === "succeeded" || outcome === "failed" || outcome === "cancelled" || outcome === "stopped")
    return outcome;
  if (outcome === "unknown") return "ended-indeterminate";
  return session.liveness === "live" ? "running" : "unavailable";
}

export function runtimeSessionEntityV1(session: RuntimeSession): Readonly<Record<string, unknown>> {
  return Object.freeze({
    schema: "runtime-session/v1",
    runtimeSessionId: session.runtimeSessionId,
    taskBindings: Object.freeze(
      session.taskBindings.map(({ taskId, executionId }) => Object.freeze({ taskId, executionId })),
    ),
    liveness: session.liveness,
    outcome: session.outcome,
    semanticState: runtimeSessionSemanticState(session),
  });
}

function runtimeSessionIsRunning(
  session: Pick<RuntimeSession, "liveness" | "outcome"> &
    Partial<Pick<RuntimeSession, "exitCode" | "resultRef" | "reasonCode">>,
): boolean {
  return runtimeSessionSemanticState(session) === "running";
}

/** The session-list range judgment: active work is never hidden by a historical cutoff. */
export function runtimeSessionInActivityWindow(
  session: Pick<RuntimeSession, "liveness" | "outcome" | "lastObservedAt">,
  since: string,
): boolean {
  const sinceTime = Date.parse(since);
  if (!Number.isFinite(sinceTime)) throw new Error("runtime session activity window requires an ISO timestamp");
  return (
    session.liveness === "live" || runtimeSessionIsRunning(session) || Date.parse(session.lastObservedAt) >= sinceTime
  );
}

/** 活动时间派生的唯一实现(取最新 + 排序比较)。语义与上面的 runtimeSessionInActivityWindow
 * 一致:比时间瞬值而非字符串,不同毫秒精度/秒精度的 ISO 戳不会因字典序错判先后或进出窗口。
 * timestamp() 只要求以 `Z` 结尾的合法 ISO,小数秒可选且位数不限,所以同一条流上会共存
 * `...:00Z` 与 `...:00.001Z`;字典序下 `"Z"(0x5A) > "."(0x2E)`,更早的那条会被判成更晚。
 * 跨节点聚合读尤其吃这个:一次聚合的成员会话可以散在不同边缘节点,每条 lastObservedAt 来自
 * 各自事件的 occurredAt,精度并不统一。非法 ISO 直接抛错(fail-closed),与 since 的处置相同。 */
export function compareRuntimeActivity(left: string, right: string): number {
  return runtimeActivityTime(left) - runtimeActivityTime(right);
}

/** 一组已落盘观测时间按瞬值取 max。epoch 仅是空集的 max 恒等元,不是读取兜底:它出现在结果里
 * 只意味着这一组确实一条已落盘观测都没有。 */
export function latestRuntimeActivityAt(stamps: Iterable<string>): string {
  let latest = "1970-01-01T00:00:00.000Z";
  for (const stamp of stamps) if (compareRuntimeActivity(stamp, latest) > 0) latest = stamp;
  return latest;
}

function runtimeActivityTime(stamp: string): number {
  const time = Date.parse(stamp);
  if (!Number.isFinite(time)) throw new Error("runtime activity derivation requires an ISO timestamp");
  return time;
}

interface RuntimePayloads extends InboxEventPayloads {
  readonly runtime_squad_run_observed: Readonly<SquadRunObservation>;
  readonly runtime_installation_observed: {
    readonly installationId: string;
    readonly kindId: string;
    readonly protocolFamily: RuntimeProtocolFamily;
    readonly hostRef: string;
    readonly version: string;
    readonly discoverySource: "wrapper" | "hook";
    readonly capabilities: readonly RuntimeCapability[];
  };
  readonly runtime_dispatch_requested: {
    readonly dispatchId: string;
    readonly runtimeSessionId: string;
    readonly instanceId: string;
    readonly installationId: string;
    readonly kindId: string;
    readonly dispatchKey: string;
    readonly definitionSnapshotRef: string;
    readonly definitionSnapshot: AgentDefinitionSnapshot;
    readonly startedAt?: string;
    readonly resumedFromDispatchId?: string;
    readonly handoffEnabled?: boolean;
    readonly handoffCheckpointId?: string;
    readonly acceptedCommit?: string;
    readonly resumeProviderSessionId?: string;
    readonly taskId?: string;
    readonly executionId?: string;
    readonly attemptGroupId?: string;
    readonly attemptIndex?: number;
    readonly executionTarget?: CloudRuntimeExecutionTarget;
    readonly agentId?: string;
    readonly agentName?: string;
    readonly agentDeclarationDigest?: string;
    readonly skillSnapshotDigest?: string;
    readonly squadId?: string;
    readonly squadRun?: SquadDispatchContext;
    readonly cwd?: string;
    readonly role?: string;
    readonly launchedPermissionMode?: RuntimeLaunchPermissionMode;
    readonly requestedPermissionMode?: RuntimeLaunchPermissionMode | null;
    readonly permissionModeSource?: RuntimePermissionModeSource;
    readonly reviewTarget?: {
      readonly kind: "decision" | "task";
      readonly decisionId?: string;
      readonly taskId?: string;
      readonly executionId?: string;
      readonly digest: string;
    };
  };
  readonly runtime_session_started: {
    readonly runtimeSessionId: string;
    readonly instanceId: string;
    readonly installationId: string;
    readonly kindId: string;
    readonly definitionSnapshotRef: string;
    readonly launchGeneration: number;
    readonly attachable: boolean;
    readonly taskBinding?: { readonly taskId: string; readonly executionId: string };
  };
  readonly runtime_session_provider_bound: {
    readonly runtimeSessionId: string;
    readonly providerSessionId: string;
    readonly transcriptRef: string;
    readonly controlReceipt?: RuntimeControlReceipt;
  };
  readonly runtime_session_task_bound: {
    readonly runtimeSessionId: string;
    readonly taskId: string;
    readonly executionId: string;
    readonly providerSessionId: string;
    readonly transcriptRef: string;
  };
  readonly runtime_session_liveness_changed: {
    readonly runtimeSessionId: string;
    readonly liveness: Exclude<RuntimeLiveness, "exited">;
    readonly processGroupPid?: number;
    /** The owner requested termination but the sandbox has not acknowledged the stop. */
    readonly stopUnconfirmed?: true;
    /** `null` clears a previously reported connection fault once real progress resumes. */
    readonly providerUnreachable?: RuntimeProviderUnreachable | null;
    readonly controlRequest?: RuntimeControlRequest;
    readonly controlReceipt?: RuntimeControlReceipt;
  };
  readonly runtime_session_cancelled: { readonly runtimeSessionId: string };
  readonly runtime_session_exited: { readonly runtimeSessionId: string; readonly dispatchId?: string };
  readonly runtime_session_outcome_observed: {
    readonly runtimeSessionId: string;
    readonly outcome: "succeeded" | "failed" | "unknown" | "cancelled" | "stopped";
    readonly exitCode: number | null;
    readonly resultRef: string;
    readonly result: RuntimeResultClaim | null;
    readonly reasonCode?: string;
    readonly orphanRecovery?: OrphanRuntimeRecoveryAudit;
    readonly dispatchId?: string;
    readonly endedAt?: string;
    readonly runtimeMetrics?: RuntimeDispatchMetrics;
    readonly cacheWriteTokens?: number;
    readonly attempt?: {
      readonly classification:
        | "provider_fault"
        | "provider_quota"
        | "worker_stop"
        | "dispatch_stalled"
        | "awaiting_ruling"
        | "needs_attention"
        | "gate_red"
        | "completed_without_final_text";
      readonly reason: string;
      readonly faultClass?: "quota_exhausted" | "rate_limited";
      readonly resetAt?: string;
      /** Accepted fallback disposition; a scheduled attempt remains part of an open group. */
      readonly fallbackState?: "scheduled" | "exhausted" | null;
      readonly fallbackSchedule?: {
        readonly notBeforeAt: string;
        readonly nextProvider: { readonly instance: string; readonly model?: string };
        readonly waitStartedAt?: string;
      };
    };
  };
  readonly runtime_handoff_exported: {
    readonly dispatchId: string;
    readonly runtimeSessionId: string;
    readonly taskId: string;
    readonly executionId: string;
    readonly commit: string;
    readonly sha256: string;
  };
  readonly runtime_handoff_revoked: { readonly dispatchId: string; readonly runtimeSessionId: string };
  readonly runtime_dispatch_outcome_unknown: { readonly dispatchId: string; readonly runtimeSessionId: string };
  readonly runtime_cancel_requested: {
    readonly runtimeSessionId: string;
    readonly controlRequestId: string;
    readonly targetNodeId: string;
    readonly reason?: string;
  };
  readonly runtime_steer_requested: {
    readonly runtimeSessionId: string;
    readonly dispatchId: string;
    readonly controlRequestId: string;
    readonly targetNodeId: string;
    readonly prompt: string;
    readonly mode?: RuntimeSteerMode;
    readonly expected?: RuntimeSteerRequestedExpected;
  };
}
export interface RuntimeDispatchMetrics {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly toolCallCount: number;
  readonly usageUnavailable: boolean;
}
export type AgentRuntimeEventV1 = {
  [T in AgentRuntimeEventType]: EventEnvelope<"agent-runtime-event/v1", T, ActorIdentity, RuntimePayloads[T]>;
}[AgentRuntimeEventType];
const envelopeFields = [
  "schema",
  "eventId",
  "workspaceRevision",
  "opId",
  "type",
  "actor",
  "source",
  "occurredAt",
  "payload",
] as const;
const payloadFields: Record<AgentRuntimeEventType, readonly string[]> = {
  ...inboxPayloadFields,
  runtime_squad_run_observed: [],
  runtime_installation_observed: [
    "installationId",
    "kindId",
    "protocolFamily",
    "hostRef",
    "version",
    "discoverySource",
    "capabilities",
  ],
  runtime_dispatch_requested: [
    "dispatchId",
    "runtimeSessionId",
    "instanceId",
    "installationId",
    "kindId",
    "dispatchKey",
    "definitionSnapshotRef",
    "definitionSnapshot",
  ],
  runtime_session_started: [
    "runtimeSessionId",
    "instanceId",
    "installationId",
    "kindId",
    "definitionSnapshotRef",
    "launchGeneration",
    "attachable",
  ],
  runtime_session_provider_bound: ["runtimeSessionId", "providerSessionId", "transcriptRef"],
  runtime_session_task_bound: ["runtimeSessionId", "taskId", "executionId", "providerSessionId", "transcriptRef"],
  runtime_session_liveness_changed: ["runtimeSessionId", "liveness"],
  runtime_session_cancelled: ["runtimeSessionId"],
  runtime_session_exited: ["runtimeSessionId"],
  runtime_session_outcome_observed: ["runtimeSessionId", "outcome", "exitCode", "resultRef", "result"],
  runtime_handoff_exported: ["dispatchId", "runtimeSessionId", "taskId", "executionId", "commit", "sha256"],
  runtime_handoff_revoked: ["dispatchId", "runtimeSessionId"],
  runtime_dispatch_outcome_unknown: ["dispatchId", "runtimeSessionId"],
  runtime_cancel_requested: ["runtimeSessionId", "controlRequestId", "targetNodeId"],
  runtime_steer_requested: ["runtimeSessionId", "dispatchId", "controlRequestId", "targetNodeId", "prompt"],
};
export function validateAgentRuntimePayload(type: AgentRuntimeEventType, value: unknown): readonly string[] {
  return validateAgentRuntimePayloadFields(type, value, false);
}
export function agentDefinitionSnapshotErrors(value: unknown): readonly string[] {
  return validDefinitionSnapshot(value, false) ? [] : ["runtime definition snapshot is invalid"];
}
function validateAgentRuntimePayloadFields(
  type: AgentRuntimeEventType,
  value: unknown,
  allowUnknownFields: boolean,
): readonly string[] {
  if (type === "runtime_squad_run_observed")
    return validSquadRunObservation(value, allowUnknownFields) ? [] : ["Squad run observation is invalid"];
  if (
    type === "runtime_dispatch_requested" &&
    isRecord(value) &&
    value.squadRun !== undefined &&
    !validSquadDispatchContext(value.squadRun, allowUnknownFields)
  )
    return ["Squad dispatch context is invalid"];
  const historicalDispatchKey =
    allowUnknownFields &&
    type === "runtime_dispatch_requested" &&
    isRecord(value) &&
    value.dispatchKey === undefined &&
    value.idempotencyKey !== undefined;
  if (
    allowUnknownFields &&
    type === "runtime_dispatch_requested" &&
    isRecord(value) &&
    value.dispatchKey !== undefined &&
    value.idempotencyKey !== undefined
  )
    return ["agent runtime payload fields are incomplete or unknown"];
  const requiredFields = historicalDispatchKey
    ? payloadFields[type].filter((field) => field !== "dispatchKey")
    : payloadFields[type];
  const acceptedFields = historicalDispatchKey
    ? payloadFields[type].map((field) => (field === "dispatchKey" ? "idempotencyKey" : field))
    : payloadFields[type];
  const optionalFields = isInboxEventType(type)
    ? (inboxOptionalPayloadFields[type] ?? [])
    : type === "runtime_session_exited"
      ? ["dispatchId"]
      : type === "runtime_session_outcome_observed"
        ? ["reasonCode", "dispatchId", "endedAt", "runtimeMetrics", "cacheWriteTokens", "attempt", "orphanRecovery"]
        : type === "runtime_session_started"
          ? ["taskBinding"]
          : type === "runtime_session_provider_bound"
            ? ["controlReceipt"]
            : type === "runtime_session_liveness_changed"
              ? ["processGroupPid", "providerUnreachable", "controlRequest", "controlReceipt", "stopUnconfirmed"]
              : type === "runtime_cancel_requested"
                ? ["reason"]
                : type === "runtime_steer_requested"
                  ? ["expected", "mode"]
                  : type === "runtime_dispatch_requested"
                    ? [
                        "startedAt",
                        "resumedFromDispatchId",
                        "handoffEnabled",
                        "handoffCheckpointId",
                        "acceptedCommit",
                        "resumeProviderSessionId",
                        "taskId",
                        "executionId",
                        "attemptGroupId",
                        "attemptIndex",
                        "executionTarget",
                        "agentId",
                        "agentName",
                        "agentDeclarationDigest",
                        "skillSnapshotDigest",
                        "squadId",
                        "squadRun",
                        "cwd",
                        "role",
                        "launchedPermissionMode",
                        "requestedPermissionMode",
                        "permissionModeSource",
                        "reviewTarget",
                      ]
                    : [];
  if (
    !isRecord(value) ||
    !hasRequiredFields(value, requiredFields) ||
    (!allowUnknownFields &&
      Object.keys(value).some((field) => !acceptedFields.includes(field) && !optionalFields.includes(field)))
  )
    return ["agent runtime payload fields are incomplete or unknown"];
  if (
    type === "runtime_handoff_exported" &&
    (!/^[a-f0-9]{40}$/u.test(String(value.commit)) || !/^[a-f0-9]{64}$/u.test(String(value.sha256)))
  )
    return ["runtime handoff audit binding is invalid"];
  if (type === "runtime_cancel_requested" && value.reason !== undefined && !isNonEmptyString(value.reason))
    return ["runtime cancel request reason is invalid"];
  if (
    type === "runtime_steer_requested" &&
    (!isNonEmptyString(value.prompt) ||
      (value.mode !== undefined && !validRuntimeSteerMode(value.mode)) ||
      (value.expected !== undefined && !validRuntimeSteerRequestedExpected(value.expected, allowUnknownFields)))
  )
    return ["runtime steer request payload is invalid"];
  if (isInboxEventType(type)) return validateInboxEventPayload(type, value);
  const ids = acceptedFields.filter((field) => /(?:Id|Key)$/u.test(field));
  if (ids.some((field) => !isNonEmptyString(value[field]))) return ["agent runtime payload identity is invalid"];
  if (
    type === "runtime_installation_observed" &&
    (!isNonEmptyString(value.protocolFamily) ||
      !["wrapper", "hook"].includes(String(value.discoverySource)) ||
      !validCapabilities(value.capabilities) ||
      !isNonEmptyString(value.hostRef) ||
      !isNonEmptyString(value.version))
  )
    return ["runtime installation observation is invalid"];
  if (
    type === "runtime_dispatch_requested" &&
    (!validRef(value.definitionSnapshotRef) ||
      !validDefinitionSnapshot(value.definitionSnapshot, allowUnknownFields) ||
      value.instanceId !== value.definitionSnapshot.instanceId ||
      value.installationId !== value.definitionSnapshot.installationId ||
      value.kindId !== value.definitionSnapshot.kindId ||
      (/^artifact:runtime-definition\/sha256\/[0-9a-f]{64}$/u.test(String(value.definitionSnapshotRef)) &&
        value.definitionSnapshotRef !== runtimeDefinitionSnapshotArtifact(value.definitionSnapshot).ref))
  )
    return ["runtime definition snapshot is invalid"];
  if (
    type === "runtime_dispatch_requested" &&
    ((value.executionTarget !== undefined && !isCloudRuntimeExecutionTarget(value.executionTarget)) ||
      (value.startedAt !== undefined && !timestamp(String(value.startedAt))) ||
      (value.attemptIndex !== undefined && (!Number.isInteger(value.attemptIndex) || Number(value.attemptIndex) < 0)))
  )
    return ["runtime dispatch query metadata is invalid"];
  if (
    type === "runtime_dispatch_requested" &&
    ((value.agentDeclarationDigest !== undefined && !isSha256Digest(value.agentDeclarationDigest)) ||
      (value.skillSnapshotDigest !== undefined && !isSha256Digest(value.skillSnapshotDigest)))
  )
    return ["runtime dispatch identity digest is invalid"];
  if (
    type === "runtime_dispatch_requested" &&
    ((value.handoffEnabled !== undefined && typeof value.handoffEnabled !== "boolean") ||
      (value.acceptedCommit !== undefined && !/^[a-f0-9]{40}$/u.test(String(value.acceptedCommit))))
  )
    return ["runtime handoff metadata is invalid"];
  if (
    type === "runtime_dispatch_requested" &&
    ((value.launchedPermissionMode !== undefined && !validRuntimeLaunchPermissionMode(value.launchedPermissionMode)) ||
      (value.requestedPermissionMode !== undefined &&
        value.requestedPermissionMode !== null &&
        !validRuntimeLaunchPermissionMode(value.requestedPermissionMode)) ||
      (value.permissionModeSource !== undefined && !validRuntimePermissionModeSource(value.permissionModeSource)))
  )
    return ["runtime dispatch permission metadata is invalid"];
  if (
    type === "runtime_session_liveness_changed" &&
    value.stopUnconfirmed !== undefined &&
    (value.stopUnconfirmed !== true ||
      value.liveness !== "unknown" ||
      value.processGroupPid !== undefined ||
      value.controlRequest !== undefined ||
      value.controlReceipt !== undefined)
  )
    return ["runtime stop observation is invalid"];
  if (
    type === "runtime_session_started" &&
    (!validRef(value.definitionSnapshotRef) ||
      !Number.isInteger(value.launchGeneration) ||
      (value.launchGeneration as number) < 0 ||
      typeof value.attachable !== "boolean" ||
      (value.taskBinding !== undefined &&
        (!isRecord(value.taskBinding) ||
          !hasOnlyFields(value.taskBinding, ["taskId", "executionId"]) ||
          !isNonEmptyString(value.taskBinding.taskId) ||
          !isNonEmptyString(value.taskBinding.executionId))))
  )
    return ["runtime session start is invalid"];
  if (
    (type === "runtime_session_provider_bound" || type === "runtime_session_task_bound") &&
    !validRef(value.transcriptRef)
  )
    return ["runtime transcript ref is invalid"];
  if (type === "runtime_session_liveness_changed" && !["live", "stale", "unknown"].includes(String(value.liveness)))
    return ["runtime liveness transition is invalid"];
  if (
    type === "runtime_session_liveness_changed" &&
    value.processGroupPid !== undefined &&
    (!Number.isSafeInteger(value.processGroupPid) || Number(value.processGroupPid) <= 1)
  )
    return ["runtime process group identity is invalid"];
  if (
    type === "runtime_session_liveness_changed" &&
    value.providerUnreachable !== undefined &&
    value.providerUnreachable !== null &&
    !validRuntimeProviderUnreachable(value.providerUnreachable)
  )
    return ["runtime provider connectivity evidence is invalid"];
  if (
    type === "runtime_session_liveness_changed" &&
    value.controlRequest !== undefined &&
    value.controlReceipt !== undefined
  )
    return ["runtime control metadata is invalid"];
  if (
    type === "runtime_session_liveness_changed" &&
    value.controlRequest !== undefined &&
    !validRuntimeControlRequest(value.controlRequest, allowUnknownFields)
  )
    return ["runtime control request payload is invalid"];
  if (
    (type === "runtime_session_liveness_changed" || type === "runtime_session_provider_bound") &&
    value.controlReceipt !== undefined &&
    !validRuntimeControlReceipt(value.controlReceipt, allowUnknownFields)
  )
    return ["runtime control receipt payload is invalid"];
  if (
    type === "runtime_session_outcome_observed" &&
    (!["succeeded", "failed", "unknown", "cancelled", "stopped"].includes(String(value.outcome)) ||
      (value.exitCode !== null && (!Number.isInteger(value.exitCode) || (value.exitCode as number) < 0)) ||
      (value.reasonCode !== undefined && !isNonEmptyString(value.reasonCode)) ||
      (value.orphanRecovery !== undefined && !isOrphanRuntimeRecoveryAudit(value.orphanRecovery)) ||
      !validResult(value.resultRef, value.result, allowUnknownFields))
  )
    return ["runtime outcome observation is invalid"];
  if (
    type === "runtime_session_outcome_observed" &&
    ((value.endedAt !== undefined && !timestamp(String(value.endedAt))) ||
      (value.runtimeMetrics !== undefined && !validRuntimeDispatchMetrics(value.runtimeMetrics)) ||
      (value.attempt !== undefined &&
        (!isRecord(value.attempt) ||
          !hasOnlyFields(value.attempt, [
            "classification",
            "reason",
            ...["fallbackState", "fallbackSchedule", "faultClass", "resetAt"].filter((field) =>
              Object.hasOwn(value.attempt as object, field),
            ),
          ]) ||
          ![
            "provider_fault",
            "provider_quota",
            "worker_stop",
            "dispatch_stalled",
            "awaiting_ruling",
            "needs_attention",
            "gate_red",
            "completed_without_final_text",
          ].includes(String(value.attempt.classification)) ||
          !isNonEmptyString(value.attempt.reason) ||
          (value.attempt.faultClass !== undefined &&
            !["quota_exhausted", "rate_limited"].includes(String(value.attempt.faultClass))) ||
          (value.attempt.resetAt !== undefined && !timestamp(String(value.attempt.resetAt))) ||
          (value.attempt.fallbackSchedule !== undefined &&
            (value.attempt.fallbackState !== "scheduled" || !validFallbackSchedule(value.attempt.fallbackSchedule))) ||
          (value.attempt.fallbackState !== undefined &&
            value.attempt.fallbackState !== null &&
            value.attempt.fallbackState !== "scheduled" &&
            value.attempt.fallbackState !== "exhausted"))))
  )
    return ["runtime dispatch settlement metadata is invalid"];
  if (
    type === "runtime_session_outcome_observed" &&
    value.cacheWriteTokens !== undefined &&
    (!Number.isSafeInteger(value.cacheWriteTokens) || Number(value.cacheWriteTokens) < 0)
  )
    return ["runtime dispatch settlement metadata is invalid"];
  return [];
}

function validFallbackSchedule(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasRequiredFields(value, ["notBeforeAt", "nextProvider"]) &&
    Object.keys(value).every((key) => ["notBeforeAt", "nextProvider", "waitStartedAt"].includes(key)) &&
    timestamp(String(value.notBeforeAt)) &&
    (value.waitStartedAt === undefined || timestamp(String(value.waitStartedAt))) &&
    isRecord(value.nextProvider) &&
    isNonEmptyString(value.nextProvider.instance) &&
    Object.keys(value.nextProvider).every((key) => ["instance", "model"].includes(key)) &&
    (value.nextProvider.model === undefined || isNonEmptyString(value.nextProvider.model))
  );
}

function validRuntimeDispatchMetrics(value: unknown): value is RuntimeDispatchMetrics {
  if (
    !isRecord(value) ||
    !hasOnlyFields(value, [
      "inputTokens",
      "cacheReadTokens",
      "outputTokens",
      "totalTokens",
      "toolCallCount",
      "usageUnavailable",
    ])
  )
    return false;
  return (
    [value.inputTokens, value.cacheReadTokens, value.outputTokens, value.totalTokens, value.toolCallCount].every(
      (count) => Number.isSafeInteger(count) && Number(count) >= 0,
    ) && typeof value.usageUnavailable === "boolean"
  );
}
function validRuntimeProviderUnreachable(value: unknown): value is RuntimeProviderUnreachable {
  return (
    isRecord(value) &&
    hasOnlyFields(value, ["state", "lastProgressAt", "lastErrorAt", "lastError"]) &&
    value.state === "provider_unreachable" &&
    typeof value.lastProgressAt === "string" &&
    timestamp(value.lastProgressAt) &&
    typeof value.lastErrorAt === "string" &&
    timestamp(value.lastErrorAt) &&
    isNonEmptyString(value.lastError)
  );
}
export function validateAgentRuntimeEvent(value: unknown): readonly string[] {
  return validateAgentRuntimeEventFields(runtimeEventValidationInput(value), true);
}
// Two-step expand-and-contract (dec_659E15CF): persisted readers accept optional non-negative
// integer cacheWriteTokens now, while current writers emit only the 6-key baseline shape until
// after the N-1 window (shrink/write-enable window: 2026-12-21).
function runtimeEventValidationInput(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const sourceNormalized =
      writeSourceRuntimeSessionId(value.source) !== null ? { ...value, source: "remote_direct" } : value,
    payload = isRecord(sourceNormalized.payload) ? sourceNormalized.payload : null,
    metrics = payload && isRecord(payload.runtimeMetrics) ? payload.runtimeMetrics : null;
  if (
    metrics === null ||
    !Object.hasOwn(metrics, "cacheWriteTokens") ||
    !Number.isSafeInteger(metrics.cacheWriteTokens) ||
    Number(metrics.cacheWriteTokens) < 0
  )
    return sourceNormalized;
  const { cacheWriteTokens: _cacheWriteTokens, ...baselineMetrics } = metrics;
  return { ...sourceNormalized, payload: { ...payload, runtimeMetrics: baselineMetrics } };
}
export function validateCurrentAgentRuntimeEvent(value: unknown): readonly string[] {
  return validateAgentRuntimeEventFields(value, false);
}
function validateAgentRuntimeEventFields(value: unknown, allowUnknownFields: boolean): readonly string[] {
  if (
    !isRecord(value) ||
    !(allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, envelopeFields) ||
    value.schema !== "agent-runtime-event/v1" ||
    !agentRuntimeEventTypes.includes(value.type as AgentRuntimeEventType)
  )
    return ["agent runtime event envelope is invalid"];
  const errors = validateAgentRuntimePayloadFields(
    value.type as AgentRuntimeEventType,
    value.payload,
    allowUnknownFields,
  );
  if (errors.length) return errors;
  return validateEventEnvelopeIdentity(value, allowUnknownFields).length
    ? ["agent runtime event envelope identity is invalid"]
    : [];
}
export function isAgentRuntimeEvent(event: { readonly schema: string }): event is AgentRuntimeEventV1 {
  return event.schema === "agent-runtime-event/v1";
}
export function runtimeEventContentClaims(
  event: AgentRuntimeEventV1,
): readonly (RuntimeResultClaim | RuntimeDefinitionSnapshotClaim)[] {
  if (event.type === "runtime_session_outcome_observed")
    return event.payload.result === null ? [] : [event.payload.result];
  if (
    event.type === "runtime_dispatch_requested" &&
    /^artifact:runtime-definition\/sha256\/[0-9a-f]{64}$/u.test(event.payload.definitionSnapshotRef)
  )
    return [runtimeDefinitionSnapshotArtifact(event.payload.definitionSnapshot).claim];
  return [];
}

export function runtimeDefinitionSnapshotArtifact(definition: AgentDefinitionSnapshot): {
  readonly ref: string;
  readonly body: string;
  readonly claim: RuntimeDefinitionSnapshotClaim;
} {
  const body = stableStringify(definition),
    sha256 = sha256Text(body),
    claim = {
      sha256,
      size: Buffer.byteLength(body),
      mediaType: "application/vnd.harness.agent-definition-snapshot+json" as const,
    };
  return { ref: `artifact:runtime-definition/sha256/${sha256}`, body, claim };
}
export function runtimeSessionId(event: AgentRuntimeEventV1): string | null {
  return "runtimeSessionId" in event.payload ? event.payload.runtimeSessionId : null;
}
export function runtimeExecutionLinkForEvent(
  event: AgentRuntimeEventV1,
): { readonly runtimeSessionId: string; readonly taskId: string; readonly executionId: string } | null {
  if (event.type === "runtime_session_task_bound") return event.payload;
  if (event.type !== "runtime_session_started" || event.payload.taskBinding === undefined) return null;
  return { runtimeSessionId: event.payload.runtimeSessionId, ...event.payload.taskBinding };
}
export function reduceRuntimeInstallation(
  current: RuntimeInstallation | null,
  event: AgentRuntimeEventV1,
): RuntimeInstallation | null {
  if (event.type !== "runtime_installation_observed") return current;
  const value = event.payload;
  return {
    installationId: value.installationId,
    kindId: value.kindId,
    protocolFamily: value.protocolFamily,
    hostRef: value.hostRef,
    version: value.version,
    discoverySource: value.discoverySource,
    effectiveCapabilities: value.capabilities,
    lastObservedAt: event.occurredAt,
  };
}
export function reduceRuntimeSession(
  current: RuntimeSession | null,
  event: AgentRuntimeEventV1,
  options: { readonly allowPreSessionTerminal?: boolean } = {},
): RuntimeSession | null {
  if (event.type === "runtime_session_started") {
    const value = event.payload;
    if (current !== null) {
      if (value.launchGeneration < current.launchGeneration)
        throw new RuntimeSessionAdoptionStaleError(
          `runtime session ${value.runtimeSessionId} launch generation is stale`,
        );
      if (
        value.launchGeneration !== current.launchGeneration ||
        value.instanceId !== current.instanceId ||
        value.installationId !== current.installationId ||
        value.kindId !== current.kindId ||
        value.definitionSnapshotRef !== current.definitionSnapshotRef ||
        value.attachable !== current.attachable
      )
        throw new RuntimeSessionFieldConflictError(`runtime session ${value.runtimeSessionId} start fields changed`);
      return current;
    }
    return {
      runtimeSessionId: value.runtimeSessionId,
      instanceId: value.instanceId,
      installationId: value.installationId,
      kindId: value.kindId,
      definitionSnapshotRef: value.definitionSnapshotRef,
      providerSessionId: null,
      transcriptRef: null,
      launchGeneration: value.launchGeneration,
      liveness: "live",
      attachable: value.attachable,
      taskBindings: value.taskBinding
        ? [
            {
              ...value.taskBinding,
              providerSessionId: null,
              transcriptRef: null,
              boundAt: event.occurredAt,
            },
          ]
        : [],
      outcome: null,
      exitCode: null,
      resultRef: null,
      lastObservedAt: event.occurredAt,
    };
  }
  if (
    event.type === "runtime_squad_run_observed" ||
    event.type === "runtime_dispatch_requested" ||
    event.type === "runtime_dispatch_outcome_unknown" ||
    event.type === "runtime_handoff_exported" ||
    event.type === "runtime_handoff_revoked" ||
    event.type === "runtime_cancel_requested" ||
    event.type === "runtime_steer_requested" ||
    event.type === "runtime_installation_observed" ||
    isInboxEventType(event.type)
  )
    return current;
  const sessionId = runtimeSessionId(event);
  if (sessionId === null) return current;
  if (
    current === null &&
    options.allowPreSessionTerminal &&
    (event.type === "runtime_session_exited" || event.type === "runtime_session_outcome_observed")
  )
    return null;
  if (current === null || current.runtimeSessionId !== sessionId)
    throw new Error(`runtime session ${sessionId} has not started`);
  if (event.type === "runtime_session_provider_bound") {
    if (current.providerSessionId !== null) {
      if (
        current.providerSessionId !== event.payload.providerSessionId ||
        current.transcriptRef !== event.payload.transcriptRef
      )
        throw new RuntimeSessionFieldConflictError(`runtime session ${sessionId} provider binding changed`);
      return current;
    }
    if (event.payload.controlReceipt !== undefined)
      throw new Error(`runtime session ${sessionId} has no provider binding for control receipt`);
    return {
      ...current,
      providerSessionId: event.payload.providerSessionId,
      transcriptRef: event.payload.transcriptRef,
      lastObservedAt: event.occurredAt,
    };
  }
  if (event.type === "runtime_session_task_bound") {
    if (current.providerSessionId !== null && current.providerSessionId !== event.payload.providerSessionId)
      throw new RuntimeSessionFieldConflictError(`runtime session ${sessionId} task binding changed provider session`);
    const binding = {
        taskId: event.payload.taskId,
        executionId: event.payload.executionId,
        providerSessionId: event.payload.providerSessionId,
        transcriptRef: event.payload.transcriptRef,
        boundAt: event.occurredAt,
      },
      existingBinding = current.taskBindings.find((value) => value.taskId === binding.taskId);
    if (existingBinding) {
      if (
        existingBinding.executionId !== binding.executionId ||
        (existingBinding.providerSessionId !== null &&
          existingBinding.providerSessionId !== binding.providerSessionId) ||
        (existingBinding.transcriptRef !== null && existingBinding.transcriptRef !== binding.transcriptRef)
      )
        throw new RuntimeSessionFieldConflictError(`runtime session ${sessionId} task binding changed`);
      if (existingBinding.providerSessionId === null || existingBinding.transcriptRef === null)
        return {
          ...current,
          providerSessionId: binding.providerSessionId,
          transcriptRef: binding.transcriptRef,
          taskBindings: current.taskBindings.map((value) =>
            value === existingBinding ? { ...existingBinding, ...binding } : value,
          ),
          lastObservedAt: event.occurredAt,
        };
      return current;
    }
    const taskBindings = [
      ...current.taskBindings.filter(
        (value) => value.taskId !== binding.taskId || value.executionId !== binding.executionId,
      ),
      binding,
    ];
    return {
      ...current,
      providerSessionId: binding.providerSessionId,
      transcriptRef: binding.transcriptRef,
      taskBindings,
      lastObservedAt: event.occurredAt,
    };
  }
  if (event.type === "runtime_session_liveness_changed") {
    if (!runtimeSessionAcceptsLivenessEvent(current)) throw new Error(`runtime session ${sessionId} already exited`);
    if (isRuntimeControlCarrierEvent(event)) return current;
    return {
      ...current,
      liveness: event.payload.liveness,
      attachable: event.payload.liveness === "live" ? true : current.attachable,
      ...(event.payload.providerUnreachable === undefined
        ? {}
        : { providerUnreachable: event.payload.providerUnreachable }),
      lastObservedAt: event.occurredAt,
    };
  }
  if (event.type === "runtime_session_cancelled") {
    if (current.cancelledBy || current.outcome !== null) return current;
    return {
      ...current,
      liveness: "exited",
      attachable: false,
      cancelledBy: event.actor,
      lastObservedAt: event.occurredAt,
    };
  }
  if (event.type === "runtime_session_exited" && current.liveness === "exited" && current.outcome !== null)
    return current;
  if (event.type === "runtime_session_exited")
    return { ...current, liveness: "exited", attachable: false, lastObservedAt: event.occurredAt };
  if (event.type === "runtime_session_outcome_observed") {
    // A ruling answers the dispatch group's outstanding ask. It is a new observation of an
    // already stopped session, not a replacement for that session's immutable terminal result.
    if (event.payload.reasonCode === "ruling_resolved" && current.outcome !== null)
      return { ...current, lastObservedAt: event.occurredAt };
    if (current.outcome !== null) {
      if (
        current.outcome !== event.payload.outcome ||
        current.exitCode !== event.payload.exitCode ||
        current.resultRef !== event.payload.resultRef ||
        current.reasonCode !== event.payload.reasonCode
      )
        throw new RuntimeSessionFieldConflictError(`runtime session ${sessionId} outcome changed`);
      return current;
    }
    return {
      ...current,
      ...(event.payload.orphanRecovery && event.payload.reasonCode === "ruling_resolved"
        ? { liveness: "unknown" as const, attachable: false }
        : isZombieReapOutcome(event)
          ? { liveness: "unknown" as const, attachable: false }
          : {}),
      outcome: event.payload.outcome,
      exitCode: event.payload.exitCode,
      resultRef: event.payload.resultRef,
      ...(event.payload.reasonCode ? { reasonCode: event.payload.reasonCode } : {}),
      lastObservedAt: event.occurredAt,
    };
  }
  return current;
}
/** Canonical domain judgment: whether a RuntimeSession can still accept a `runtime_session_liveness_changed` event (F11 / N-1 reducer invariant). */
export function runtimeSessionAcceptsLivenessEvent(session: Pick<RuntimeSession, "liveness">): boolean {
  return session.liveness !== "exited";
}

/** Canonical carrier liveness for additive remote control events: preserves non-exited liveness without emitting `"exited"`. */
export function runtimeSessionCarrierLiveness(
  session: Pick<RuntimeSession, "liveness">,
): Exclude<RuntimeLiveness, "exited"> {
  return runtimeSessionAcceptsLivenessEvent(session)
    ? (session.liveness as Exclude<RuntimeLiveness, "exited">)
    : "unknown";
}

/** Canonical domain judgment: whether an event is a remote control request/receipt carrier that must not forge process liveness or lastObservedAt (F18). */
export function isRuntimeControlCarrierEvent(event: AgentRuntimeEventV1): boolean {
  if (event.type === "runtime_session_liveness_changed")
    return event.payload.controlRequest !== undefined || event.payload.controlReceipt !== undefined;
  if (event.type === "runtime_session_provider_bound") return event.payload.controlReceipt !== undefined;
  return false;
}

export function markRuntimeSessionUnknown(session: RuntimeSession): RuntimeSession {
  return session.liveness === "exited" || (session.liveness === "unknown" && !session.attachable)
    ? session
    : { ...session, liveness: "unknown", attachable: false };
}
export function unavailableSessionIdentity(runtime = "unavailable"): SessionIdentity {
  return { runtime, sessionId: null, transcriptReachability: "unavailable" };
}
export function sessionProvenance(identity: SessionIdentity, boundAt: string): SessionProvenanceV1 {
  return { ...identity, boundAt };
}
export function validateSessionIdentity(value: unknown): value is SessionIdentity {
  return (
    isRecord(value) &&
    hasOnlyFields(value, ["runtime", "sessionId", "transcriptReachability"]) &&
    isNonEmptyString(value.runtime) &&
    transcriptReachabilityStates.includes(value.transcriptReachability as TranscriptReachability) &&
    (value.sessionId === null
      ? value.transcriptReachability === "unavailable"
      : isNonEmptyString(value.sessionId) && value.transcriptReachability !== "unavailable")
  );
}
export function validateSessionProvenance(value: unknown, allowUnknownFields = false): value is SessionProvenanceV1 {
  const fields = ["runtime", "sessionId", "transcriptReachability", "boundAt"];
  return (
    isRecord(value) &&
    (allowUnknownFields ? hasRequiredFields(value, fields) : hasOnlyFields(value, fields)) &&
    validateSessionIdentity({
      runtime: value.runtime,
      sessionId: value.sessionId,
      transcriptReachability: value.transcriptReachability,
    }) &&
    timestamp(value.boundAt)
  );
}
function validCapabilities(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((item) => runtimeCapabilities.includes(item as RuntimeCapability)) &&
    new Set(value).size === value.length
  );
}
function validDefinitionSnapshot(value: unknown, allowUnknownFields: boolean): value is AgentDefinitionSnapshot {
  const record = isRecord(value) ? value : null,
    required = [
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
    allowed = [...required, "endpointKind", "baseUrlHash", "fast", "webSearch", "mcpPolicy"],
    historicalBaseUrl =
      allowUnknownFields &&
      record !== null &&
      Object.hasOwn(record, "baseUrl") &&
      !Object.hasOwn(record, "endpointKind") &&
      (record.baseUrl === null || isNonEmptyString(record.baseUrl)),
    endpointKind = record?.endpointKind,
    baseUrlHash = record?.baseUrlHash,
    endpointFieldsValid =
      (endpointKind === "official" && baseUrlHash === null) ||
      (endpointKind === "custom" && typeof baseUrlHash === "string" && /^sha256:[0-9a-f]{16}$/u.test(baseUrlHash)),
    snapshotShapeValid =
      historicalBaseUrl || (record !== null && !Object.hasOwn(record, "baseUrl") && endpointFieldsValid);
  return (
    isRecord(value) &&
    required.every((field) => Object.hasOwn(value, field)) &&
    (allowUnknownFields || Object.keys(value).every((field) => allowed.includes(field))) &&
    snapshotShapeValid &&
    value.schema === "agent-definition-snapshot/v1" &&
    value.configVersion === 1 &&
    [value.instanceId, value.installationId, value.providerId, value.model].every(isNonEmptyString) &&
    isNonEmptyString(value.kindId) &&
    (value.reasoningEffort === null || isNonEmptyString(value.reasoningEffort)) &&
    (value.fast === undefined || typeof value.fast === "boolean") &&
    (value.webSearch === undefined || ["disabled", "cached", "live"].includes(String(value.webSearch))) &&
    (value.mcpPolicy === undefined || ["disabled", "inherit"].includes(String(value.mcpPolicy))) &&
    ["subscription", "api-key"].includes(String(value.authMode))
  );
}
function validResult(ref: unknown, value: unknown, allowUnknownFields: boolean): value is RuntimeResultClaim | null {
  if (value === null) return /^artifact:runtime-result\/sha256\/[0-9a-f]{64}$/u.test(String(ref));
  return (
    isRecord(value) &&
    (allowUnknownFields ? hasRequiredFields : hasOnlyFields)(value, ["sha256", "size", "mediaType"]) &&
    typeof value.sha256 === "string" &&
    /^[0-9a-f]{64}$/u.test(value.sha256) &&
    Number.isInteger(value.size) &&
    (value.size as number) >= 0 &&
    value.mediaType === "text/plain; charset=utf-8" &&
    ref === `artifact:runtime-result/sha256/${value.sha256}`
  );
}
export function validRuntimeLaunchPermissionMode(value: unknown): value is RuntimeLaunchPermissionMode {
  return typeof value === "string" && (runtimeLaunchPermissionModes as readonly string[]).includes(value);
}
export function clampPermissionMode(
  ceiling: RuntimeLaunchPermissionMode | undefined,
  requested: RuntimeLaunchPermissionMode,
): RuntimeLaunchPermissionMode;
export function clampPermissionMode(
  ceiling: RuntimeLaunchPermissionMode | undefined,
  requested: RuntimeLaunchPermissionMode | undefined,
): RuntimeLaunchPermissionMode | undefined;
/** Clamps a requested permission mode to an Agent's declared ceiling (`read-only < workspace-write < bypass`). */
export function clampPermissionMode(
  ceiling: RuntimeLaunchPermissionMode | undefined,
  requested: RuntimeLaunchPermissionMode | undefined,
): RuntimeLaunchPermissionMode | undefined {
  if (ceiling === undefined) return requested;
  if (requested === undefined) return ceiling;
  return runtimeLaunchPermissionModes.indexOf(ceiling) <= runtimeLaunchPermissionModes.indexOf(requested)
    ? ceiling
    : requested;
}
/** Resolves a scheduled dispatch permission mode without exceeding the Agent's declared ceiling. */
export function resolveScheduledPermissionMode(input: {
  readonly agentPermissionMode?: RuntimeLaunchPermissionMode;
  readonly scheduleDefault: RuntimeLaunchPermissionMode;
}): RuntimeLaunchPermissionMode {
  return clampPermissionMode(input.agentPermissionMode, input.scheduleDefault);
}
export function validRuntimePermissionModeSource(value: unknown): value is RuntimePermissionModeSource {
  return typeof value === "string" && (runtimePermissionModeSources as readonly string[]).includes(value);
}
function validRuntimeSteerMode(value: unknown): value is RuntimeSteerMode {
  return typeof value === "string" && (runtimeSteerModes as readonly string[]).includes(value);
}
function validRuntimeControlRequest(value: unknown, allowUnknownFields: boolean): boolean {
  if (!isRecord(value)) return false;
  if (value.action === "cancel") {
    const required = ["action", "controlRequestId", "targetNodeId"],
      allowed = [...required, "reason"];
    if (!hasRequiredFields(value, required)) return false;
    if (!allowUnknownFields && Object.keys(value).some((key) => !allowed.includes(key))) return false;
    return (
      isNonEmptyString(value.controlRequestId) &&
      isNonEmptyString(value.targetNodeId) &&
      (value.reason === undefined || isNonEmptyString(value.reason))
    );
  }
  if (value.action === "steer") {
    const required = ["action", "controlRequestId", "targetNodeId", "dispatchId", "prompt"],
      allowed = [...required, "mode", "expected"];
    if (!hasRequiredFields(value, required)) return false;
    if (!allowUnknownFields && Object.keys(value).some((key) => !allowed.includes(key))) return false;
    return (
      isNonEmptyString(value.controlRequestId) &&
      isNonEmptyString(value.targetNodeId) &&
      isNonEmptyString(value.dispatchId) &&
      isNonEmptyString(value.prompt) &&
      (value.mode === undefined || validRuntimeSteerMode(value.mode)) &&
      (value.expected === undefined || validRuntimeSteerRequestedExpected(value.expected, allowUnknownFields))
    );
  }
  return false;
}
function validRuntimeControlReceipt(value: unknown, allowUnknownFields: boolean): boolean {
  if (!isRecord(value)) return false;
  const required = ["action", "controlRequestId", "requestOpId", "status"],
    allowed = [...required, "dispatchId", "steerVersion", "reasonCode", "message"];
  if (!hasRequiredFields(value, required)) return false;
  if (!allowUnknownFields && Object.keys(value).some((key) => !allowed.includes(key))) return false;
  return (
    value.action === "steer" &&
    isNonEmptyString(value.controlRequestId) &&
    isNonEmptyString(value.requestOpId) &&
    (value.status === "applied" || value.status === "rejected") &&
    (value.dispatchId === undefined || isNonEmptyString(value.dispatchId)) &&
    (value.steerVersion === undefined ||
      (Number.isSafeInteger(value.steerVersion) && Number(value.steerVersion) >= 0)) &&
    (value.reasonCode === undefined || isNonEmptyString(value.reasonCode)) &&
    (value.message === undefined || isNonEmptyString(value.message))
  );
}
function validRuntimeSteerRequestedExpected(value: unknown, allowUnknownFields: boolean): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  const allowed = ["repoId", "taskless", "taskId", "executionId", "dispatchId", "version"];
  if (!allowUnknownFields && keys.some((key) => !allowed.includes(key))) return false;
  for (const field of ["repoId", "taskId", "executionId", "dispatchId"] as const)
    if (value[field] !== undefined && !isNonEmptyString(value[field])) return false;
  if (value.taskless !== undefined && value.taskless !== true) return false;
  if (value.taskless === true && (value.taskId !== undefined || value.executionId !== undefined)) return false;
  if (value.version !== undefined && (!Number.isSafeInteger(value.version) || Number(value.version) < 0)) return false;
  return true;
}
function validRef(value: unknown): boolean {
  return typeof value === "string" && /^(?:artifact|file|provider):[^\r\n]{1,512}$/u.test(value);
}

/**
 * Center judgment for a runtime that still holds a provider slot after its heartbeat stopped.
 * A fresh canonical observation or a live stream is not a zombie. Physical stop is not claimed
 * here; callers release the slot as an abandonment with an explicit reason code.
 * Kept in this module so the writer import graph does not gain another domain file.
 */
export const ownerCancelForceKillReasonCode = "owner_cancel_force_kill";

export const zombieReapReasonCodes = ["watchdog_hard_limit", "cancel_unacked"] as const;

export type ZombieReapReasonCode = (typeof zombieReapReasonCodes)[number];

export function isZombieReapReasonCode(value: string | undefined): value is ZombieReapReasonCode {
  return value === "watchdog_hard_limit" || value === "cancel_unacked";
}

/** Outcome that closes a slot without inventing process-group stop proof. */
export function isZombieReapOutcome(input: { readonly type: string }): boolean {
  const payload = outcomeFields(input);
  return (
    input.type === "runtime_session_outcome_observed" &&
    isZombieReapReasonCode(payload?.reasonCode) &&
    payload?.outcome === "cancelled" &&
    payload?.exitCode === null
  );
}

function outcomeFields(input: { readonly type: string }):
  | {
      readonly reasonCode?: string;
      readonly outcome?: string;
      readonly exitCode?: number | null;
    }
  | undefined {
  return (
    input as {
      readonly payload?: {
        readonly reasonCode?: string;
        readonly outcome?: string;
        readonly exitCode?: number | null;
      };
    }
  ).payload;
}

export interface RuntimeZombieReapFacts {
  readonly nowMs: number;
  readonly admittedAtMs: number;
  readonly lastObservedAtMs: number;
  /** Latest streamed output on a process this daemon still holds. Canonical events do not carry it. */
  readonly liveOutputAtMs?: number | null;
  /** The process is still in this daemon's runtime table. Never a hard-limit reap. */
  readonly locallyHeldLive?: boolean;
  readonly cancelRequestedAtMs: number | null;
  readonly hardLimitMs: number;
  readonly heartbeatStaleMs: number;
  readonly cancelUnackedMs: number;
}

/**
 * `cancel_unacked` wins when a recorded cancel has aged out and nothing canonical was observed after it.
 * Flowing output, a fresh canonical observation, or a locally held live process is not `watchdog_hard_limit`.
 */
export function judgeRuntimeZombieReap(input: RuntimeZombieReapFacts): ZombieReapReasonCode | null {
  const liveOutputAtMs = finiteInstant(input.liveOutputAtMs);
  if (!Number.isFinite(input.nowMs) || !Number.isFinite(input.admittedAtMs) || !Number.isFinite(input.lastObservedAtMs))
    return null;
  if (!usableSpan(input.hardLimitMs) || !usableSpan(input.heartbeatStaleMs) || !usableSpan(input.cancelUnackedMs))
    return null;
  const canonicalIdleMs = input.nowMs - input.lastObservedAtMs,
    liveIdleMs = liveOutputAtMs === null ? Number.POSITIVE_INFINITY : input.nowMs - liveOutputAtMs;
  if (canonicalIdleMs < input.heartbeatStaleMs || liveIdleMs < input.heartbeatStaleMs) return null;
  if (
    input.cancelRequestedAtMs !== null &&
    Number.isFinite(input.cancelRequestedAtMs) &&
    input.lastObservedAtMs <= input.cancelRequestedAtMs &&
    spanElapsed(input.nowMs - input.cancelRequestedAtMs, input.cancelUnackedMs)
  )
    return "cancel_unacked";
  if (input.locallyHeldLive === true) return null;
  if (spanElapsed(input.nowMs - input.admittedAtMs, input.hardLimitMs)) return "watchdog_hard_limit";
  return null;
}

function finiteInstant(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function usableSpan(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function spanElapsed(elapsed: number, span: number): boolean {
  return elapsed >= span;
}

/** Reads the existing native print span (`120m`) without a second timeout declaration. */
export function nativePrintSpanMs(value: string): number {
  const match = /^(\d+)([smh])$/u.exec(value);
  if (!match) throw new Error(`Cannot read native print span ${value}`);
  const count = Number(match[1]);
  const unit = match[2];
  if (unit === "s") return count * 1000;
  if (unit === "m") return count * 60_000;
  return count * 3_600_000;
}
