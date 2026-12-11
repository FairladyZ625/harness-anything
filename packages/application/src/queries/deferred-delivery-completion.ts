import {
  closeoutReadiness,
  taskBoardPlacement,
  taskCapabilities,
  taskCompletionAction,
  taskCompletionNext,
  taskPhase,
  taskRisk,
  taskVisibility,
  validateEntityActionExplanationSet,
  type ActorIdentity,
  type AuthorizationDecision,
  type BaseEntity,
  type CloseoutGate,
  type CompletionDeliveryStatus,
  type CompletionReadinessContext,
  type EntityActionContract,
  type EntityActionExplanationSetV1,
  type EntityRef,
  type TaskLifecycleSnapshot,
  type WriteReceiptDraft,
  type WriteSource,
} from "@harness-anything/kernel";
import { makeTaskActionExplanationService } from "../task-action-explanation-service.ts";
import { renderAgendaSummary } from "./agenda-summary.ts";
import {
  describeSubmittedCloseoutAttention,
  projectTaskCloseoutActions,
  readAttestationPool,
} from "./collaborator-reads.ts";
import { renderEvidencePayload } from "./repo-cell-evidence.ts";
import { missingExplanationDecision } from "./task-action-explanation-read.ts";
import { taskDeliveryStage } from "./task-delivery-stage.ts";
import type { DaemonTaskCompletionResult } from "./task-completion-types.ts";
import type { DaemonAgendaResult, DaemonTaskSnapshotListResult } from "./task-query-types.ts";

/**
 * Serializable projection-side basis for Git delivery-containment verification
 * (dec_25C40712521008951E7EBDF56B/CH2). Extracted once during the SQLite read so the host
 * resolves Git containment asynchronously without aborting or re-running the DB read worker.
 */
export interface CompletionDeliveryBasis {
  readonly required: boolean;
  readonly targetBranch: string;
  readonly targetRef?: string;
  readonly resolvedTargetRef: string;
  readonly mergeSha?: string;
  readonly submissionCommitSha?: string;
  readonly baselineRef: string | null;
  readonly frozenComparisonBase?: string;
  readonly rebaseProof?: { readonly head: string; readonly base: string };
}

export interface DeferredDeliveryEntry {
  readonly rootDir: string;
  readonly basis: CompletionDeliveryBasis;
}

export interface DeferredTaskListSpec {
  readonly kind: "task-list";
  readonly attestationOnly: boolean;
  readonly pending: readonly {
    readonly taskId: string;
    readonly rootDir: string;
    readonly closeoutGates: Readonly<Record<CloseoutGate, boolean>>;
    readonly basis: CompletionDeliveryBasis;
  }[];
}

export interface DeferredTaskCompletionSpec {
  readonly kind: "task-completion";
  readonly taskId: string;
  readonly snapshot: TaskLifecycleSnapshot;
  readonly context: CompletionReadinessContext;
  readonly factRetirement: DaemonTaskCompletionResult["factRetirement"];
  readonly reviewReverify: DaemonTaskCompletionResult["reviewReverify"];
  readonly rootDir: string;
  readonly basis: CompletionDeliveryBasis;
}

export interface DeferredTaskShowSpec {
  readonly kind: "task-show";
  readonly payload: Readonly<Record<string, unknown>>;
  readonly taskId: string;
  readonly snapshot: TaskLifecycleSnapshot;
  readonly context: CompletionReadinessContext;
  readonly rootDir: string;
  readonly basis: CompletionDeliveryBasis;
}

export interface DeferredAgendaSpec {
  readonly kind: "agenda";
  readonly summaryExtras: {
    readonly unanchoredWorks?: readonly { readonly taskId: string; readonly title: string }[];
    readonly undispatchedReviews?: readonly {
      readonly taskId: string;
      readonly title: string;
      readonly since: string;
    }[];
    readonly shapeSignals?: readonly {
      readonly taskId: string;
      readonly title: string;
      readonly since: string;
      readonly next: string;
    }[];
    readonly surfaceOverlaps?: DaemonAgendaResult["surfaceOverlaps"];
    readonly surfaceOverlapsTruncated?: boolean;
    readonly existingSummaryCloseouts: readonly (readonly [string, string])[];
  };
  readonly pendingSubmitted: readonly {
    readonly executionId: string;
    readonly taskId: string;
    readonly title: string;
    readonly snapshot: TaskLifecycleSnapshot;
    readonly context: CompletionReadinessContext;
    readonly undischargedFactRefs: readonly string[];
    readonly rootDir: string;
    readonly basis: CompletionDeliveryBasis;
  }[];
  readonly pendingRestarts: readonly {
    readonly taskId: string;
    readonly snapshot: TaskLifecycleSnapshot;
    readonly context: CompletionReadinessContext;
    readonly rootDir: string;
    readonly basis: CompletionDeliveryBasis;
  }[];
}

export interface DeferredActionExplanationSpec {
  readonly kind: "action-explanation";
  readonly actor: ActorIdentity;
  readonly source: WriteSource;
  readonly explanationDecisions: readonly (readonly [string, AuthorizationDecision])[];
  readonly pendingSubjects: readonly {
    readonly ref: string;
    readonly entityWitness: BaseEntity<"task">;
    readonly snapshot: TaskLifecycleSnapshot;
    readonly evaluatedAtCut: string;
    readonly closeoutGates: Readonly<Record<CloseoutGate, boolean>>;
    readonly completionContext: CompletionReadinessContext;
    readonly rootDir: string;
    readonly basis: CompletionDeliveryBasis;
  }[];
}

export type DeferredDeliverySpec =
  | DeferredTaskListSpec
  | DeferredTaskCompletionSpec
  | DeferredTaskShowSpec
  | DeferredAgendaSpec
  | DeferredActionExplanationSpec;

export interface DeferredDeliveryEnvelope {
  readonly schema: "harness-deferred-delivery/v1";
  readonly result: unknown;
  readonly spec: DeferredDeliverySpec;
}

export function isDeferredDeliveryEnvelope(value: unknown): value is DeferredDeliveryEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    "schema" in value &&
    (value as { schema?: unknown }).schema === "harness-deferred-delivery/v1"
  );
}

/** Pure host-side completion for `repo.tasks.list` after async Git delivery resolution. */
export function completeDeferredTaskListRead(
  result: DaemonTaskSnapshotListResult,
  spec: DeferredTaskListSpec,
  resolvedByTaskId: ReadonlyMap<string, CompletionDeliveryStatus>,
  isolateRows?: <T>(rows: readonly T[]) => {
    readonly rows: readonly T[];
    readonly invalidRows: readonly {
      readonly rowIndex: number;
      readonly taskId: string;
      readonly field: string;
      readonly message: string;
    }[];
  },
): DaemonTaskSnapshotListResult {
  const pendingByTaskId = new Map(spec.pending.map((entry) => [entry.taskId, entry] as const));
  const updatedRows = result.rows.map((row) => {
    const entry = pendingByTaskId.get(row.taskId);
    const delivery = entry ? resolvedByTaskId.get(row.taskId) : undefined;
    if (!entry || !delivery) return row;
    const closeoutAssessment = projectTaskCloseoutActions(
        row.snapshot,
        row.snapshotAvailability,
        closeoutReadiness(row.snapshot, row.snapshotAvailability, entry.closeoutGates, delivery),
      ),
      deliveryStage = taskDeliveryStage({
        status: row.coordinationStatus,
        snapshot: row.snapshot,
        closeout: closeoutAssessment,
        blocking: row.blockingAssessment,
        updatedAt: row.updatedAt,
      }),
      boardRow = {
        snapshot: row.snapshot,
        blockingState: row.blockingAssessment.state,
        packageDisposition: row.placement.packageDisposition,
        origin: row.placement.origin,
        closeoutReadiness: closeoutAssessment.readiness,
      };
    return {
      ...row,
      closeoutAssessment,
      deliveryStage,
      board: taskBoardPlacement(boardRow),
      visibility: taskVisibility(boardRow),
      capabilities: taskCapabilities(boardRow),
      phase: taskPhase(boardRow),
      risk: taskRisk(boardRow),
    };
  });
  const withUpdated = { ...result, rows: updatedRows };
  const selected = spec.attestationOnly ? readAttestationPool(withUpdated) : withUpdated;
  return isolateRows ? { ...selected, ...isolateRows(selected.rows) } : selected;
}

/** Pure host-side completion for `repo.tasks.completion.read` after async Git delivery resolution. */
export function completeDeferredTaskCompletionRead(
  result: DaemonTaskCompletionResult,
  spec: DeferredTaskCompletionSpec,
  delivery: CompletionDeliveryStatus,
): DaemonTaskCompletionResult {
  const context: CompletionReadinessContext = { ...spec.context, delivery },
    { blocker } = taskCompletionNext(spec.snapshot, context),
    next = taskCompletionAction(spec.snapshot, context);
  return {
    ...result,
    completionNext: next,
    completionBlocker: blocker === null ? null : { code: blocker.code, gate: blocker.gate },
    factRetirement: spec.factRetirement,
    reviewReverify: spec.reviewReverify,
  };
}

/** Pure host-side completion for `task-show` after async Git delivery resolution. */
export function completeDeferredTaskShowRead(
  receipt: WriteReceiptDraft,
  spec: DeferredTaskShowSpec,
  delivery: CompletionDeliveryStatus,
): WriteReceiptDraft {
  const context: CompletionReadinessContext = { ...spec.context, delivery },
    { blocker } = taskCompletionNext(spec.snapshot, context),
    next = taskCompletionAction(spec.snapshot, context),
    payload = {
      ...spec.payload,
      completionNext: next,
      completionBlocker: blocker === null ? null : { code: blocker.code, gate: blocker.gate },
    },
    baseSummary = renderEvidencePayload(payload),
    summaryLines = [
      baseSummary,
      ...(receipt.freshness
        ? [
            `freshness=${receipt.freshness.state}  confirmedAt=${receipt.freshness.confirmedAt ?? "never"}`,
            ...(receipt.warnings ?? []),
          ]
        : []),
    ];
  return {
    ...receipt,
    evidence: JSON.stringify(payload),
    summary: summaryLines.join("\n"),
  } as WriteReceiptDraft;
}

/** Pure host-side completion for `repo.agenda.read` after async Git delivery resolution. */
export function completeDeferredAgendaRead(
  result: DaemonAgendaResult,
  spec: DeferredAgendaSpec,
  resolvedSubmitted: ReadonlyMap<string, CompletionDeliveryStatus>,
  resolvedRestarts: ReadonlyMap<string, CompletionDeliveryStatus>,
): DaemonAgendaResult {
  const updatedTitles = new Map<string, string>(),
    summaryCloseouts = new Map<string, string>(spec.summaryExtras.existingSummaryCloseouts);
  for (const entry of spec.pendingSubmitted) {
    const delivery = resolvedSubmitted.get(entry.executionId);
    if (!delivery) continue;
    const context: CompletionReadinessContext = { ...entry.context, delivery },
      { blocker } = taskCompletionNext(entry.snapshot, context, entry.executionId),
      next = taskCompletionAction(entry.snapshot, context),
      detail = describeSubmittedCloseoutAttention({
        taskId: entry.taskId,
        title: entry.title,
        completionBlockerCode: blocker?.code ?? null,
        completionNextAction: blocker?.next.action ?? next?.action ?? null,
        undischargedFactRefs: blocker === null ? entry.undischargedFactRefs : [],
      });
    updatedTitles.set(`execution/${entry.executionId}`, detail.attentionTitle);
    summaryCloseouts.set(entry.executionId, detail.summaryHint);
  }
  const attentionItems =
    updatedTitles.size === 0
      ? result.attentionItems
      : result.attentionItems.map((item) => {
          const title = updatedTitles.get(item.ref);
          return title === undefined ? item : { ...item, title };
        });
  const pendingRestartByTaskId = new Map(spec.pendingRestarts.map((entry) => [entry.taskId, entry] as const));
  const awaitingRestart =
    pendingRestartByTaskId.size === 0
      ? result.awaitingRestart
      : result.awaitingRestart.flatMap((row) => {
          const entry = pendingRestartByTaskId.get(row.taskId);
          const delivery = entry ? resolvedRestarts.get(row.taskId) : undefined;
          if (!entry || !delivery) return [row];
          const next = taskCompletionAction(entry.snapshot, { ...entry.context, delivery });
          return next === null ? [] : [{ ...row, next: next.action }];
        });
  const summary = renderAgendaSummary({
    pinnedEntities: result.pinnedEntities,
    pinnedEntityOverflow: result.pinnedEntityOverflow,
    todos: result.todos,
    awaitingYou: result.awaitingYou,
    answeredForYou: result.answeredForYou,
    attentionItems,
    inFlight: result.inFlight,
    ...(spec.summaryExtras.surfaceOverlaps && spec.summaryExtras.surfaceOverlaps.length > 0
      ? { surfaceOverlaps: spec.summaryExtras.surfaceOverlaps }
      : {}),
    ...(spec.summaryExtras.surfaceOverlapsTruncated ? { surfaceOverlapsTruncated: true } : {}),
    awaitingRestart,
    awaitingRework: result.awaitingRework,
    awaitingAdjudication: result.awaitingAdjudication,
    underReview: result.underReview,
    decisionReviewInProgress: result.decisionReviewInProgress,
    awaitingDecisionReview: result.awaitingDecisionReview,
    awaitingDecision: result.awaitingDecision,
    awaitingRuling: result.awaitingRuling,
    ...(spec.summaryExtras.unanchoredWorks ? { unanchoredWorks: spec.summaryExtras.unanchoredWorks } : {}),
    ...(spec.summaryExtras.undispatchedReviews ? { undispatchedReviews: spec.summaryExtras.undispatchedReviews } : {}),
    ...(spec.summaryExtras.shapeSignals ? { shapeSignals: spec.summaryExtras.shapeSignals } : {}),
    submittedCloseouts: summaryCloseouts,
    waitingOnOthers: result.waitingOnOthers,
    dispatchable: result.dispatchable,
  });
  return {
    ...result,
    attentionItems,
    awaitingRestart,
    summary,
  };
}

/** Pure host-side completion for `repo.entity.actions.explain` after async Git delivery resolution. */
export function completeDeferredActionExplanationRead(
  result: EntityActionExplanationSetV1,
  spec: DeferredActionExplanationSpec,
  resolvedByRef: ReadonlyMap<string, CompletionDeliveryStatus>,
  host: {
    readonly commandUsage: (action: EntityActionContract) => string;
    readonly authorizationUnavailableReasonCodes: readonly string[];
  },
): EntityActionExplanationSetV1 {
  const decisions = new Map(spec.explanationDecisions),
    taskService = makeTaskActionExplanationService({
      actor: spec.actor,
      authorize: ({ action, target, evaluatedAtCut }) =>
        decisions.get(`${target}:${action.id}`) ??
        missingExplanationDecision(
          { actor: spec.actor },
          target as EntityRef,
          evaluatedAtCut,
          host.authorizationUnavailableReasonCodes,
        ),
      usage: host.commandUsage,
    }),
    pendingByRef = new Map(spec.pendingSubjects.map((entry) => [entry.ref, entry] as const)),
    subjects = result.subjects.map((subject) => {
      if (subject.ref === null) return subject;
      const entry = pendingByRef.get(subject.ref),
        delivery = entry ? resolvedByRef.get(subject.ref) : undefined;
      if (!entry || !delivery) return subject;
      return taskService.object({
        entity: entry.entityWitness,
        snapshot: entry.snapshot,
        evaluatedAtCut: entry.evaluatedAtCut,
        closeoutGates: entry.closeoutGates,
        completionContext: { ...entry.completionContext, delivery },
      }).subjects[0]!;
    }),
    updated: EntityActionExplanationSetV1 = {
      ...result,
      mode: subjects.some(({ failure: subjectFailure }) => subjectFailure !== null) ? "failure" : "object",
      subjects,
    },
    issues = validateEntityActionExplanationSet(updated);
  if (issues.length > 0) throw new Error(`Invalid daemon Entity Action explanation: ${issues.join("; ")}`);
  return Object.freeze(updated);
}
