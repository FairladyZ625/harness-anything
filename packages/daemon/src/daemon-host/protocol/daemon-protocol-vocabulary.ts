import { daemonProtocolFleetPolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type {
  BlockingLabel,
  DaemonRepoMode,
  DecisionCapabilityId,
  DecisionCapabilityReason,
  DecisionProviderVendor,
  MaterializationState,
  ReviewFindingCategory,
  ReviewDecisionCheckV1,
  ReviewFindingLabel,
  ReviewReverifyMode,
  TaskBoardColumnId,
  TaskCapabilityId,
  TaskCapabilityReason,
  TaskPhaseReason,
  UseCaseProjectionName as KernelUseCaseProjectionName,
  taskPhaseSteps,
} from "@harness-anything/kernel";
import type { CanonicalMaterializationState } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import type {
  ResidentCeoCaller,
  ResidentCeoDelegationStatus,
  ResidentCeoApprovalGateMode,
  ResidentCeoExecutionPolicy,
  ResidentCeoHistoryCauseFilter,
  ResidentCeoMode,
  ResidentCeoProposalStatus,
  ResidentCeoWakeCause,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import type { TaskDeliveryStage } from "./daemon-protocol-results.ts";

export const AGENDA_PIN_CRITERIA = "blocking an active work or awaiting owner decision; otherwise leave unpinned";

// daemon-status-vocabulary:generated:start
export const taskStatusWords = ["planned", "active", "submitted", "blocked", "in_review", "done", "cancelled"] as const;

export const decisionStateWords = [
  "proposed",
  "in_effect",
  "rejected",
  "deferred",
  "superseded",
  "outcome_retired",
] as const;

export const factLivenessWords = ["standing", "superseded_fact"] as const;

export const dispatchAttemptPhaseWords = ["starting", "running", "settling", "closed"] as const;

export const dispatchGroupPhaseWords = [
  "starting",
  "running",
  "settling",
  "waiting_backoff",
  "awaiting_ruling",
  "closed",
] as const;

export const dispatchReservationStateWords = ["reserved", "held", "released"] as const;

export const dispatchCapacityDispositionWords = ["busy", "recovering", "free"] as const;

export const dispatchDisplayStatusWords = [
  "running",
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
  "stopped",
  "blocked",
  "lost",
] as const;

// daemon-status-vocabulary:generated:end

export const executionV1StateWords = ["active", "submitted", "changes_requested", "accepted", "abandoned"] as const;

export const executionStateWords = ["active", "submitted", "changes_requested", "accepted", "abandoned"] as const;

/** Wire mirror for the owner finding ruling vocabulary; registered against the kernel authority. */
export const reviewFindingDispositionWords = Object.freeze([
  "blocker",
  "non_blocking",
  "nit",
  "pre_existing",
  "false_positive",
] as const);

/** Wire mirrors of the kernel finding vocabularies; the kernel remains the source of truth. */
export const reviewFindingCategoryWords = Object.freeze([
  "correctness",
  "completeness",
  "ci-required",
  "migration",
  "decision-break",
  "security-auth",
  "data-loss",
  "evidence",
  "wording",
  "test-only",
  "style",
  "diagnostic",
  "cleanup",
] as const satisfies readonly ReviewFindingCategory[]);
export const reviewFindingCategoryWordsAreExact: [ReviewFindingCategory] extends [
  (typeof reviewFindingCategoryWords)[number],
]
  ? true
  : never = true;

export const reviewDecisionCheckStatusWords = Object.freeze([
  "satisfied",
  "not_applicable",
] as const satisfies readonly ReviewDecisionCheckV1["status"][]);
export const reviewDecisionCheckStatusWordsAreExact: [ReviewDecisionCheckV1["status"]] extends [
  (typeof reviewDecisionCheckStatusWords)[number],
]
  ? true
  : never = true;

export const reviewReverifyModeWords = Object.freeze([
  "owner-verify",
  "re-review",
] as const satisfies readonly ReviewReverifyMode[]);
export const reviewReverifyModeWordsAreExact: [ReviewReverifyMode] extends [(typeof reviewReverifyModeWords)[number]]
  ? true
  : never = true;

export const reviewFindingLabelWords = Object.freeze([
  "Important",
  "Nit",
  "Pre-existing",
] as const satisfies readonly ReviewFindingLabel[]);
export const reviewFindingLabelWordsAreExact: [ReviewFindingLabel] extends [(typeof reviewFindingLabelWords)[number]]
  ? true
  : never = true;

export const residentCeoModeWords = Object.freeze([
  "advisory",
  "supervised",
  "autonomous",
] as const satisfies readonly ResidentCeoMode[]);

export const residentCeoExecutionPolicyWords = Object.freeze([
  "advisory-only",
  "approval-gated",
] as const satisfies readonly ResidentCeoExecutionPolicy[]);

export const residentCeoApprovalGateModeWords = Object.freeze([
  "off",
  "secondary-guard",
  "auto-promote",
] as const satisfies readonly ResidentCeoApprovalGateMode[]);

export const residentCeoProposalStatusWords = Object.freeze([
  "pending_approval",
  "promoted",
  "rejected",
  "failed",
] as const satisfies readonly ResidentCeoProposalStatus[]);

export const residentCeoCallerKindWords = Object.freeze([
  "external",
  "service",
  "agent",
  "human",
] as const satisfies readonly ResidentCeoCaller["kind"][]);

export const residentCeoDelegationStatusWords = Object.freeze([
  "accepted",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly ResidentCeoDelegationStatus[]);

export const residentCeoWakeCauseWords = Object.freeze([
  "heartbeat",
  "peer-request",
  "human-chat",
  "delegation",
] as const satisfies readonly ResidentCeoWakeCause[]);

export const residentCeoHistoryCauseFilterWords = Object.freeze([
  "human-chat",
  "peer-request",
  "heartbeat",
  "delegation",
  "all",
] as const satisfies readonly ResidentCeoHistoryCauseFilter[]);

type _AssertExactResidentCeoMode = [ResidentCeoMode] extends [(typeof residentCeoModeWords)[number]] ? true : never;
type _AssertExactResidentCeoExecutionPolicy = [ResidentCeoExecutionPolicy] extends [
  (typeof residentCeoExecutionPolicyWords)[number],
]
  ? true
  : never;
type _AssertExactResidentCeoApprovalGateMode = [ResidentCeoApprovalGateMode] extends [
  (typeof residentCeoApprovalGateModeWords)[number],
]
  ? true
  : never;
type _AssertExactResidentCeoProposalStatus = [ResidentCeoProposalStatus] extends [
  (typeof residentCeoProposalStatusWords)[number],
]
  ? true
  : never;
type _AssertExactResidentCeoWakeCause = [ResidentCeoWakeCause] extends [(typeof residentCeoWakeCauseWords)[number]]
  ? true
  : never;
type _AssertExactResidentCeoHistoryCauseFilter = [ResidentCeoHistoryCauseFilter] extends [
  (typeof residentCeoHistoryCauseFilterWords)[number],
]
  ? true
  : never;
export type ResidentCeoProtocolVocabularyExact = readonly [
  _AssertExactResidentCeoMode,
  _AssertExactResidentCeoExecutionPolicy,
  _AssertExactResidentCeoApprovalGateMode,
  _AssertExactResidentCeoProposalStatus,
  _AssertExactResidentCeoWakeCause,
  _AssertExactResidentCeoHistoryCauseFilter,
];

export const decisionProviderVendorWords = Object.freeze([
  "openrouter",
  "google",
  "perplexity",
  "decisions-http",
  "openai-compatible",
  "anthropic",
] as const satisfies readonly DecisionProviderVendor[]);
export const decisionProviderVendorWordsAreExact: [DecisionProviderVendor] extends [
  (typeof decisionProviderVendorWords)[number],
]
  ? true
  : never = true;

export const leasePhaseWords = ["reserving", "held", "orphaned", "released"] as const;

/** Wire copies of the Relation vocabulary; the status-vocabulary ratchet pins them to the kernel authority. */
export const relationStateWords = ["active", "retired"] as const;
export const relationFreshnessWords = ["current", "suspect", "orphaned"] as const;
export const relationTypeWords = [
  "supports",
  "supersedes",
  "refines",
  "narrows",
  "derives",
  "blocks",
  "relates",
  "implements",
  "depends-on",
  "produces",
  "evidences",
  "evidenced-by",
  "refuted-by",
  "invalidated-by",
  "supersedes-fact",
  "executes",
  "reviews",
  "owns",
  "dispatches",
  "awaits",
] as const;
export const awaitsAskKindWords = ["question", "acceptance", "consent", "reopen"] as const;
export const relationStrengthWords = ["strong", "weak"] as const;
export const relationDirectionWords = ["directed", "undirected"] as const;
export const relationOriginWords = ["declared", "imported_snapshot", "generated", "inferred"] as const;

export const packageDispositionWords = ["active", "archived", "tombstoned"] as const;

/** Wire mirror of canonical entity document materialization states. */
export const canonicalMaterializationStateWords = Object.freeze([
  "materialized",
  "dematerialized_terminal",
  "skipped_by_node_policy",
] as const satisfies readonly CanonicalMaterializationState[]);
export const canonicalMaterializationStateWordsAreExact: [CanonicalMaterializationState] extends [
  (typeof canonicalMaterializationStateWords)[number],
]
  ? true
  : never = true;

/** Wire mirror of the kernel SQLite-to-Git publication health vocabulary. */
export const materializationStateWords = Object.freeze([
  "ok",
  "retrying",
  "failed",
] as const satisfies readonly MaterializationState[]);
export const materializationStateWordsAreExact: [MaterializationState] extends [
  (typeof materializationStateWords)[number],
]
  ? true
  : never = true;

// The `task-board-rows` projection's wire mirrors. Same bidirectional check as the other mirrors
// below: the kernel judgment stays the authority for what a column or a rejection reason means,
// and a mirror that stops matching it fails compilation instead of drifting onto the wire.
export const taskBoardColumnWords = Object.freeze([
  "open",
  "blocked",
  "in_review",
  "terminal",
] as const satisfies readonly TaskBoardColumnId[]);

export const taskBoardColumnWordsAreExact: [TaskBoardColumnId] extends [(typeof taskBoardColumnWords)[number]]
  ? true
  : never = true;

export const taskCapabilityIdWords = Object.freeze([
  "start",
  "progress",
  "submit",
  "review",
  "complete",
  "archive",
] as const satisfies readonly TaskCapabilityId[]);

export const taskCapabilityIdWordsAreExact: [TaskCapabilityId] extends [(typeof taskCapabilityIdWords)[number]]
  ? true
  : never = true;

export const taskCapabilityReasonWords = Object.freeze([
  "invalid_disposition",
  "invalid_transition",
  "lease_required",
  "lease_conflict",
  "completion_blocked",
  "blocked",
  "unknown",
] as const satisfies readonly TaskCapabilityReason[]);

export const taskCapabilityReasonWordsAreExact: [TaskCapabilityReason] extends [
  (typeof taskCapabilityReasonWords)[number],
]
  ? true
  : never = true;

export const taskPhaseReasonWords = Object.freeze([
  "blocked_overlay",
  "terminal_cancelled",
  "phase_unresolved",
] as const satisfies readonly TaskPhaseReason[]);

export const taskPhaseReasonWordsAreExact: [TaskPhaseReason] extends [(typeof taskPhaseReasonWords)[number]]
  ? true
  : never = true;

export const taskPhaseStepWords = Object.freeze([
  "planned",
  "active",
  "submitted",
  "in_review",
  "done",
] as const satisfies typeof taskPhaseSteps);

export const taskPhaseStepWordsAreExact: [typeof taskPhaseSteps] extends [typeof taskPhaseStepWords] ? true : never =
  true;

/** The live floor's delivery-stage judgment; the daemon owns both the words and the derivation. */
export const taskDeliveryStageWords = Object.freeze([
  "implementing",
  "rework",
  "delivered",
  "reviewing",
  "awaiting_owner",
  "merge_ready",
  "queued",
  "waiting_upstream",
  "done",
] as const satisfies readonly TaskDeliveryStage[]);

export const taskDeliveryStageWordsAreExact: [TaskDeliveryStage] extends [(typeof taskDeliveryStageWords)[number]]
  ? true
  : never = true;

export const blockingLabelWords = Object.freeze([
  "relations",
  "cycle",
  "unresolved",
  "none",
] as const satisfies readonly BlockingLabel[]);

export const blockingLabelWordsAreExact: [BlockingLabel] extends [(typeof blockingLabelWords)[number]] ? true : never =
  true;

export const decisionCapabilityIdWords = Object.freeze([
  "accept",
  "reject",
  "defer",
  "supersede",
  "retire",
] as const satisfies readonly DecisionCapabilityId[]);

export const decisionCapabilityIdWordsAreExact: [DecisionCapabilityId] extends [
  (typeof decisionCapabilityIdWords)[number],
]
  ? true
  : never = true;

export const decisionCapabilityReasonWords = Object.freeze([
  "invalid_transition",
] as const satisfies readonly DecisionCapabilityReason[]);

export const decisionCapabilityReasonWordsAreExact: [DecisionCapabilityReason] extends [
  (typeof decisionCapabilityReasonWords)[number],
]
  ? true
  : never = true;

export const reviewVerdictWords = ["approved", "changes_requested", "dismissed"] as const;
export const reviewModeWords = ["full", "incremental_diff"] as const;

export const receiptOutcomeWords = [
  "applied",
  "queued",
  "pending",
  "no_changes",
  "indeterminate",
  "op_rejected",
] as const;

export const daemonRepoModeWords = Object.freeze([
  "local",
  "remote-proxy",
  "remote-center",
  "remote-edge",
] as const satisfies readonly DaemonRepoMode[]);

export const daemonRepoModeWordsAreExact: [DaemonRepoMode] extends [(typeof daemonRepoModeWords)[number]]
  ? true
  : never = true;

// The use-case projections of dec_5B135F46 CH4 that `repo.projection.read` serves by name. The
// kernel catalog (`use-case-projection-catalog.ts`) stays the authority for what a projection
// *means*; this is only the wire selector, and the checks below fail compilation the moment it
// names something the catalog does not, or the catalog gains a name with no delivery channel.
export const useCaseProjectionNameWords = Object.freeze([
  "schedule-plane",
  "schedule-run-history",
  "runtime-session-groups",
] as const satisfies readonly KernelUseCaseProjectionName[]);

/**
 * Catalog projections whose fields ride on an existing read's rows instead of `repo.projection.read`
 * — `task-board-rows` is carried by `repo.tasks.list`, which is why it has no selector above. Which
 * read carries a projection is transport truth, so it is declared here and not in the kernel catalog.
 */
export const rowDeliveredUseCaseProjections = Object.freeze({
  "task-board-rows": "repo.tasks.list",
  "decision-pool-rows": "repo.decisions.list:full",
  // The identity reads of task_dff257ae (judgment: register): their validity/layer/roster judgments
  // ride on the identity catalog rows; the detail halves (repo.agent.entity.read /
  // repo.squad.entity.read) belong to the same use-case views.
  "agent-identity-rows": "repo.agent.entities.list",
  "squad-identity-rows": "repo.squad.entities.list",
} as const satisfies Readonly<Record<string, string>>);

/**
 * Every catalog projection has exactly one delivery channel: a `repo.projection.read` selector above
 * or a row-delivering read. Adding a name to the kernel catalog without choosing one fails here.
 */
export const useCaseProjectionDeliveryIsTotal: [KernelUseCaseProjectionName] extends [
  (typeof useCaseProjectionNameWords)[number] | keyof typeof rowDeliveredUseCaseProjections,
]
  ? true
  : never = true;

export const useCaseProjectionNameWordsAreServed: [(typeof useCaseProjectionNameWords)[number]] extends [
  KernelUseCaseProjectionName,
]
  ? true
  : never = true;

export const useCaseProjectionFacetWords = Object.freeze(["plane", "runs", "groups", "members"] as const);

/**
 * A session lands outside every named group for one of three reasons, and they are not the same
 * question for the operator: no task binding, a dispatch row that names no squad, or no dispatch
 * row at all (a direct session, or one dispatched on another node — dispatch rows are node-local
 * while sessions replicate). One bucket labelled "Unattributed" said all three at once.
 */
export const agentRuntimeUnattributedGroupKeys = Object.freeze({
  noTask: "unattributed:no-task",
  noSquad: "unattributed:no-squad",
  noDispatch: "unattributed:no-dispatch",
} as const);
export type AgentRuntimeUnattributedGroupKey =
  (typeof agentRuntimeUnattributedGroupKeys)[keyof typeof agentRuntimeUnattributedGroupKeys];
export const agentRuntimeUnattributedGroupKeyWords = Object.freeze(
  Object.values(agentRuntimeUnattributedGroupKeys) as readonly AgentRuntimeUnattributedGroupKey[],
);

/**
 * Use-case projection transport contract (dec_5B135F46 CH4 layer two).
 *
 * The kernel catalog says which named projections exist and which views consume them; this is the
 * wire half, and — the part that matters — the *single* boundary where a selector is admitted. The
 * precedent (`task_e75157a2d1538a71726603aeef`) shipped facet selectors whose vocabulary ended up
 * restated in five files, so adding a facet to only some of them failed asymmetrically instead of
 * fail-closed. `admitUseCaseProjectionSelector` is called by the RPC request validator, the
 * repo-cell handler and the GUI preload, so all three reject identically.
 *
 * It lives beside the word mirrors it admits against, in the one protocol module all three callers
 * can legally reach: the thin CLI dist graph and the daemon transport allowlist both name this file,
 * so the block cannot sit in a module of its own. No runtime kernel import rides along — the mirrors
 * above are pinned to the kernel type at compile time.
 */
export const useCaseProjectionSchemaId = "daemon.use-case-projection/v1" as const;

export type UseCaseProjectionName = (typeof useCaseProjectionNameWords)[number];

export const useCaseProjectionFacets = Object.freeze({
  "schedule-plane": Object.freeze(["plane"] as const),
  "schedule-run-history": Object.freeze(["runs"] as const),
  "runtime-session-groups": Object.freeze(["groups", "members"] as const),
});

export type UseCaseProjectionFacet = (typeof useCaseProjectionFacetWords)[number];

/**
 * The closed field set a projection may carry, `name` and `facet` included. Anything else on the
 * payload is rejected at the boundary rather than silently ignored by one layer and honoured by
 * the next.
 */
function useCaseProjectionSelectorFields(
  name: UseCaseProjectionName,
  facet: UseCaseProjectionFacet,
): readonly string[] {
  const base = ["name", "facet"];
  if (name === "schedule-plane") return [...base, "scopePersonId", "filterPersonId", "filterNodeId"];
  if (name === "schedule-run-history") return [...base, "scheduleId", "limit"];
  if (facet === "members")
    return [
      ...base,
      "groupKey",
      "groupBy",
      "since",
      "query",
      "agentId",
      "squadId",
      "personId",
      "nodeId",
      "status",
      "limit",
    ];
  return [
    ...base,
    "groupBy",
    "since",
    "query",
    "agentId",
    "squadId",
    "personId",
    "nodeId",
    "status",
    "sessionIds",
    "unsettledOnly",
    "limit",
  ];
}

export function isUseCaseProjectionName(value: unknown): value is UseCaseProjectionName {
  return typeof value === "string" && (useCaseProjectionNameWords as readonly string[]).includes(value);
}

export function isUseCaseProjectionFacet(name: UseCaseProjectionName, facet: unknown): facet is UseCaseProjectionFacet {
  return typeof facet === "string" && (useCaseProjectionFacets[name] as readonly string[]).includes(facet);
}

/**
 * The one admission routine. Returns the resolved `{name, facet}` or the reason it is inadmissible,
 * so every layer that guards this read rejects for the same reason with the same words.
 */
export function admitUseCaseProjectionSelector(
  payload: Readonly<Record<string, unknown>>,
): { readonly name: UseCaseProjectionName; readonly facet: UseCaseProjectionFacet } | string {
  const { name } = payload;
  if (!isUseCaseProjectionName(name)) return `Use-case projection name is unknown: ${String(name)}.`;
  const facet = payload.facet === undefined ? useCaseProjectionFacets[name][0] : payload.facet;
  if (!isUseCaseProjectionFacet(name, facet))
    return (
      `Use-case projection ${name} has no facet ${String(facet)}; ` +
      `expected ${useCaseProjectionFacets[name].join(", ")}.`
    );
  const allowed = useCaseProjectionSelectorFields(name, facet);
  const unexpected = Object.keys(payload).filter((field) => !allowed.includes(field));
  if (unexpected.length > 0)
    return (
      `Use-case projection ${name}/${facet} does not accept ${unexpected.sort().join(", ")}; ` +
      `expected only ${allowed.join(", ")}.`
    );
  return { name, facet };
}

/** Schedule interval 时长词表(唯一实现)。毫秒 ↔ `90s`/`5m`/`2h`/`1d` 的解析与格式化在这里各只有
 * 一份:CLI 的 `--every`、daemon 读侧的 trigger summary、GUI 表单的时长控件都从这里取,三方不再
 * 各带一张单位表。词表决定 `nextRunAt`(kernel schedule.ts),所以口径分歧会直接变成不同节点算出
 * 的 due 时刻不同;要求因此不是"看起来一致"而是同一份实现 + format→parse 无损可逆。
 *
 * 住在协议词表文件里而不是自成一个模块,是三方可达性算出来的唯一交集:thin CLI 的 dist 静态图只
 * 认 `tools/check-cli-structure.mjs` 的 allowedStaticGraph(新模块进不去,kernel domain 与 kernel
 * barrel 还被它按名点名拒绝),而 GUI renderer 的 eslint `no-restricted-imports` 把任何含 kernel 段
 * 的路径整段禁掉——kernel 因此对 CLI 和 GUI 双向不可达,已在白名单里的协议词表是三方都能合法依赖的那一层。 */

/** interval 的下限。领域权威是 `packages/kernel/src/domain/schedule.ts` 的 `everyMs` schema
 * minimum 与 `validateScheduleV1` 谓词;此处只是给 protocol/CLI/GUI 一个不重复的引用点,不是
 * 第二个权威——要改下限得改 kernel,不是改这里。 */
export const SCHEDULE_MIN_EVERY_MS = daemonProtocolFleetPolicy.defaultValue.protocol.scheduleMinimumEveryMs;

const scheduleUnitMs = Object.freeze({ ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 });

export type ScheduleDurationUnit = keyof typeof scheduleUnitMs;

/** 词表的单位集合,由小到大。parse 认它、format 从中取能整除的最大单位、GUI 单位控件按它渲染
 * ——三方共用同一张表,是 `parseScheduleDuration(formatScheduleDuration(x)) === x` 成立的全部
 * 理由。`ms` 在表里不是装饰:领域只要求 `everyMs` 是 ≥ 60_000 的安全整数,并不要求它是整秒,
 * 所以词表必须在整个合法域上是全函数,否则 90_001 这类值格式化后就读不回来,而"读不回来"在
 * 表单里的表现就是静默改写用户的间隔。 */
export const scheduleDurationUnits: readonly ScheduleDurationUnit[] = Object.freeze([
  "ms",
  "s",
  "m",
  "h",
  "d",
] satisfies ScheduleDurationUnit[]);

export function scheduleDurationUnitMs(unit: ScheduleDurationUnit): number {
  return scheduleUnitMs[unit];
}

/** 毫秒 → {数值, 单位}:取能整除的最大单位。正数被大于它的单位取模必然不为 0,所以只需比余数。 */
export function splitScheduleDuration(everyMs: number): {
  readonly amount: number;
  readonly unit: ScheduleDurationUnit;
} {
  let chosen: ScheduleDurationUnit = "ms";
  for (const unit of scheduleDurationUnits) if (everyMs % scheduleUnitMs[unit] === 0) chosen = unit;
  return { amount: everyMs / scheduleUnitMs[chosen], unit: chosen };
}

export function formatScheduleDuration(everyMs: number): string {
  const { amount, unit } = splitScheduleDuration(everyMs);
  return `${amount}${unit}`;
}

export function parseScheduleDuration(value: string): number | null {
  const match = /^(\d+)(ms|[smhd])$/u.exec(value);
  if (match === null) return null;
  const milliseconds = Number(match[1]) * scheduleUnitMs[match[2] as ScheduleDurationUnit];
  return Number.isSafeInteger(milliseconds) && milliseconds >= SCHEDULE_MIN_EVERY_MS ? milliseconds : null;
}

export {
  runtimeMcpPolicies,
  isRuntimeMcpPolicy,
  type RuntimeMcpPolicy,
} from "../../runtime-engine/runtime-constants.ts";
