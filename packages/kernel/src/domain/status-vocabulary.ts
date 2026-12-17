import { consumerStatusVocabularies } from "./status-word-register-consumers.ts";
export type StatusEntity =
  | "Task"
  | "Decision"
  | "Execution"
  | "GateRun"
  | "Agent"
  | "Schedule"
  | "Policy"
  | "Lease"
  | "Relation"
  | "Package"
  | "FactRecord"
  | "Review"
  | "RuntimeSession"
  | "Dispatch"
  | "SquadRun"
  | "WriteReceipt"
  | "AuthorizationDecision"
  | "Artifact"
  | "PeerRequest"
  | "EntityActionCriterion"
  | "Recovery"
  | "Materialization"
  | "PresetRun"
  | "TaskCloseout"
  | "VerticalScript"
  | "LegacyFact"
  | "GuiAdapter"
  | "DaemonWire"
  | "CiTest"
  | "CiFile"
  | "CiMeasurement"
  | "AuthoredDocument"
  | "Host"
  | "Migration"
  | "Projection"
  | "Inbox"
  | "Channel";

export type StatusDivergence = "entity-scoped" | "divergent";

export interface StatusWordRegistration {
  /** The literal status word, e.g. "active". */
  readonly word: string;
  readonly entity: StatusEntity;
  /** The entity field the word is a value of, e.g. "status" / "state" / "phase". */
  readonly field: string;
  /** One sentence: what the word means on this entity. */
  readonly meaning: string;
  /**
   * "divergent": the same word on other entities means a materially different
   * concept (rename candidate). "entity-scoped": same word elsewhere is the same
   * concept, an operational cousin, or unrelated-but-registered.
   */
  readonly divergence: StatusDivergence;
  /** Required for divergent words: why the collision stands and where a rename would go. */
  readonly resolution?: string;
}

export interface StatusVocabulary {
  /** Vocabulary id, e.g. "task.status". */
  readonly id: string;
  readonly entity: StatusEntity;
  readonly field: string;
  /** Repo-relative module that declares the vocabulary. */
  readonly module: string;
  /**
   * Declaration anchor: an exported const/type name, or "#fieldName" for an inline
   * `readonly` field union. Anchors with a runtime export are bijection-checked by
   * the gate; text anchors are text-checked.
   */
  readonly anchor: string;
  readonly words: readonly string[];
  /** Declared words are a subset of this vocabulary (derived/coarse/validator sets). */
  readonly subsetOf?: string;
  /** GUI mirror: words must equal the mirrored vocabulary's words plus `plusWords`. */
  readonly mirrorOf?: string;
  readonly plusWords?: readonly string[];
  /**
   * The declared state store (`entityKindContracts[*].stateStores[*].id`) whose
   * vocabulary owns these words. The store must list this id in its `vocabulary`
   * facet; a word set without an owner uses the shrink-only baseline instead.
   */
  readonly ownerStore?: string;
  /**
   * A GUI-local view type: not persisted, not exported or imported, and never a
   * wire or domain vocabulary. Only `"view-local"` is accepted.
   */
  readonly scope?: "view-local";
  readonly note?: string;
}

import { decisionStates } from "./decision-event-types.ts";
import { relationStates } from "./relation-state.ts";
import { closeoutGateStatuses } from "./status-word-register-closeout.ts";
import { factLivenessStates } from "./fact-liveness.ts";
import { reviewDecisionCheckStatuses } from "./review.ts";
import { domainStatuses } from "./lifecycle-status.ts";
import { rbacBackupStatuses, statusWordRegister } from "./status-word-register.ts";
import { authoredDocumentStatusVocabularies } from "./status-word-register-authored-document.ts";
import { peerRequestStates } from "./peer-collaboration.ts";
import { kbDocumentStatuses } from "./kb-document-bundle.ts";
import { channelDeliveryStatuses } from "./channel-adapter.ts";
import {
  dispatchAttemptPhases,
  dispatchCapacityDispositions,
  dispatchGroupPhases,
  dispatchReservationStates,
  dispatchDeliveryStatuses,
  dispatchDisplayStatuses,
} from "./dispatch-lifecycle.ts";
import { inboxStatusVocabularies } from "./status-word-register-inbox.ts";
import { centerSwitchoverFenceStates, centerSwitchoverPhases } from "./center-switchover.ts";
import { taskThreadStatuses } from "./task-thread.ts";
import {
  residentCeoActionAuditOutcomes,
  residentCeoPeerReplyOutcomes,
  residentCeoDelegationStatuses,
  residentCeoProfileStatuses,
  residentCeoProposalStatuses,
  residentCeoWakeStatuses,
  residentCeoWatcherStates,
} from "./resident-ceo.ts";

export { statusWordRegister } from "./status-word-register.ts";
export { rbacBackupStatuses };

export type { RbacBackupStatus } from "./status-word-register.ts";

export const statusVocabularies: readonly StatusVocabulary[] = [
  ...consumerStatusVocabularies,
  {
    id: "kb-document.status",
    entity: "AuthoredDocument",
    field: "kb document status",
    module: "packages/kernel/src/domain/kb-document-bundle.ts",
    anchor: "kbDocumentStatuses",
    words: kbDocumentStatuses,
    ownerStore: "document.kb-events",
  },
  {
    id: "resident-ceo.delegation-status",
    entity: "RuntimeSession",
    field: "resident CEO delegation status",
    module: "packages/kernel/src/domain/resident-ceo-delegation-lifecycle.ts",
    anchor: "residentCeoDelegationStatuses",
    words: residentCeoDelegationStatuses,
  },
  {
    id: "resident-ceo.profile-status",
    entity: "RuntimeSession",
    field: "resident CEO status",
    module: "packages/kernel/src/domain/resident-ceo.ts",
    anchor: "residentCeoProfileStatuses",
    words: residentCeoProfileStatuses,
  },
  {
    id: "task-thread.status",
    entity: "RuntimeSession",
    field: "task thread status",
    module: "packages/kernel/src/domain/task-thread.ts",
    anchor: "taskThreadStatuses",
    words: taskThreadStatuses,
  },
  {
    id: "resident-ceo.wake-status",
    entity: "RuntimeSession",
    field: "resident CEO wake status",
    module: "packages/kernel/src/domain/resident-ceo-history.ts",
    anchor: "residentCeoWakeStatuses",
    words: residentCeoWakeStatuses,
  },
  {
    id: "resident-ceo.proposal-status",
    entity: "RuntimeSession",
    field: "resident CEO proposal status",
    module: "packages/kernel/src/domain/resident-ceo.ts",
    anchor: "residentCeoProposalStatuses",
    words: residentCeoProposalStatuses,
  },
  {
    id: "resident-ceo.action-audit-outcome",
    entity: "RuntimeSession",
    field: "resident CEO action audit outcome",
    module: "packages/kernel/src/domain/resident-ceo-actions.ts",
    anchor: "residentCeoActionAuditOutcomes",
    words: residentCeoActionAuditOutcomes,
  },
  {
    id: "resident-ceo.peer-reply-outcome",
    entity: "RuntimeSession",
    field: "resident CEO peer reply outcome",
    module: "packages/kernel/src/domain/resident-ceo-actions.ts",
    anchor: "residentCeoPeerReplyOutcomes",
    words: residentCeoPeerReplyOutcomes,
  },
  {
    id: "resident-ceo.promoted-task-terminal-state",
    entity: "RuntimeSession",
    field: "resident CEO promoted task outcome",
    module: "packages/kernel/src/domain/resident-ceo.ts",
    anchor: "ResidentCeoPromotedTaskTerminalState",
    words: ["done", "cancelled", "blocked", "stalled"],
    note: "Delegation outcomes include stalled while the promoted task remains active or in review.",
  },
  {
    id: "resident-ceo.watcher-state",
    entity: "RuntimeSession",
    field: "resident CEO watcher state",
    module: "packages/kernel/src/domain/resident-ceo.ts",
    anchor: "residentCeoWatcherStates",
    words: residentCeoWatcherStates,
    note: "Live in-memory inbox watcher health reported alongside persisted resident CEO status.",
  },
  {
    id: "daemon.resident-ceo.delegation-status",
    entity: "DaemonWire",
    field: "resident CEO delegation status",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "residentCeoDelegationStatusWords",
    words: residentCeoDelegationStatuses,
    mirrorOf: "resident-ceo.delegation-status",
  },
  {
    id: "daemon.resident-ceo.proposal-status",
    entity: "DaemonWire",
    field: "resident CEO proposal status",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "residentCeoProposalStatusWords",
    words: residentCeoProposalStatuses,
    mirrorOf: "resident-ceo.proposal-status",
  },
  {
    id: "gui.resident-ceo.profile-status",
    entity: "GuiAdapter",
    field: "resident CEO status",
    module: "packages/gui/src/renderer/api-client-resident-ceo.ts",
    anchor: "ResidentCeoProfileStatus",
    words: residentCeoProfileStatuses,
    mirrorOf: "resident-ceo.profile-status",
  },
  {
    id: "gui.resident-ceo.wake-status",
    entity: "GuiAdapter",
    field: "resident CEO wake status",
    module: "packages/gui/src/renderer/api-client-resident-ceo.ts",
    anchor: "ResidentCeoWakeStatus",
    words: residentCeoWakeStatuses,
    mirrorOf: "resident-ceo.wake-status",
  },
  {
    id: "gui.resident-ceo.proposal-status",
    entity: "GuiAdapter",
    field: "resident CEO proposal status",
    module: "packages/gui/src/renderer/api-client-resident-ceo.ts",
    anchor: "ResidentCeoProposalStatus",
    words: residentCeoProposalStatuses,
    mirrorOf: "resident-ceo.proposal-status",
  },
  {
    id: "gui.resident-ceo.promoted-task-terminal-state",
    entity: "GuiAdapter",
    field: "resident CEO promoted task terminal status",
    module: "packages/gui/src/renderer/api-client-resident-ceo.ts",
    anchor: "ResidentCeoPromotedTaskStatus",
    words: ["done", "cancelled", "blocked", "stalled"],
    mirrorOf: "resident-ceo.promoted-task-terminal-state",
  },
  ...inboxStatusVocabularies,
  {
    id: "migration.rbac-backup-status",
    entity: "Migration",
    field: "RBAC backup status",
    module: "packages/kernel/src/domain/status-word-register.ts",
    anchor: "rbacBackupStatuses",
    words: rbacBackupStatuses,
    note: "Operator evidence about whether the separate RBAC backup is available before emergency promotion.",
  },
  {
    id: "migration.center-switchover-phase",
    entity: "Migration",
    field: "center switchover phase",
    module: "packages/kernel/src/domain/center-switchover.ts",
    anchor: "centerSwitchoverPhases",
    words: centerSwitchoverPhases,
    note: "Two-phase reversible center switchover state machine phases (dec_AAEC26DBB6F23BDF80876ABB2C).",
  },
  {
    id: "migration.center-switchover-fence-state",
    entity: "Migration",
    field: "center switchover phase",
    module: "packages/kernel/src/domain/center-switchover.ts",
    anchor: "centerSwitchoverFenceStates",
    words: centerSwitchoverFenceStates,
    subsetOf: "migration.center-switchover-phase",
    note: "Persisted reversible switchover fence states on the old center.",
  },
  {
    id: "gate-run.state",
    entity: "GateRun",
    field: "state",
    module: "packages/kernel/src/domain/gate-run.ts",
    anchor: "gateRunStates",
    words: ["running", "completed", "cancelled"],
  },
  {
    id: "gate-run.result",
    entity: "GateRun",
    field: "result",
    module: "packages/kernel/src/domain/gate-run.ts",
    anchor: "gateRunVerdicts",
    words: ["pass", "fail"],
  },
  {
    id: "gate-run.availability",
    entity: "GateRun",
    field: "availability",
    module: "packages/kernel/src/domain/gate-run.ts",
    anchor: "gateRunAvailabilityStates",
    words: ["available", "unavailable"],
  },
  // dec_605F9FBF CH1: v4 observations distinguish test termination, file outcomes and measurement coverage.
  {
    id: "ci-test.v4.status",
    entity: "CiTest",
    field: "status",
    module: "packages/kernel/src/domain/ci-run-observation-v4.ts",
    anchor: "CiTestOutcome",
    words: ["passed", "failed", "skipped", "cancelled"],
  },
  {
    id: "ci-file.outcome",
    entity: "CiFile",
    field: "outcome",
    module: "packages/kernel/src/domain/ci-run-observation-v4.ts",
    anchor: "CiFileTerminationOutcome",
    words: ["timeout", "hung", "crashed", "cancelled"],
  },
  {
    id: "ci-measurement.status",
    entity: "CiMeasurement",
    field: "status",
    module: "packages/kernel/src/domain/ci-run-observation-v4.ts",
    anchor: "CiMeasurementStatus",
    words: ["complete", "partial", "unknown", "no-test-artifact"],
  },

  // dec_6B912A63D279A922FA1288536D CH1: content readiness of the kernel AuthoredDocument aggregate.
  {
    id: "authored-document.readiness",
    entity: "AuthoredDocument",
    field: "readiness",
    module: "packages/kernel/src/domain/transition-document-readiness.ts",
    anchor: "authoredDocumentReadinessStates",
    words: ["missing", "contract_unavailable", "not_ready", "ready"],
    note: "Content readiness only; candidate disposition and replica visibility are separate axes.",
  },
  {
    id: "dispatch.group-phase",
    entity: "Dispatch",
    field: "group phase",
    module: "packages/kernel/src/domain/dispatch-lifecycle.ts",
    anchor: "dispatchGroupPhases",
    words: dispatchGroupPhases,
  },
  {
    id: "dispatch.attempt-phase",
    entity: "Dispatch",
    field: "attempt phase",
    module: "packages/kernel/src/domain/dispatch-lifecycle.ts",
    anchor: "dispatchAttemptPhases",
    words: dispatchAttemptPhases,
  },
  {
    id: "dispatch.capacity-disposition",
    entity: "Dispatch",
    field: "capacity disposition",
    module: "packages/kernel/src/domain/dispatch-lifecycle.ts",
    anchor: "dispatchCapacityDispositions",
    words: dispatchCapacityDispositions,
  },
  {
    id: "dispatch.reservation-state",
    entity: "Dispatch",
    field: "capacity reservation",
    module: "packages/kernel/src/domain/dispatch-lifecycle.ts",
    anchor: "dispatchReservationStates",
    words: dispatchReservationStates,
  },
  {
    id: "dispatch.delivery-status",
    entity: "Dispatch",
    field: "delivery status",
    module: "packages/kernel/src/domain/dispatch-lifecycle.ts",
    anchor: "dispatchDeliveryStatuses",
    words: dispatchDeliveryStatuses,
  },
  {
    id: "runtime-session.fallbackState",
    entity: "RuntimeSession",
    field: "attempt.fallbackState",
    module: "packages/kernel/src/domain/agent-runtime.ts",
    anchor: "#fallbackState",
    words: ["scheduled", "exhausted"],
  },
  // Existing daemon phases moved to the canonical run contract (dec_FB7DE6338E7D3D94ED2A4C05A2).
  {
    id: "squadRun.phase",
    entity: "SquadRun",
    field: "phase",
    module: "packages/kernel/src/domain/squad-run.ts",
    anchor: "SquadRunPhase",
    words: ["planning", "leader_running", "workers_running", "cancelled", "converged", "failed"],
  },
  // dec_D8497012F42A999E054D7ADF6A CH1/CH2: accepted edge-read freshness states.
  {
    id: "receipt.edgeFreshness",
    entity: "WriteReceipt",
    field: "freshness.state",
    module: "packages/kernel/src/domain/receipt-domain-registry.ts",
    anchor: "#state",
    words: ["fresh", "stale"],
  },
  {
    id: "receipt.acceptance",
    entity: "WriteReceipt",
    field: "status",
    module: "packages/kernel/src/domain/receipt-acceptance.ts",
    anchor: "receiptAcceptanceStatuses",
    words: ["accepted_durable", "rejected", "settled_no_write", "unknown"],
  },
  {
    id: "receipt.facet",
    entity: "WriteReceipt",
    field: "facetState",
    module: "packages/kernel/src/domain/receipt-acceptance.ts",
    anchor: "receiptFacetStates",
    words: ["pending", "verified", "not_configured"],
  },
  {
    id: "receipt.wait",
    entity: "WriteReceipt",
    field: "waitState",
    module: "packages/kernel/src/domain/receipt-acceptance.ts",
    anchor: "receiptWaitStates",
    words: ["satisfied", "timed_out"],
  },
  {
    id: "artifact.contentState",
    entity: "Artifact",
    field: "contentState",
    module: "packages/kernel/src/domain/artifact-entity.ts",
    anchor: "#contentState",
    words: ["unobserved", "observed"],
  },
  {
    id: "entity-action-criterion.status",
    entity: "EntityActionCriterion",
    field: "status",
    module: "packages/kernel/src/domain/entity-action-explanation.ts",
    anchor: "entityActionCriterionStatuses",
    words: ["met", "unmet", "invocation-required", "not-evaluated"],
  },
  {
    id: "ci-test.status",
    entity: "CiTest",
    field: "status",
    module: "packages/kernel/src/domain/ci-run-observation-event.ts",
    anchor: "#status",
    words: ["passed", "failed", "skipped"],
  },
  {
    id: "task.status",
    entity: "Task",
    field: "status",
    module: "packages/kernel/src/domain/lifecycle-status.ts",
    anchor: "domainStatuses",
    words: domainStatuses,
  },
  {
    id: "task.status.open",
    entity: "Task",
    field: "status",
    module: "packages/kernel/src/domain/lifecycle-status.ts",
    anchor: "openDomainStatuses",
    words: ["planned", "active", "submitted", "blocked", "in_review"],
    subsetOf: "task.status",
    note: "Coarse open class of task statuses.",
  },
  {
    id: "task.status.terminal",
    entity: "Task",
    field: "status",
    module: "packages/kernel/src/domain/lifecycle-status.ts",
    anchor: "terminalDomainStatuses",
    words: ["done", "cancelled"],
    subsetOf: "task.status",
    note: "Coarse terminal class of task statuses.",
  },
  {
    id: "task.status.review-artifacts",
    entity: "Task",
    field: "status",
    module: "packages/kernel/src/domain/lifecycle-status.ts",
    anchor: "reviewArtifactStatuses",
    words: ["in_review", "done"],
    subsetOf: "task.status",
    note: "Statuses whose review artifacts are required.",
  },
  {
    id: "task.status.wip-occupying",
    entity: "Task",
    field: "status",
    module: "packages/kernel/src/domain/task-wip-policy.ts",
    anchor: "taskWipOccupyingStatuses",
    words: ["active", "submitted", "blocked", "in_review"],
    subsetOf: "task.status",
    note: "Statuses that occupy a WIP slot.",
  },
  {
    id: "task.status.replay",
    entity: "Task",
    field: "status",
    module: "packages/kernel/src/domain/task.ts",
    anchor: "replayTaskStatuses",
    words: ["planned", "active", "submitted", "blocked", "in_review", "done", "cancelled"],
    subsetOf: "task.status",
    note: "Task/v2 wire validator set; same words, same meanings.",
  },
  {
    id: "decision.state",
    entity: "Decision",
    field: "state",
    module: "packages/kernel/src/domain/decision-event-types.ts",
    anchor: "decisionStates",
    words: decisionStates,
    ownerStore: "decision.events",
  },
  {
    id: "decision.terminal-state-array",
    entity: "Decision",
    field: "state",
    module: "packages/kernel/src/domain/decision-board-projection.ts",
    anchor: "terminalDecisionStates",
    words: ["in_effect", "rejected", "deferred", "superseded", "outcome_retired"],
    subsetOf: "decision.state",
    note: "Terminal decision states used by the board projection's grouping.",
  },
  {
    id: "decision.judgment.target",
    entity: "Decision",
    field: "judgment targetState",
    module: "packages/kernel/src/domain/decision-event-types.ts",
    anchor: "#targetState",
    words: ["in_effect", "rejected", "deferred"],
    subsetOf: "decision.state",
    note: "Consent target states of the three judgment actions.",
  },
  {
    id: "execution.state",
    entity: "Execution",
    field: "state",
    module: "packages/kernel/src/domain/execution.ts",
    anchor: "executionStates",
    words: ["active", "submitted", "accepted", "changes_requested", "abandoned"],
  },
  {
    id: "agent.state",
    entity: "Agent",
    field: "state",
    module: "packages/kernel/src/domain/agent-squad-schema.ts",
    anchor: "agentStates",
    words: ["configured", "active", "retired"],
  },
  {
    id: "policy.state",
    entity: "Policy",
    field: "state",
    module: "packages/kernel/src/domain/decision-event-types.ts",
    anchor: "policyStates",
    words: ["draft", "active", "retired"],
  },
  {
    id: "schedule.state",
    entity: "Schedule",
    field: "state",
    module: "packages/kernel/src/domain/schedule.ts",
    anchor: "scheduleStates",
    words: ["armed", "paused"],
    ownerStore: "schedule.events",
  },
  {
    id: "schedule.run-outcome",
    entity: "Schedule",
    field: "status.lastRun.outcome",
    module: "packages/kernel/src/domain/schedule.ts",
    anchor: "scheduleRunOutcomes",
    words: ["succeeded", "failed", "unknown", "cancelled"],
    note: "Terminal result of a Schedule occurrence; it can fail before a RuntimeSession exists.",
  },
  {
    id: "execution.state.v1",
    entity: "Execution",
    field: "state",
    module: "packages/kernel/src/domain/execution.ts",
    anchor: "executionV1States",
    words: ["active", "submitted", "changes_requested", "accepted", "abandoned"],
    subsetOf: "execution.state",
    note: "Native execution/v1 includes explicit offline generation retirement (dec_5EC2631352B17EE2BF4979E37E).",
  },
  {
    id: "lease.phase",
    entity: "Lease",
    field: "phase",
    module: "packages/kernel/src/domain/execution.ts",
    anchor: "leasePhases",
    words: ["reserving", "held", "orphaned", "released"],
  },
  {
    id: "relation.state",
    entity: "Relation",
    field: "state",
    module: "packages/kernel/src/domain/relation-state.ts",
    anchor: "relationStates",
    words: relationStates,
    ownerStore: "relation.events",
  },
  {
    id: "peer-request.state",
    entity: "PeerRequest",
    field: "state",
    module: "packages/kernel/src/domain/peer-collaboration.ts",
    anchor: "peerRequestStates",
    words: peerRequestStates,
    ownerStore: "peer-request.events",
    note: "Canonical lifecycle of a cross-principal peer request.",
  },
  {
    id: "channel.delivery",
    entity: "Channel",
    field: "delivery status",
    module: "packages/kernel/src/domain/channel-adapter.ts",
    anchor: "channelDeliveryStatuses",
    words: channelDeliveryStatuses,
    note: "Idempotent delivery receipt status for channel adapter inbound/outbound routing.",
  },
  {
    id: "task-blocking.assessment",
    entity: "Task",
    field: "blocking state",
    module: "packages/kernel/src/domain/task-blocking.ts",
    anchor: "BlockingAssessmentState",
    words: ["blocked", "clear", "unknown"],
    note: "Verdict of blockingOf per task; distinct from task.status blocked (a lifecycle state), hence entity-scoped.",
  },
  {
    id: "decision-coverage.status",
    entity: "Decision",
    field: "claim coverage status",
    module: "packages/kernel/src/domain/decision-coverage.ts",
    anchor: "#status",
    words: ["covered", "uncovered"],
    note: "Verdict of coverageOf per claim; a read-model judgment, not a Decision lifecycle state.",
  },
  {
    id: "fact.liveness",
    entity: "FactRecord",
    field: "liveness",
    module: "packages/kernel/src/domain/fact-liveness.ts",
    anchor: "factLivenessStates",
    words: factLivenessStates,
    note: "Single domain derivation of both projected liveness and authored Fact record state.",
  },
  {
    id: "closeout.gate-status",
    entity: "TaskCloseout",
    field: "gate status",
    module: "packages/kernel/src/domain/status-word-register-closeout.ts",
    anchor: "closeoutGateStatuses",
    words: closeoutGateStatuses,
    note:
      "Per-gate verdict inside closeoutReadiness; the readiness label aggregates these. " +
      "not_applicable marks a frozen requirement whose declared scope this cut does not deliver — " +
      "it is not a pass and never counts as missing. waived satisfies the gate through a human override " +
      "of a recorded automated fail; signoff_missing is an automated pass still awaiting mandatory signoff.",
  },
  {
    id: "task-blocking.availability",
    entity: "Task",
    field: "blocking projection availability",
    module: "packages/kernel/src/domain/task-blocking.ts",
    anchor: "BlockingAvailabilityState",
    words: ["ready", "loading", "error"],
    note: "Relation-projection availability feeding blockingOf; degraded states make every task's blocking unknown.",
  },
  {
    id: "completion.projection-status",
    entity: "Task",
    field: "completion projection status",
    module: "packages/kernel/src/domain/completion-readiness.ts",
    anchor: "#projectionStatus",
    words: ["ready", "pending"],
    note:
      "Availability of the canonical projection cut the completion next step is judged at; " +
      "pending yields projection_unknown.",
  },
  {
    id: "task-read-set.projection-cut",
    entity: "Task",
    field: "read set projection cut",
    module: "packages/kernel/src/domain/task-read-set.ts",
    anchor: "#status",
    words: ["ready", "pending"],
    note: "Readiness of the single projection cut a task read set is derived at.",
  },
  {
    id: "package.disposition",
    entity: "Package",
    field: "disposition",
    module: "packages/kernel/src/domain/package-disposition.ts",
    anchor: "packageDispositions",
    words: ["active", "archived", "tombstoned"],
  },
  {
    id: "task-package.disposition",
    entity: "Package",
    field: "disposition",
    module: "packages/kernel/src/domain/task.ts",
    anchor: "TaskPackageDisposition",
    words: ["active", "archived", "tombstoned"],
    subsetOf: "package.disposition",
    note: "Inline alias of the package disposition vocabulary on Task documents.",
  },
  {
    id: "task-wip.package-disposition",
    entity: "Package",
    field: "disposition",
    module: "packages/kernel/src/domain/task-wip-policy.ts",
    anchor: "#packageDisposition",
    words: ["active", "archived", "tombstoned"],
    subsetOf: "package.disposition",
    note: "WIP snapshot entry mirror of the package disposition vocabulary.",
  },
  {
    id: "review.verdict",
    entity: "Review",
    field: "verdict",
    module: "packages/kernel/src/domain/review.ts",
    anchor: "reviewVerdicts",
    words: ["approved", "changes_requested", "dismissed"],
  },
  {
    id: "review.decision-check.status",
    entity: "Review",
    field: "Decision clause check status",
    module: "packages/kernel/src/domain/review.ts",
    anchor: "reviewDecisionCheckStatuses",
    words: reviewDecisionCheckStatuses,
    note: "A reviewer confirms a linked Decision clause applies, or records why it does not apply to this cut.",
  },
  {
    id: "review.response.disposition",
    entity: "Review",
    field: "response disposition",
    module: "packages/kernel/src/domain/review.ts",
    anchor: "ReviewResponseDisposition",
    words: ["adopt", "rebut"],
  },
  // Historical finding ruling vocabulary remains registered solely so admitted records and wire
  // mirrors stay readable after per-finding triage was removed from current writes.
  {
    id: "review.finding.disposition",
    entity: "Review",
    field: "historical finding disposition",
    module: "packages/kernel/src/domain/review.ts",
    anchor: "reviewFindingDispositions",
    words: ["blocker", "non_blocking", "nit", "pre_existing", "false_positive"],
  },
  {
    id: "decision.review.verdict",
    entity: "Review",
    field: "verdict",
    module: "packages/kernel/src/domain/decision-event-types.ts",
    anchor: "DecisionReviewVerdict",
    words: ["approved", "changes_requested"],
    subsetOf: "review.verdict",
    note: "A Decision review records the same verdicts as a Task review; dismissal stays Task-only.",
  },
  {
    id: "decision.review.response.disposition",
    entity: "Review",
    field: "response disposition",
    module: "packages/kernel/src/domain/decision-event-types.ts",
    anchor: "#disposition",
    words: ["adopt", "rebut"],
  },
  {
    id: "runtime.liveness",
    entity: "RuntimeSession",
    field: "liveness",
    module: "packages/kernel/src/domain/agent-runtime.ts",
    anchor: "runtimeLivenessStates",
    words: ["live", "stale", "unknown", "exited"],
  },
  {
    id: "runtime.outcome",
    entity: "RuntimeSession",
    field: "outcome",
    module: "packages/kernel/src/domain/agent-runtime.ts",
    anchor: "#outcome",
    words: ["succeeded", "failed", "unknown", "cancelled", "stopped"],
  },
  {
    id: "runtime.control-receipt-status",
    entity: "RuntimeSession",
    field: "controlReceipt.status",
    module: "packages/kernel/src/domain/agent-runtime.ts",
    anchor: "runtimeControlReceiptStatuses",
    words: ["applied", "rejected"],
  },
  {
    id: "runtime.installation-state",
    entity: "RuntimeSession",
    field: "installation state",
    module: "packages/kernel/src/domain/agent-runtime.ts",
    anchor: "RuntimeInstallationState",
    words: ["present", "missing"],
    note: "Read-time judgment of the session's referenced installation against the local witness set; not stored.",
  },
  {
    id: "runtime.semantic-state",
    entity: "RuntimeSession",
    field: "semantic state",
    module: "packages/kernel/src/domain/agent-runtime.ts",
    anchor: "RuntimeSessionSemanticState",
    words: ["running", "succeeded", "failed", "cancelled", "stopped", "ended-indeterminate", "unavailable"],
    note: "A judgment derived from the independent liveness and outcome facts; not a stored field.",
  },
  {
    id: "runtime.semantic-state-array",
    entity: "RuntimeSession",
    field: "semantic state",
    module: "packages/kernel/src/domain/agent-runtime.ts",
    anchor: "runtimeSessionSemanticStates",
    words: ["running", "succeeded", "failed", "cancelled", "stopped", "ended-indeterminate", "unavailable"],
    subsetOf: "runtime.semantic-state",
    note: "The pre-validation const array behind the exported semantic-state judgment.",
  },
  ...(
    [
      ["dispatch.attempt-phase", "dispatchAttemptPhaseWords", dispatchAttemptPhases],
      ["dispatch.group-phase", "dispatchGroupPhaseWords", dispatchGroupPhases],
      ["dispatch.reservation-state", "dispatchReservationStateWords", dispatchReservationStates],
      ["dispatch.capacity-disposition", "dispatchCapacityDispositionWords", dispatchCapacityDispositions],
      ["wire.dispatch-status", "dispatchDisplayStatusWords", dispatchDisplayStatuses],
    ] as const
  ).map(([mirrorOf, anchor, words]) => ({
    id: `wire.${anchor}`,
    entity: "DaemonWire" as const,
    field: "lifecycle",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor,
    words,
    mirrorOf,
    note: "Generated wire words; runtime and browser decoders do not import the kernel runtime graph.",
  })),
  {
    id: "wire.dispatch-status",
    entity: "DaemonWire",
    field: "status",
    module: "packages/kernel/src/domain/dispatch-lifecycle.ts",
    anchor: "dispatchDisplayStatuses",
    words: dispatchDisplayStatuses,
    mirrorOf: "runtime.outcome",
    plusWords: ["running", "blocked", "lost"],
    note: "TaskDispatchRow and session lifecycle receipts serialize the kernel lifecycle display status.",
  },
  {
    id: "runtime.transcript-reachability",
    entity: "RuntimeSession",
    field: "transcript reachability",
    module: "packages/kernel/src/domain/agent-runtime.ts",
    anchor: "transcriptReachabilityStates",
    words: ["by_session_id", "dispatch_stream_only", "unavailable"],
  },
  {
    id: "receipt.outcome",
    entity: "WriteReceipt",
    field: "outcome",
    module: "packages/kernel/src/domain/write-receipt-status.ts",
    anchor: "writeReceiptOutcomes",
    words: ["applied", "queued", "pending", "no_changes", "indeterminate", "op_rejected"],
  },
  {
    id: "receipt.detail.outcome",
    entity: "WriteReceipt",
    field: "outcome",
    module: "packages/kernel/src/domain/receipt-domain-registry.ts",
    anchor: "#outcome",
    words: ["applied", "queued", "pending", "no_changes", "indeterminate", "op_rejected"],
    subsetOf: "receipt.outcome",
    note: "The WriteReceipt interface repeats the outcome vocabulary; must stay equal to writeReceiptOutcomes.",
  },
  {
    id: "authorization-decision.outcome",
    entity: "AuthorizationDecision",
    field: "outcome",
    module: "packages/kernel/src/domain/receipt-frame.ts",
    anchor: "#outcome",
    words: ["allowed", "denied"],
    note: "Append-only policy evaluation result carried by a write receipt.",
  },
  {
    id: "materialization.state",
    entity: "Materialization",
    field: "state",
    module: "packages/kernel/src/domain/operational-status.ts",
    anchor: "materializationStates",
    words: ["ok", "retrying", "failed"],
    note: "Health of the WAL-to-Git checkpoint path; failed is a write-admission latch until explicit recovery.",
  },
  {
    id: "canonical-materialization.state",
    entity: "AuthoredDocument",
    field: "materialization state",
    module: "packages/kernel/src/domain/entity-relation.ts",
    anchor: "canonicalMaterializationStates",
    words: ["materialized", "dematerialized_terminal", "skipped_by_node_policy"],
    note: "Canonical document presence in the node working tree; object storage remains authoritative.",
  },
  {
    id: "terminal-fact.materialization-state",
    entity: "FactRecord",
    field: "terminal materialization state",
    module: "packages/kernel/src/domain/entity-relation.ts",
    anchor: "terminalFactMaterializationStates",
    words: ["archived", "superseded_fact"],
    note: "Fact terminal states eligible for de-materialization once canonical holds clear.",
  },
  {
    id: "terminal-decision.materialization-state",
    entity: "Decision",
    field: "terminal materialization state",
    module: "packages/kernel/src/domain/entity-relation.ts",
    anchor: "terminalDecisionMaterializationStates",
    words: ["outcome_retired", "superseded", "rejected"],
    note: "Decision terminal states eligible for de-materialization once canonical holds clear.",
  },
  {
    id: "closeout.readiness",
    entity: "TaskCloseout",
    field: "readiness",
    module: "packages/kernel/src/domain/closeout-readiness.ts",
    anchor: "closeoutReadinesses",
    words: ["not_required", "missing", "incomplete", "ready", "passed", "failed"],
  },
  {
    id: "task.session-disposition",
    entity: "Task",
    field: "sessionBinding disposition",
    module: "packages/kernel/src/domain/task-lifecycle-contract-internal-types.ts",
    anchor: "#sessionDisposition",
    words: ["complete", "partial", "unavailable"],
    note: "Witness availability, not entity standing.",
  },
  {
    id: "vertical-script.disposition",
    entity: "VerticalScript",
    field: "disposition",
    module: "packages/kernel/src/domain/vertical-script-action.ts",
    anchor: "#disposition",
    words: ["create", "replace"],
  },

  // GUI model mirrors (renderer may not import kernel runtime values; the gate locks text equality).
  {
    id: "gui.task.status",
    entity: "GuiAdapter",
    field: "status",
    module: "packages/gui/src/renderer/model/types.ts",
    anchor: "CanonicalStatus",
    words: domainStatuses,
    mirrorOf: "task.status",
  },
  {
    id: "gui.task.snapshot-status",
    entity: "GuiAdapter",
    field: "status",
    module: "packages/gui/src/renderer/model/types.ts",
    anchor: "SnapshotStatus",
    words: ["planned", "active", "submitted", "blocked", "in_review", "done", "cancelled", "unknown", "archived"],
    mirrorOf: "task.status",
    // "archived" is the board's presentation bucket for packageDisposition !== active
    // (task_8928cf1e), not a lifecycle state: domainStatuses stays untouched.
    plusWords: ["unknown", "archived"],
  },
  {
    id: "gui.decision.state",
    entity: "GuiAdapter",
    field: "state",
    module: "packages/gui/src/renderer/model/types.ts",
    anchor: "DecisionState",
    words: ["proposed", "in_effect", "rejected", "deferred", "superseded", "outcome_retired", "unknown"],
    mirrorOf: "decision.state",
    plusWords: ["unknown"],
  },
  {
    id: "gui.package.disposition",
    entity: "GuiAdapter",
    field: "disposition",
    module: "packages/gui/src/renderer/model/types.ts",
    anchor: "PackageDisposition",
    words: ["active", "archived", "tombstoned"],
    mirrorOf: "package.disposition",
  },
  {
    id: "gui.closeout.readiness",
    entity: "GuiAdapter",
    field: "readiness",
    module: "packages/gui/src/renderer/model/types.ts",
    anchor: "CloseoutReadiness",
    words: ["not_required", "missing", "incomplete", "ready", "passed", "failed"],
    mirrorOf: "closeout.readiness",
  },
  {
    id: "gui.blocking.state",
    entity: "GuiAdapter",
    field: "blocking state",
    module: "packages/gui/src/renderer/model/types.ts",
    anchor: "BlockingState",
    words: ["blocked", "clear", "unknown"],
    mirrorOf: "task-blocking.assessment",
  },
  {
    id: "gui.cadence.review-verdict",
    entity: "GuiAdapter",
    field: "verdict",
    module: "packages/gui/src/renderer/model/cadence.ts",
    anchor: "CadenceReviewVerdict",
    words: ["approved", "changes_requested", "dismissed"],
    mirrorOf: "review.verdict",
  },

  // GUI view-local unions: presentation state that is not persisted, exported, or imported.
  {
    id: "gui.view-local.edge-join-phase",
    entity: "GuiAdapter",
    field: "phase",
    module: "packages/gui/src/renderer/components/EdgeJoinWizard.tsx",
    anchor: "Phase",
    words: ["paste", "device", "joining", "done", "failed"],
    scope: "view-local",
  },
  {
    id: "gui.view-local.decision-response",
    entity: "GuiAdapter",
    field: "disposition",
    module: "packages/gui/src/renderer/components/decisionReview/DecisionRespondTab.tsx",
    anchor: "Disposition",
    words: ["adopt", "rebut"],
    scope: "view-local",
  },
  {
    id: "gui.view-local.graph-state",
    entity: "GuiAdapter",
    field: "state",
    module: "packages/gui/src/renderer/model/readiness-signals.ts",
    anchor: "GraphState",
    words: ["ready", "loading", "error"],
    scope: "view-local",
  },
  {
    id: "gui.view-local.attestation-relation-state",
    entity: "GuiAdapter",
    field: "state",
    module: "packages/gui/src/renderer/views/AttestationPoolView.tsx",
    anchor: "RelationState",
    words: ["ready", "loading", "error"],
    scope: "view-local",
  },
  {
    id: "gui.view-local.decision-pool-relation-state",
    entity: "GuiAdapter",
    field: "state",
    module: "packages/gui/src/renderer/views/decision-pool-section.tsx",
    anchor: "RelationState",
    words: ["ready", "loading", "error"],
    scope: "view-local",
  },
  {
    id: "gui.view-local.fleet-link",
    entity: "GuiAdapter",
    field: "link state",
    module: "packages/gui/src/renderer/views/collaboration/FleetTopology.tsx",
    anchor: "LinkVisualState",
    words: ["fresh", "lag", "unsynced", "disconnected", "absent"],
    scope: "view-local",
  },
  {
    id: "gui.view-local.work-explainer",
    entity: "GuiAdapter",
    field: "state",
    module: "packages/gui/src/renderer/views/workspace/WorkExplainer.tsx",
    anchor: "WorkExplainerState",
    words: [
      "repo-missing",
      "list-pending",
      "list-not-ready",
      "list-error",
      "missing",
      "body-pending",
      "body-error",
      "not-ready",
      "not-materialized",
      "binary",
    ],
    scope: "view-local",
  },

  // dec_6B912A63D279A922FA1288536D CH2: authored-document vocabularies outside the kernel domain.
  ...authoredDocumentStatusVocabularies,

  // Daemon wire-protocol vocabularies are build-time projections because their eager
  // CLI path cannot load the kernel barrel. The ratchet rejects a stale generated region.
  {
    id: "daemon.task.status",
    entity: "DaemonWire",
    field: "status",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "taskStatusWords",
    words: domainStatuses,
    mirrorOf: "task.status",
  },
  {
    id: "daemon.execution.state",
    entity: "DaemonWire",
    field: "state",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "executionStateWords",
    words: ["active", "submitted", "accepted", "changes_requested", "abandoned"],
    mirrorOf: "execution.state",
  },
  {
    id: "daemon.execution.state-v1",
    entity: "DaemonWire",
    field: "state",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "executionV1StateWords",
    words: ["active", "submitted", "changes_requested", "accepted", "abandoned"],
    mirrorOf: "execution.state.v1",
  },
  {
    id: "daemon.lease.phase",
    entity: "DaemonWire",
    field: "phase",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "leasePhaseWords",
    words: ["reserving", "held", "orphaned", "released"],
    mirrorOf: "lease.phase",
  },
  {
    id: "daemon.relation.state",
    entity: "DaemonWire",
    field: "state",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "relationStateWords",
    words: relationStates,
    mirrorOf: "relation.state",
  },
  {
    id: "daemon.package.disposition",
    entity: "DaemonWire",
    field: "disposition",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "packageDispositionWords",
    words: ["active", "archived", "tombstoned"],
    mirrorOf: "package.disposition",
  },
  {
    id: "daemon.review.verdict",
    entity: "DaemonWire",
    field: "verdict",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "reviewVerdictWords",
    words: ["approved", "changes_requested", "dismissed"],
    mirrorOf: "review.verdict",
  },
  {
    id: "daemon.review.decision-check.status",
    entity: "DaemonWire",
    field: "Decision clause check status",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "reviewDecisionCheckStatusWords",
    words: ["satisfied", "not_applicable"],
    mirrorOf: "review.decision-check.status",
  },
  {
    id: "daemon.review.finding.disposition",
    entity: "DaemonWire",
    field: "finding.disposition",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "reviewFindingDispositionWords",
    words: ["blocker", "non_blocking", "nit", "pre_existing", "false_positive"],
    mirrorOf: "review.finding.disposition",
  },
  {
    id: "daemon.decision.state",
    entity: "DaemonWire",
    field: "state",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "decisionStateWords",
    words: decisionStates,
    mirrorOf: "decision.state",
  },
  {
    id: "daemon.fact.liveness",
    entity: "DaemonWire",
    field: "liveness",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "factLivenessWords",
    words: factLivenessStates,
    mirrorOf: "fact.liveness",
  },
  {
    id: "daemon.receipt.outcome",
    entity: "DaemonWire",
    field: "outcome",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "receiptOutcomeWords",
    words: ["applied", "queued", "pending", "no_changes", "indeterminate", "op_rejected"],
    mirrorOf: "receipt.outcome",
  },
  {
    id: "daemon.materialization.state",
    entity: "DaemonWire",
    field: "materialization.state",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "materializationStateWords",
    words: ["ok", "retrying", "failed"],
    mirrorOf: "materialization.state",
  },
  {
    id: "daemon.canonical-materialization.state",
    entity: "DaemonWire",
    field: "canonical materialization state",
    module: "packages/daemon/src/daemon-host/protocol/daemon-protocol-vocabulary.ts",
    anchor: "canonicalMaterializationStateWords",
    words: ["materialized", "dematerialized_terminal", "skipped_by_node_policy"],
    mirrorOf: "canonical-materialization.state",
  },
  {
    id: "task.replica-staging-phase",
    entity: "Task",
    field: "staging phase",
    module: "packages/daemon/src/fleet-sync/fleet/replica-generation.ts",
    anchor: "ReplicaStagingPhase",
    words: ["unpacking", "hydrating", "flushing", "ready"],
    ownerStore: "task.replica-generation",
  },
];

export function statusWords(entity: StatusEntity, field?: string): readonly string[] {
  return statusWordRegister
    .filter((row) => row.entity === entity && (field === undefined || row.field === field))
    .map((row) => row.word);
}
