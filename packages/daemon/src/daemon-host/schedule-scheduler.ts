import { readFileSync } from "node:fs";
import { observeDaemonOperation } from "./daemon-operation.ts";
import {
  consumeKnownError,
  INITIAL_SETTINGS_V1,
  nextScheduleOccurrence,
  readSettingsFacet,
  resolveHarnessLayout,
  type ScheduleMissedReason,
  type ScheduleActiveRunV1,
} from "@harness-anything/kernel";
import type { ScheduleTriggerV1 } from "@harness-anything/kernel";
import type { ScheduleMissedSettlementOutcome as MissedOutcome } from "@harness-anything/kernel/internal/domain/operational-status.ts";
import type { AgentRuntimeSessionResult } from "./agent-runtime-contract.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import {
  daemonCommandReceiptRejectionCode,
  makeDaemonCommandReceipt,
  parseScheduleListReceipt,
  type ScheduleListRow,
} from "./protocol/daemon-protocol-validate-results.ts";
import { fleetEdgeBackoffMs } from "./fleet-edge-task.ts";
import { cellErrorCode } from "./repo-cell-errors.ts";
import { scheduleOutcomeFromRuntime } from "./schedule-runtime-outcome.ts";
import type { RepoCell, RepoCellBinding } from "./repo-cell-types.ts";

type TimerHandle = ReturnType<typeof setTimeout>;
type ScheduleAction = Readonly<Record<string, unknown>> & { readonly kind: string };
type ScheduleTarget = {
  readonly repoId: string;
  readonly execute: (action: ScheduleAction) => Promise<Readonly<Record<string, unknown>>>;
  readonly readRuntimeSession: (runtimeSessionId: string) => Promise<AgentRuntimeSessionResult>;
};
type DueOccurrence = {
  readonly target: ScheduleTarget;
  readonly scheduleId: string;
  readonly scheduledFor: string;
  readonly wakeAt: string;
  readonly definitionRevision: number;
};
type MissedOccurrences = {
  readonly target: ScheduleTarget;
  readonly scheduleId: string;
  readonly from: string;
  readonly to: string;
  readonly count: number;
  readonly reason: ScheduleMissedReason;
  readonly definitionRevision: number;
};

const HUMAN_BLOCK_RETRY_MS = 60_000;

function isHumanSessionBlockCode(code: string | null | undefined): boolean {
  return (
    code === "authentication_required" || code === "human_confirmation_required" || code === "oidc_session_unavailable"
  );
}

export function makeScheduleScheduler(input: {
  readonly cells: ReadonlyMap<string, RepoCell>;
  readonly localBinding: (
    repoId: string,
    rootDir: string,
    action: ScheduleAction,
  ) => RepoCellBinding | Promise<RepoCellBinding>;
  readonly remoteEdgeAction?: (
    repoId: string,
    rootDir: string,
    action: JsonObject,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly nodeId?: (repoId: string, rootDir: string) => string | null;
  readonly assignedNodeOnline?: (repoId: string, nodeId: string) => boolean;
  /**
   * Whether this node can launch the agent: an enabled, kind-compatible local runtime instance
   * exists. A node that cannot must yield the claim so a capable node can take the occurrence.
   * Unset or throwing means eligible, which keeps the pre-existing claim behaviour.
   */
  readonly agentRuntimeEligible?: (repoId: string, rootDir: string, agentId: string) => boolean;
  readonly now?: () => string;
  readonly setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  readonly clearTimer?: (timer: TimerHandle) => void;
}) {
  const now = input.now ?? (() => new Date().toISOString()),
    setTimer = input.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs)),
    clearTimer = input.clearTimer ?? clearTimeout,
    attempted = new Set<string>(),
    humanBlocked = new Map<string, number>(),
    sessionBlocked = new Map<string, number>(),
    runtimeIneligibleLogged = new Set<string>();
  // Consecutive unanswered Schedule reads per remote-edge repository; cleared by the first answer.
  let unreachable: ReadonlyMap<string, number> = new Map();
  let started = false,
    closed = false,
    timer: TimerHandle | null = null,
    tail = Promise.resolve();

  const start = async (): Promise<void> => {
    if (started || closed) return;
    started = true;
    await refresh();
  };

  const refresh = (): Promise<void> => {
    if (!started || closed) return Promise.resolve();
    const run = () => observeDaemonOperation({ method: "schedule.reconcile", actor: "daemon" }, reconcile);
    const pending = tail.then(run, run);
    tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  };

  const close = (): Promise<void> => {
    closed = true;
    if (timer) clearTimer(timer);
    timer = null;
    return tail;
  };

  async function reconcile(): Promise<void> {
    if (closed) return;
    if (timer) clearTimer(timer);
    timer = null;
    const plan = await evaluationPlan();
    let retryAfterMs = plan.pending ? Math.min(1_000, plan.retryAfterMs) : plan.retryAfterMs;
    if (plan.missed.length) {
      const settlement = await applyMissed(plan.missed, humanBlocked, Date.parse(now()));
      if (settlement === "transient") retryAfterMs = Math.min(1_000, retryAfterMs);
      if (settlement === "human-blocked")
        retryAfterMs = Math.min(
          retryAfterMs,
          ...[...humanBlocked.values()].map((at) => Math.max(0, at - Date.parse(now()))),
        );
      // A changed plan re-evaluates at once. A receipt rejection is the cell's final verdict
      // on that interval — recorded, never retried on a timer — and the due batch below still
      // arms, so one repository's verdict cannot freeze every other schedule.
      if (settlement === "changed") return reconcile();
    }
    const first = plan.due.sort((left, right) => left.wakeAt.localeCompare(right.wakeAt))[0],
      delayMs = first ? Math.max(0, Date.parse(first.wakeAt) - Date.parse(now())) : Infinity;
    if (retryAfterMs < delayMs) {
      armRetry(retryAfterMs);
      return;
    }
    if (!first) return;
    timer = setTimer(
      () => {
        timer = null;
        const run = () => observeDaemonOperation({ method: "schedule.tick", actor: "daemon" }, tick);
        const pending = tail.then(run, run);
        tail = pending.then(
          () => undefined,
          () => undefined,
        );
      },
      Math.min(delayMs, 2_147_483_647),
    );
    timer.unref?.();
  }

  async function tick(): Promise<void> {
    if (closed) return;
    const plan = await evaluationPlan();
    if (plan.missed.length) {
      const settlement = await applyMissed(plan.missed, humanBlocked, Date.parse(now()));
      if (settlement === "changed") {
        await reconcile();
        return;
      }
    }
    const observedAt = now(),
      due = plan.due.filter(({ wakeAt }) => wakeAt <= observedAt);
    await Promise.all(
      due.map(async (occurrence) => {
        const key = occurrenceKey(occurrence);
        if (attempted.has(key)) return;
        attempted.add(key);
        try {
          await observeDaemonOperation(
            { method: "schedule.run", repoId: occurrence.target.repoId, actor: "daemon", phase: occurrence.scheduleId },
            () =>
              occurrence.target.execute({
                kind: "schedule-run-now",
                scheduleId: occurrence.scheduleId,
                scheduledFor: occurrence.scheduledFor,
                observedDefinitionRevision: occurrence.definitionRevision,
                idempotencyKey: key,
              }),
          );
        } catch (error) {
          consumeKnownError(error);
          console.warn(
            `[schedule-scheduler] ${occurrence.target.repoId}/${occurrence.scheduleId} fire failed: ` +
              errorMessage(error),
          );
        }
      }),
    );
    await reconcile();
  }

  function armRetry(delayMs = 1_000): void {
    timer = setTimer(() => {
      timer = null;
      void refresh();
    }, delayMs);
    timer.unref?.();
  }

  async function evaluationPlan(): Promise<{
    readonly due: DueOccurrence[];
    readonly missed: MissedOccurrences[];
    readonly pending: boolean;
    readonly retryAfterMs: number;
  }> {
    const observedAt = now(),
      due: DueOccurrence[] = [],
      missed: MissedOccurrences[] = [],
      currentOccurrences = new Set<string>(),
      stillUnreachable = new Map<string, number>();
    let pending = false;
    for (const [repoId, cell] of input.cells) {
      const { mode, state } = cell.status();
      if (state !== "attached") continue;
      const target = targetFor(repoId, cell);
      if (!target) continue;
      let schedules: readonly ScheduleListRow[], admissionWindowMs: number;
      try {
        schedules = await listSchedules(target);
        sessionBlocked.delete(repoId);
        admissionWindowMs = scheduleAdmissionWindowMs(cell.status().rootDir);
      } catch (error) {
        consumeKnownError(error);
        if (cellErrorCode(error) === "projection_pending") {
          pending = true;
          continue;
        }
        if (cell.status().state !== "attached") {
          console.warn(`[schedule-scheduler] ${repoId} skipped: ${errorMessage(error)}`);
          continue;
        }
        if (mode === "remote-edge") {
          if (isHumanSessionBlockCode(cellErrorCode(error))) {
            const retryAt = Date.parse(observedAt) + HUMAN_BLOCK_RETRY_MS;
            if (!sessionBlocked.has(repoId))
              console.warn(
                `[schedule-scheduler] ${repoId} paused: ${errorMessage(error)} ` +
                  "Run `ha bootstrap --operation login` on this edge, then wait for the next refresh.",
              );
            sessionBlocked.set(repoId, retryAt);
            continue;
          }
          // The center answers every remote-edge read, so an unanswered one is retried on the edge's
          // own backoff; nothing else would wake this node again. One warning per outage.
          const failures = (unreachable.get(repoId) ?? 0) + 1;
          stillUnreachable.set(repoId, failures);
          if (failures === 1)
            console.warn(`[schedule-scheduler] ${repoId} refresh failed, retrying: ${errorMessage(error)}`);
          continue;
        }
        console.warn(`[schedule-scheduler] ${repoId} refresh failed: ${errorMessage(error)}`);
        continue;
      }
      for (let schedule of schedules) {
        if (schedule.state !== "invalid") {
          const active = schedule.status.activeRun as ScheduleActiveRunV1 | null;
          if (
            active?.runtimeSessionId &&
            (await cell.scheduleOccurrenceSettlementOwner(active.dispatchId)) === "runtime-attempt"
          ) {
            let runtime: AgentRuntimeSessionResult | null = null;
            try {
              runtime = await target.readRuntimeSession(active.runtimeSessionId);
            } catch (error) {
              consumeKnownError(error);
              if (cellErrorCode(error) === "projection_pending") {
                pending = true;
                continue;
              }
              console.warn(
                `[schedule-scheduler] ${target.repoId}/${schedule.scheduleId} runtime read failed: ${errorMessage(error)}`,
              );
            }
            if (runtime?.settlement) {
              const terminal = runtime.settlement;
              let rejectionCode: string | null;
              try {
                const settlement = makeDaemonCommandReceipt(
                  "schedule-settle",
                  await target.execute({
                    kind: "schedule-settle",
                    scheduleId: schedule.scheduleId,
                    claimFence: active.claimFence,
                    outcome: scheduleOutcomeFromRuntime(terminal.outcome, runtime.result?.text ?? null),
                    endedAt: runtime.session.activity.lastObservedAt,
                    ...(terminal.reason ? { detail: terminal.reason } : {}),
                    idempotencyKey: `${active.runtimeSessionId}:schedule-terminal-recovery`,
                  }),
                );
                rejectionCode = daemonCommandReceiptRejectionCode(settlement);
              } catch (error) {
                consumeKnownError(error);
                console.warn(
                  `[schedule-scheduler] ${target.repoId}/${schedule.scheduleId} terminal settlement failed: ${errorMessage(error)}`,
                );
                pending = true;
                continue;
              }
              if (!rejectionCode || rejectionCode === "schedule_claim_stale") {
                let refreshed: readonly ScheduleListRow[];
                try {
                  refreshed = await listSchedules(target);
                } catch (error) {
                  consumeKnownError(error);
                  pending = true;
                  continue;
                }
                const current = refreshed.find(({ scheduleId }) => scheduleId === schedule.scheduleId);
                if (!current) {
                  pending = true;
                  continue;
                }
                schedule = current;
                if (
                  schedule.state !== "invalid" &&
                  (schedule.status.activeRun as ScheduleActiveRunV1 | null)?.claimFence === active.claimFence
                ) {
                  // A Fleet edge can see the center's applied receipt before its replica cut
                  // includes that settlement. Never record single-flight against that stale claim.
                  pending = true;
                  continue;
                }
              } else {
                console.warn(
                  `[schedule-scheduler] ${target.repoId}/${schedule.scheduleId} terminal settlement rejected: ${rejectionCode}.`,
                );
                pending = true;
                continue;
              }
            }
          }
        }
        if (schedule.state === "invalid") continue;
        // Builtins execute on the node holding the canonical cell. Agent assignments can select
        // which remote-edge mirror is allowed to claim the occurrence.
        const builtin = schedule.spec.target.kind === "builtin",
          key = `${repoId}:${schedule.scheduleId}`;
        if (mode === "remote-edge" && builtin) continue;
        if (mode === "remote-center" && !builtin) {
          if (
            schedule.spec.target.kind === "agent" &&
            schedule.assignedNodeId &&
            input.assignedNodeOnline?.(repoId, schedule.assignedNodeId) === false
          ) {
            const failureKey = `assignment:${key}:${schedule.assignedNodeId}`,
              failures = (unreachable.get(failureKey) ?? 0) + 1;
            stillUnreachable.set(failureKey, failures);
            if (failures === 1) {
              console.warn(
                `[schedule-scheduler] ${key} not routed: assigned edge node ${schedule.assignedNodeId} is offline ` +
                  `(schedule_assigned_node_unavailable).`,
              );
            }
          }
          continue;
        }
        if (
          mode === "remote-edge" &&
          schedule.spec.target.kind === "agent" &&
          schedule.assignedNodeId &&
          input.nodeId?.(repoId, cell.status().rootDir) !== schedule.assignedNodeId
        )
          continue;
        if (
          builtin &&
          schedule.status.activeRun &&
          !(await cell.hasBuiltinExecutor((schedule.status.activeRun as ScheduleActiveRunV1).claimFence))
        ) {
          const active = schedule.status.activeRun as ScheduleActiveRunV1;
          await target.execute({
            kind: "schedule-settle",
            scheduleId: schedule.scheduleId,
            claimFence: active.claimFence,
            outcome: "unknown",
            endedAt: observedAt,
            detail: "In-process builtin executor absent after center restart; resume durable checkpoint.",
            idempotencyKey: `builtin-recovery:${active.claimFence}`,
          });
          pending = true;
          continue;
        }
        if (
          schedule.spec.target.kind === "agent" &&
          !agentRuntimeEligible(repoId, cell.status().rootDir, schedule.scheduleId, schedule.spec.target.agentId)
        )
          continue;
        runtimeIneligibleLogged.delete(`${repoId}:${schedule.scheduleId}`);
        const evaluated = evaluateSchedule(target, schedule, observedAt, admissionWindowMs);
        if (evaluated.due) {
          const key = occurrenceKey(evaluated.due);
          currentOccurrences.add(key);
          due.push(
            attempted.has(key) && evaluated.due.scheduledFor <= observedAt
              ? {
                  ...evaluated.due,
                  wakeAt: new Date(Date.parse(evaluated.due.scheduledFor) + admissionWindowMs + 1).toISOString(),
                }
              : evaluated.due,
          );
        }
        if (evaluated.missed) missed.push(evaluated.missed);
      }
    }
    for (const key of attempted) if (!currentOccurrences.has(key)) attempted.delete(key);
    const currentMissed = new Set(missed.map(missedKey));
    for (const key of humanBlocked.keys()) if (!currentMissed.has(key)) humanBlocked.delete(key);
    unreachable = stillUnreachable;
    const retryAfterMs = Math.min(
      ...[...unreachable.values()].map((failures) => fleetEdgeBackoffMs(failures - 1)),
      ...[...sessionBlocked.values()].map((at) => Math.max(0, at - Date.parse(observedAt))),
    );
    return { due, missed, pending, retryAfterMs };
  }

  // Yielding is neither a claim nor a settlement: the occurrence stays open for a capable node.
  function agentRuntimeEligible(repoId: string, rootDir: string, scheduleId: string, agentId: string): boolean {
    if (!input.agentRuntimeEligible) return true;
    let eligible = true;
    try {
      eligible = input.agentRuntimeEligible(repoId, rootDir, agentId);
    } catch (error) {
      consumeKnownError(error);
    }
    const key = `${repoId}:${scheduleId}`;
    if (!eligible && !runtimeIneligibleLogged.has(key)) {
      runtimeIneligibleLogged.add(key);
      console.warn(
        `[schedule-scheduler] ${key} not claimed: no enabled compatible runtime instance for agent ` +
          `${agentId} on this node.`,
      );
    }
    return eligible;
  }

  function targetFor(repoId: string, cell: RepoCell): ScheduleTarget | null {
    const { mode, rootDir } = cell.status();
    if (mode !== "remote-edge")
      return {
        repoId,
        execute: async (action) =>
          cell.run(action, await input.localBinding(repoId, rootDir, action)) as unknown as Promise<
            Readonly<Record<string, unknown>>
          >,
        readRuntimeSession: (runtimeSessionId) =>
          cell.read("repo.agentRuntime.sessions.read", {
            runtimeSessionId,
          }) as unknown as Promise<AgentRuntimeSessionResult>,
      };
    if (!input.remoteEdgeAction) return null;
    return {
      repoId,
      execute: (action) => input.remoteEdgeAction!(repoId, rootDir, action as JsonObject),
      readRuntimeSession: (runtimeSessionId) =>
        input.remoteEdgeAction!(repoId, rootDir, {
          kind: "runtime-session-read",
          runtimeSessionId,
        }) as unknown as Promise<AgentRuntimeSessionResult>,
    };
  }

  return { start, refresh, close };
}

/** Every node reads the same Settings: an edge's materialized harness.yaml is the center's facet. */
function scheduleAdmissionWindowMs(rootDir: string): number {
  const { configPath } = resolveHarnessLayout(rootDir);
  return (configPath ? readSettingsFacet(readFileSync(configPath, "utf8")) : INITIAL_SETTINGS_V1).schedule
    .admissionWindowMs;
}

async function listSchedules(target: ScheduleTarget): Promise<readonly ScheduleListRow[]> {
  const receipt = makeDaemonCommandReceipt("schedule-list", await target.execute({ kind: "schedule-list" })),
    rejectionCode = daemonCommandReceiptRejectionCode(receipt);
  if (rejectionCode)
    throw Object.assign(new Error(`Schedule list rejected: ${rejectionCode}.`), { code: rejectionCode });
  const schedules = parseScheduleListReceipt(receipt);
  if (!schedules) throw new Error("Schedule list receipt evidence is invalid.");
  return schedules;
}

function evaluateSchedule(
  target: ScheduleTarget,
  schedule: ScheduleListRow,
  observedAt: string,
  admissionWindowMs: number,
): { readonly due: DueOccurrence | null; readonly missed: MissedOccurrences | null } {
  if (schedule.state === "invalid") return { due: null, missed: null };
  if (schedule.state !== "armed" || (schedule.spec.target.kind !== "agent" && schedule.spec.target.kind !== "builtin"))
    return { due: null, missed: null };
  const cursor =
      Date.parse(schedule.updatedAt) > Date.parse(schedule.status.automaticEvaluatedThrough)
        ? schedule.updatedAt
        : schedule.status.automaticEvaluatedThrough,
    first = nextScheduleOccurrence(schedule.spec.trigger, cursor),
    firstMs = Date.parse(first),
    observedMs = Date.parse(observedAt);
  if (firstMs > observedMs)
    return {
      due: {
        target,
        scheduleId: schedule.scheduleId,
        scheduledFor: first,
        wakeAt: first,
        definitionRevision: schedule.definitionRevision,
      },
      missed: null,
    };
  const { count, latest } = occurrencesThrough(schedule.spec.trigger, first, observedAt),
    latestAdmitted = observedMs - Date.parse(latest) <= admissionWindowMs,
    missedCount = schedule.status.activeRun ? count : latestAdmitted ? count - 1 : count,
    reason: ScheduleMissedReason = schedule.status.activeRun ? "single_flight" : "scheduler_unavailable";
  if (missedCount > 0)
    return {
      due: null,
      missed: {
        target,
        scheduleId: schedule.scheduleId,
        from: first,
        to: occurrenceAt(schedule.spec.trigger, first, missedCount - 1),
        count: missedCount,
        reason,
        definitionRevision: schedule.definitionRevision,
      },
    };
  if (!latestAdmitted || schedule.status.activeRun) return { due: null, missed: null };
  return {
    due: {
      target,
      scheduleId: schedule.scheduleId,
      scheduledFor: latest,
      wakeAt: latest,
      definitionRevision: schedule.definitionRevision,
    },
    missed: null,
  };
}

function occurrencesThrough(
  trigger: ScheduleTriggerV1,
  first: string,
  observedAt: string,
): { readonly count: number; readonly latest: string } {
  if (trigger.kind === "interval") {
    const count = Math.floor((Date.parse(observedAt) - Date.parse(first)) / trigger.everyMs) + 1;
    return { count, latest: new Date(Date.parse(first) + (count - 1) * trigger.everyMs).toISOString() };
  }
  let count = 1,
    latest = first;
  while (true) {
    const next = nextScheduleOccurrence(trigger, latest);
    if (next > observedAt) return { count, latest };
    latest = next;
    count += 1;
  }
}

function occurrenceAt(trigger: ScheduleTriggerV1, first: string, offset: number): string {
  if (offset < 1) return first;
  if (trigger.kind === "interval") return new Date(Date.parse(first) + offset * trigger.everyMs).toISOString();
  let occurrence = first;
  for (let index = 0; index < offset; index += 1) occurrence = nextScheduleOccurrence(trigger, occurrence);
  return occurrence;
}

function missedKey(input: MissedOccurrences): string {
  return [input.target.repoId, input.scheduleId, input.definitionRevision].join(":");
}

async function recordMissed(input: MissedOccurrences): Promise<MissedOutcome> {
  const result = await input.target.execute({
    kind: "schedule-missed",
    scheduleId: input.scheduleId,
    from: input.from,
    to: input.to,
    count: input.count,
    reason: input.reason,
    observedDefinitionRevision: input.definitionRevision,
    idempotencyKey: ["schedule-missed", input.target.repoId, input.scheduleId, input.from, input.to, input.reason].join(
      ":",
    ),
  });
  const receipt = makeDaemonCommandReceipt("schedule-missed", result),
    rejectionCode = daemonCommandReceiptRejectionCode(receipt);
  if (rejectionCode) {
    if (!isHumanSessionBlockCode(rejectionCode))
      console.warn(
        `[schedule-scheduler] ${input.target.repoId}/${input.scheduleId} missed settlement rejected: ${rejectionCode}.`,
      );
    return isHumanSessionBlockCode(rejectionCode) ? "human-blocked" : "rejected";
  }
  return "settled";
}

/** Every missed interval settled, receipt-rejected, human-blocked, or left waiting on a transient failure. */
type MissedSettlement = "changed" | "rejected" | "human-blocked" | "transient";

async function applyMissed(
  inputs: readonly MissedOccurrences[],
  humanBlocked: Map<string, number>,
  observedMs: number,
): Promise<MissedSettlement> {
  const retryable = inputs.filter((input) => (humanBlocked.get(missedKey(input)) ?? 0) <= observedMs),
    outcomes = await Promise.allSettled(retryable.map(recordMissed));
  let settlement: MissedSettlement = humanBlocked.size ? "human-blocked" : "rejected";
  for (const [index, outcome] of outcomes.entries()) {
    const input = retryable[index]!,
      key = missedKey(input),
      blocked =
        outcome.status === "rejected"
          ? isHumanSessionBlockCode(cellErrorCode(outcome.reason))
          : outcome.value === "human-blocked";
    if (outcome.status === "rejected") consumeKnownError(outcome.reason);
    if (blocked) {
      if (!humanBlocked.has(key))
        console.warn(
          `[schedule-scheduler] ${input.target.repoId}/${input.scheduleId} missed settlement blocked: ` +
            (outcome.status === "rejected" ? errorMessage(outcome.reason) : "authentication_required."),
        );
      humanBlocked.set(key, observedMs + HUMAN_BLOCK_RETRY_MS);
      if (settlement === "rejected") settlement = "human-blocked";
      continue;
    }
    humanBlocked.delete(key);
    if (outcome.status === "rejected") {
      console.warn(
        `[schedule-scheduler] ${input.target.repoId}/${input.scheduleId} missed settlement failed: ` +
          errorMessage(outcome.reason),
      );
      if (settlement !== "changed") settlement = "transient";
    } else if (outcome.value === "settled") settlement = "changed";
  }
  return settlement;
}

function occurrenceKey(input: DueOccurrence): string {
  return ["schedule-timer", input.target.repoId, input.scheduleId, input.scheduledFor].join(":");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
