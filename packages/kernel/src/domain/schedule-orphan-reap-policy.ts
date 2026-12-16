import type { OntologyJudgmentDeclaration, OntologyPolicyDeclaration } from "./ontology-source.ts";
import type { ScheduleActiveRunV1 } from "./schedule.ts";

export const scheduleOrphanReapPolicy = {
  id: "schedule-orphan-reap",
  ownerRef: "schedule",
  unit: "milliseconds",
  bounds:
    "Center-only orphan reaping never settles an online node's active run. On an offline remote node, an already-settled runtime (runtime.settlement !== null) is reaped immediately as unknown; a linked active run without settlement is reaped as unknown after offlineNodeGraceMs (15m) of silence since runtime.session.activity.lastObservedAt ?? active.claimedAt; an unlinked claim (!active.runtimeSessionId) on an offline remote node or local center is reaped after unlinkedClaimGraceMs (5m) from active.claimedAt.",
  defaultValue: Object.freeze({
    offlineNodeGraceMs: 900_000,
    unlinkedClaimGraceMs: 300_000,
  }),
  version: 1,
  scope: "Center-side Schedule orphan-node and stale unlinked-claim recovery",
  reason:
    "Prevent permanent single_flight lockups when an owning edge node crashes or retires without settling its claimed occurrence while never interrupting live online work.",
  fixtures: ["packages/kernel/test/schedule.test.ts", "packages/daemon/test/schedule-scheduler.test.ts"],
  sources: [
    {
      candidateId:
        "policy:packages/kernel:packages/kernel/src/domain/schedule-orphan-reap-policy.ts#scheduleOrphanReapPolicy.defaultValue.offlineNodeGraceMs:f66c3d58bc505273778dac9c4a980ce7",
      route: "daemon:bin",
    },
    {
      candidateId:
        "policy:packages/kernel:packages/kernel/src/domain/schedule-orphan-reap-policy.ts#scheduleOrphanReapPolicy.defaultValue.unlinkedClaimGraceMs:71a553b2149ae34557478ff1a2c27597",
      route: "daemon:bin",
    },
  ],
} as const satisfies OntologyPolicyDeclaration;

export type ScheduleOrphanReapDecision =
  | { readonly decision: "keep" }
  | { readonly decision: "wait"; readonly wakeAtMs: number }
  | {
      readonly decision: "reap";
      readonly reason:
        | "settled_remote_runtime"
        | "offline_node"
        | "unlinked_claim_offline_node"
        | "unlinked_claim_local";
      readonly detail: string;
      readonly idempotencyKey: string;
    };

export function judgeScheduleOrphanReap(input: {
  readonly active: ScheduleActiveRunV1;
  readonly observedAt: string;
  readonly activeNodeOnline: boolean | undefined;
  readonly lastObservedAt?: string | null;
  readonly runtimeSettlement?: { readonly outcome: string; readonly reason?: string | null } | null;
  readonly policy?: typeof scheduleOrphanReapPolicy.defaultValue;
}): ScheduleOrphanReapDecision {
  const { active, activeNodeOnline, runtimeSettlement } = input,
    observedMs = Date.parse(input.observedAt),
    { offlineNodeGraceMs, unlinkedClaimGraceMs } = input.policy ?? scheduleOrphanReapPolicy.defaultValue;
  if (!Number.isFinite(observedMs)) return { decision: "keep" };

  if (active.nodeId !== "local") {
    // Never auto-reap an online node or a remote node whose liveness is unknown.
    if (activeNodeOnline !== false) return { decision: "keep" };
    if (runtimeSettlement) {
      const reasonText = typeof runtimeSettlement.reason === "string" ? runtimeSettlement.reason.trim() : "",
        reasonSuffix = reasonText ? ` (${reasonText})` : "";
      return {
        decision: "reap",
        reason: "settled_remote_runtime",
        detail: `Orphaned settled remote runtime reaped by center: node ${active.nodeId} offline after runtime ${active.runtimeSessionId ?? "unknown"} settled with outcome ${runtimeSettlement.outcome}${reasonSuffix}.`,
        idempotencyKey: `orphan-reap:${active.claimFence}`,
      };
    }
    if (!active.runtimeSessionId) {
      const claimedMs = Date.parse(active.claimedAt);
      if (!Number.isFinite(claimedMs)) return { decision: "keep" };
      const deadlineMs = claimedMs + unlinkedClaimGraceMs;
      if (observedMs < deadlineMs) return { decision: "wait", wakeAtMs: deadlineMs };
      return {
        decision: "reap",
        reason: "unlinked_claim_offline_node",
        detail: `Orphaned unlinked claim reaped by center: node ${active.nodeId} offline since claim at ${active.claimedAt}.`,
        idempotencyKey: `orphan-reap:${active.claimFence}`,
      };
    }
    const silenceAt = input.lastObservedAt ?? active.claimedAt,
      silenceMs = Date.parse(silenceAt);
    if (!Number.isFinite(silenceMs)) return { decision: "keep" };
    const deadlineMs = silenceMs + offlineNodeGraceMs;
    if (observedMs < deadlineMs) return { decision: "wait", wakeAtMs: deadlineMs };
    return {
      decision: "reap",
      reason: "offline_node",
      detail: `Orphaned occurrence reaped by center: node ${active.nodeId} offline and silent since ${silenceAt}.`,
      idempotencyKey: `orphan-reap:${active.claimFence}`,
    };
  }

  // Linked local runs are supervised by the local runtime host and adoption path.
  if (active.runtimeSessionId) return { decision: "keep" };
  const claimedMs = Date.parse(active.claimedAt);
  if (!Number.isFinite(claimedMs)) return { decision: "keep" };
  const deadlineMs = claimedMs + unlinkedClaimGraceMs;
  if (observedMs < deadlineMs) return { decision: "wait", wakeAtMs: deadlineMs };
  return {
    decision: "reap",
    reason: "unlinked_claim_local",
    detail: `Orphaned local unlinked claim reaped after grace window: claimed at ${active.claimedAt} without dispatch link.`,
    idempotencyKey: `orphan-reap:${active.claimFence}`,
  };
}

export const scheduleOrphanReapJudgments = [
  {
    id: "judgeScheduleOrphanReap",
    symbol: "packages/kernel/src/domain/schedule-orphan-reap-policy.ts#judgeScheduleOrphanReap",
    inputs: [
      "active run, observedAt UTC timestamp, activeNodeOnline boolean or undefined, optional lastObservedAt, optional runtimeSettlement",
    ],
    output: "ScheduleOrphanReapDecision (keep | wait | reap)",
    failureCodes: [],
    explain:
      "Decide whether a center scheduler pass keeps an active Schedule claim, schedules a wakeup at grace expiry, or reaps an orphaned claim.",
    consumers: ["packages/daemon/src/daemon-host/schedule-scheduler.ts"],
    sources: [],
  },
] as const satisfies readonly OntologyJudgmentDeclaration[];
