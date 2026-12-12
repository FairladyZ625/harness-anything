import {
  buildHandoffPacket,
  sha256Text,
  verifyHandoffPacketDigest,
  type TaskProjection,
} from "@harness-anything/kernel";

type HandoffPacketResult = ReturnType<typeof buildHandoffPacket>;
import {
  assertSessionContinuationFence,
  buildPoisonedBranchSummary,
  DEFAULT_POISONED_BRANCH_FAILURE_THRESHOLD,
  type SessionContinuationFenceVerdict,
} from "@harness-anything/kernel/internal/domain/runtime-session-continuation.ts";
import { runtimeExecutionLifetimeMs } from "./runtime-execution-credential.ts";
import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";

export interface ContinuationFailureSnapshot {
  readonly consecutiveFailures: number;
  readonly reworkCount: number;
  readonly failureReasons: readonly string[];
}

const UNCLEAN_OUTCOMES = new Set(["failed", "unknown"]);

/**
 * Derive consecutive failure and rework count from the canonical task projection:
 * - counts `submission_returned` / `changes_requested` executions on the current task iteration;
 * - walks the tail of dispatches for the task to count consecutive failed/stopped/unknown outcomes;
 * - takes the max with any runtime-supplied failure counter (e.g. from persistent thread state).
 */
export function resolveContinuationFailureSnapshot(
  projection: Pick<TaskProjection, "read" | "readRuntimeDispatchesByTaskIds" | "readRuntimeSession">,
  taskId: string,
  extra?: {
    readonly trackedConsecutiveFailures?: number;
    readonly trackedFailureReasons?: readonly string[];
  },
): ContinuationFailureSnapshot {
  const snapshot = projection.read(taskId).snapshot;
  const currentIteration = snapshot.task?.iteration ?? 1;
  const reworkExecutions = snapshot.executions.filter(
    (entry) => entry.iteration === currentIteration && entry.state === "changes_requested",
  );
  const reworkReasons = reworkExecutions
    .map((entry) => {
      const annotationNote =
        "annotations" in entry && Array.isArray(entry.annotations)
          ? entry.annotations[entry.annotations.length - 1]?.note
          : undefined;
      return (
        annotationNote ?? entry.submission?.completionClaim ?? `execution ${entry.executionId} returned for rework`
      );
    })
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  const reworkCount = reworkExecutions.length;

  const dispatches = projection.readRuntimeDispatchesByTaskIds?.([taskId]) ?? [];
  const rows = [...dispatches].reverse().slice(0, 32);
  let consecutiveDispatchFailures = 0;
  const dispatchFailureReasons: string[] = [];
  for (const row of rows) {
    const session = projection.readRuntimeSession(row.payload.runtimeSessionId);
    if (!session || session.outcome === null) continue;
    if (UNCLEAN_OUTCOMES.has(session.outcome)) {
      consecutiveDispatchFailures += 1;
      dispatchFailureReasons.push(`dispatch ${row.payload.dispatchId} ended ${session.outcome}`);
    } else if (session.outcome === "succeeded") {
      break;
    }
  }

  const trackedCount = extra?.trackedConsecutiveFailures ?? 0;
  const consecutiveFailures = Math.max(trackedCount, consecutiveDispatchFailures + reworkCount);
  const failureReasons = [
    ...(extra?.trackedFailureReasons ?? []),
    ...dispatchFailureReasons.reverse(),
    ...reworkReasons,
  ].slice(-6);

  return { consecutiveFailures, reworkCount, failureReasons };
}

/**
 * Build and digest-verify a canonical `HandoffPacketV1` when a continuation turn switches
 * employee on the same task slot (forbidding `--resume`).
 */
export function buildSameSlotSwitchHandoffPacket(
  projection: Pick<TaskProjection, "read">,
  input: {
    readonly taskId: string;
    readonly fromAgentId: string;
    readonly toAgentId: string;
    readonly previousDispatchId: string | null;
    readonly previousRuntimeSessionId: string | null;
    readonly previousKindId: string | null;
    readonly previousFinalText: string | null;
    readonly failureReasons: readonly string[];
    readonly now: string;
  },
): HandoffPacketResult {
  const taskRead = projection.read(input.taskId);
  const task = taskRead.snapshot.task;
  const title = task?.title ?? input.taskId;
  const specRevision = taskRead.snapshot.revision ?? taskRead.watermark ?? 0;
  const description = input.previousFinalText?.trim()
    ? input.previousFinalText.trim().slice(0, 1200)
    : `Same-slot handoff on task ${input.taskId} from ${input.fromAgentId} to ${input.toAgentId}.`;
  const expiresAt = new Date(Date.parse(input.now) + runtimeExecutionLifetimeMs).toISOString();
  const handoffId = `handoff_${nonCryptoHex(`${input.taskId}\0${input.fromAgentId}\0${input.toAgentId}\0${input.previousDispatchId ?? "none"}\0${input.now}`, 20)}`;

  const built = buildHandoffPacket({
    handoffId,
    revision: specRevision,
    mode: "transfer",
    expiresAt,
    work: {
      id: input.taskId,
      title,
      description,
      specRevision,
      specDigest: sha256Text(`${input.taskId}\0${title}\0${String(specRevision)}`),
    },
    sourceEmployeeId: input.fromAgentId,
    attempt: input.previousDispatchId
      ? {
          id: input.previousDispatchId,
          status: "completed",
          sessionId: input.previousRuntimeSessionId,
          runtime: input.previousKindId,
        }
      : null,
    openItems: [
      `Continue task ${input.taskId} cleanly as ${input.toAgentId} without inheriting ${input.fromAgentId}'s provider session.`,
    ],
    knownFailures: input.failureReasons,
    target: { employeeId: input.toAgentId, name: input.toAgentId },
  });

  if (!verifyHandoffPacketDigest(built)) {
    throw new Error(`HandoffPacketV1 digest verification failed for ${handoffId}.`);
  }
  return built;
}

export interface SafeContinuationEvaluation {
  readonly verdict: Extract<SessionContinuationFenceVerdict, { readonly governed: true }>;
  readonly allowProviderResume: boolean;
  readonly employeeSwitched: boolean;
  readonly handoffPacket: HandoffPacketResult | null;
  readonly poisonedBranch: boolean;
  readonly poisonedBranchSummary: string | null;
  readonly failureSnapshot: ContinuationFailureSnapshot;
}

/**
 * Evaluate full continuation safety invariants for unattended task-inbox continuations:
 * 1. Same-slot employee switch -> build verified `HandoffPacketV1`, forbid `--resume` (`mode: "handoff"`).
 * 2. Consecutive failures/rework >= threshold (default 2) -> forbid `--resume`, emit condensed `POISONED_BRANCH`, force `fresh`.
 * 3. Otherwise allow clean `--resume` only when identity matches, prior turn succeeded cleanly, and runtime supports resume.
 */
export function evaluateSafeContinuation(
  projection: Pick<TaskProjection, "read" | "readRuntimeDispatchesByTaskIds" | "readRuntimeSession">,
  input: {
    readonly taskId: string;
    readonly requestedAgentId: string | null;
    readonly previousAgentId: string | null;
    readonly dispatchLineageMatches: boolean;
    readonly previousDispatchId: string | null;
    readonly previousRuntimeSessionId: string | null;
    readonly previousKindId: string | null;
    readonly previousProviderSessionId: string | null;
    readonly runtimeSupportsResume: boolean;
    readonly previousFinalText: string | null;
    readonly trackedConsecutiveFailures?: number;
    readonly trackedFailureReasons?: readonly string[];
    readonly poisonedBranchThreshold?: number;
    readonly now: string;
  },
): SafeContinuationEvaluation {
  const failureSnapshot = resolveContinuationFailureSnapshot(projection, input.taskId, {
    ...(input.trackedConsecutiveFailures !== undefined
      ? { trackedConsecutiveFailures: input.trackedConsecutiveFailures }
      : {}),
    ...(input.trackedFailureReasons !== undefined ? { trackedFailureReasons: input.trackedFailureReasons } : {}),
  });

  const employeeSwitched =
    input.requestedAgentId !== null &&
    input.previousAgentId !== null &&
    input.requestedAgentId !== input.previousAgentId;

  const handoffPacket = employeeSwitched
    ? buildSameSlotSwitchHandoffPacket(projection, {
        taskId: input.taskId,
        fromAgentId: input.previousAgentId!,
        toAgentId: input.requestedAgentId!,
        previousDispatchId: input.previousDispatchId,
        previousRuntimeSessionId: input.previousRuntimeSessionId,
        previousKindId: input.previousKindId,
        previousFinalText: input.previousFinalText,
        failureReasons: failureSnapshot.failureReasons,
        now: input.now,
      })
    : null;

  const threshold = input.poisonedBranchThreshold ?? DEFAULT_POISONED_BRANCH_FAILURE_THRESHOLD;
  const verdict = assertSessionContinuationFence({
    origin: "unattended_inbox_wakeup",
    requestedAgentId: input.requestedAgentId,
    previousAgentId: input.previousAgentId,
    taskId: input.taskId,
    previousTaskId: input.taskId,
    dispatchLineageMatches: input.dispatchLineageMatches,
    providerSessionId: input.previousProviderSessionId,
    runtimeSupportsResume: input.runtimeSupportsResume,
    priorStopProof: "proven_stopped",
    priorTerminalKind: input.previousDispatchId ? "completed_turn" : "none",
    hasHandoffPacket: handoffPacket !== null,
    consecutiveFailures: failureSnapshot.consecutiveFailures,
    poisonedBranchThreshold: threshold,
  }) as Extract<SessionContinuationFenceVerdict, { readonly governed: true }>;

  const poisonedBranch = verdict.reason === "poisoned_branch";
  const poisonedBranchSummary = poisonedBranch
    ? buildPoisonedBranchSummary({
        taskId: input.taskId,
        consecutiveFailures: failureSnapshot.consecutiveFailures,
        reworkCount: failureSnapshot.reworkCount,
        failureReasons: failureSnapshot.failureReasons,
        previousTurnSummary: input.previousFinalText,
      })
    : null;

  return {
    verdict,
    allowProviderResume: verdict.allowProviderResume,
    employeeSwitched,
    handoffPacket,
    poisonedBranch,
    poisonedBranchSummary,
    failureSnapshot,
  };
}
