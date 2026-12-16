import { readFileSync, statSync } from "node:fs";
import { observeDaemonOperation } from "./daemon-operation.ts";
import {
  consumeKnownError,
  INITIAL_SETTINGS_V1,
  judgeScheduleOrphanReap,
  nextScheduleOccurrence,
  readSettingsFacet,
  resolveHarnessLayout,
  scheduleOrphanReapPolicy,
  type DaemonRepoMode,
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
import { cellCodedError, cellErrorCode } from "./repo-cell-errors.ts";
import { registeredBuiltinExecutorIds } from "./schedule-builtin-executor.ts";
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
interface CachedAdmissionWindow {
  readonly configPath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly admissionWindowMs: number;
}
interface CachedRepoScheduleState {
  readonly repoId: string;
  readonly mode: DaemonRepoMode | null;
  readonly rootDir: string;
  readonly target: ScheduleTarget;
  readonly schedules: readonly ScheduleListRow[];
  readonly admissionWindowMs: number;
  readonly pending: boolean;
  readonly unreachable: ReadonlyMap<string, number>;
  readonly sessionBlockedUntil: number | null;
  readonly orphanReapWakeAt: number | null;
}
interface EvaluationScope {
  readonly dirtyAll: boolean;
  readonly dirtyRepoIds: ReadonlySet<string>;
  readonly includeDueAt?: string;
}

const HUMAN_BLOCK_RETRY_MS = 60_000;
const mapDelete = Map.prototype.delete;
const setDelete = Set.prototype.delete;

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
  /** Whether a built-in target id is registered on this daemon. Defaults to the static builtin executor registry. */
  readonly builtinRegistered?: (builtinId: string) => boolean;
  readonly now?: () => string;
  readonly setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  readonly clearTimer?: (timer: TimerHandle) => void;
  readonly readConfigText?: (configPath: string) => string;
}) {
  const now = input.now ?? (() => new Date().toISOString()),
    setTimer = input.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs)),
    clearTimer = input.clearTimer ?? clearTimeout,
    readConfigText = input.readConfigText ?? ((configPath: string) => readFileSync(configPath, "utf8")),
    builtinRegistered = input.builtinRegistered ?? ((builtinId: string) => registeredBuiltinExecutorIds.has(builtinId)),
    attempted = new Set<string>(),
    humanBlocked = new Map<string, number>(),
    sessionBlocked = new Map<string, number>(),
    builtinRecoveryRejected = new Set<string>(),
    orphanReapRejected = new Set<string>(),
    runtimeIneligibleLogged = new Set<string>(),
    unregisteredBuiltinLogged = new Set<string>(),
    repoStates = new Map<string, CachedRepoScheduleState>(),
    reads = new WeakSet<RepoCell>(),
    delayed = new WeakMap<
      RepoCell,
      {
        generation: number | null;
        mode: DaemonRepoMode | null;
        rootDir: string;
        request: ReturnType<typeof listSchedules>;
      }
    >(),
    retryAt = new Map<string, { at: number; delay: number }>(),
    admissionWindowCache = new Map<string, CachedAdmissionWindow>(),
    dirtyRepoIds = new Set<string>();
  // Consecutive unanswered Schedule reads per remote-edge repository; cleared by the first answer.
  let unreachable: ReadonlyMap<string, number> = new Map();
  let started = false,
    closed = false,
    timer: TimerHandle | null = null,
    dirtyAll = false,
    pendingTick = false,
    flushScheduled = false,
    activePass: Promise<void> | null = null,
    pendingWaiters: Array<() => void> = [];

  const resolveAllWaiters = (): void => {
    const waiters = pendingWaiters.splice(0);
    for (const resolve of waiters) resolve();
  };

  const scheduleFlush = (): void => {
    if (flushScheduled || activePass !== null || closed) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      if (closed || activePass !== null) {
        if (closed) resolveAllWaiters();
        return;
      }
      if (!dirtyAll && dirtyRepoIds.size === 0 && !pendingTick) {
        resolveAllWaiters();
        return;
      }
      activePass = drainPasses().finally(() => {
        activePass = null;
        if (closed) {
          resolveAllWaiters();
        } else if (dirtyAll || dirtyRepoIds.size > 0 || pendingTick) {
          scheduleFlush();
        }
      });
    });
  };

  const enqueueWork = (mode: "refresh" | "tick", repoIds?: readonly string[] | "all"): Promise<void> => {
    if (!started || closed) return Promise.resolve();
    if (mode === "tick") {
      pendingTick = true;
    } else if (repoIds === "all" || repoIds === undefined) {
      dirtyAll = true;
      dirtyRepoIds.clear();
    } else if (!dirtyAll) {
      for (const id of repoIds) dirtyRepoIds.add(id);
    }
    const waiter = new Promise<void>((resolve) => {
      pendingWaiters.push(resolve);
    });
    scheduleFlush();
    return waiter;
  };

  const start = async (): Promise<void> => {
    if (started || closed) return;
    started = true;
    await refresh();
  };

  const refresh = (repoId?: string, options?: { readonly preserveRejections?: boolean }): Promise<void> => {
    const preserveRejections = options?.preserveRejections === true;
    // Explicit invalidations supersede the retry clock. Timer retries keep their own streak.
    if (repoId === undefined) {
      retryAt.clear();
      if (!preserveRejections) {
        builtinRecoveryRejected.clear();
        orphanReapRejected.clear();
      }
      for (const cell of input.cells.values()) WeakMap.prototype.delete.call(delayed, cell);
    } else {
      mapDelete.call(retryAt, repoId);
      if (!preserveRejections) {
        for (const key of builtinRecoveryRejected)
          if (key.startsWith(`${repoId}:`)) setDelete.call(builtinRecoveryRejected, key);
        for (const key of orphanReapRejected) if (key.startsWith(`${repoId}:`)) setDelete.call(orphanReapRejected, key);
      }
      const cell = input.cells.get(repoId);
      if (cell) WeakMap.prototype.delete.call(delayed, cell);
    }
    return enqueueWork("refresh", repoId === undefined ? "all" : [repoId]);
  };

  const notifyNodeDisconnected = (nodeId: string): Promise<void> => {
    if (!started || closed) return Promise.resolve();
    const affected: string[] = [];
    for (const [repoId, cell] of input.cells) {
      const { mode, state } = cell.status();
      if (state !== "attached" || mode === "remote-edge") continue;
      const cached = repoStates.get(repoId);
      if (!cached || cached.pending || cachedReferencesNode(cached, nodeId)) {
        affected.push(repoId);
        mapDelete.call(retryAt, repoId);
        WeakMap.prototype.delete.call(delayed, cell);
      }
    }
    if (affected.length === 0) return Promise.resolve();
    return enqueueWork("refresh", affected);
  };

  const close = (): Promise<void> => {
    closed = true;
    if (timer) clearTimer(timer);
    timer = null;
    dirtyAll = false;
    dirtyRepoIds.clear();
    pendingTick = false;
    const settling = activePass ?? Promise.resolve();
    return settling.finally(() => {
      resolveAllWaiters();
    });
  };

  async function drainPasses(): Promise<void> {
    while (!closed && (dirtyAll || dirtyRepoIds.size > 0 || pendingTick)) {
      const batchDirtyAll = dirtyAll,
        batchDirtyRepos = new Set(dirtyRepoIds),
        batchTick = pendingTick,
        batchWaiters = pendingWaiters;
      dirtyAll = false;
      dirtyRepoIds.clear();
      pendingTick = false;
      pendingWaiters = [];
      try {
        if (batchTick) {
          await observeDaemonOperation({ method: "schedule.tick", actor: "daemon" }, () =>
            tick({ dirtyAll: batchDirtyAll, dirtyRepoIds: batchDirtyRepos }),
          );
        } else {
          await observeDaemonOperation({ method: "schedule.reconcile", actor: "daemon" }, () =>
            reconcile({ dirtyAll: batchDirtyAll, dirtyRepoIds: batchDirtyRepos }),
          );
        }
      } finally {
        for (const resolve of batchWaiters) resolve();
      }
    }
  }

  async function reconcile(scope: EvaluationScope): Promise<void> {
    if (closed) return;
    if (timer) clearTimer(timer);
    timer = null;
    const plan = await evaluationPlan(scope);
    if (closed) return;
    let retryAfterMs = plan.retryAfterMs;
    if (plan.missed.length) {
      const settlement = await applyMissed(plan.missed, humanBlocked, Date.parse(now()));
      if (settlement === "transient") {
        retryAfterMs = Math.min(1_000, retryAfterMs);
        for (const entry of plan.missed) plan.retryRepoIds.add(entry.target.repoId);
      }
      if (settlement === "human-blocked") {
        for (const entry of plan.missed) plan.retryRepoIds.add(entry.target.repoId);
        retryAfterMs = Math.min(
          retryAfterMs,
          ...[...humanBlocked.values()].map((at) => Math.max(0, at - Date.parse(now()))),
        );
      }
      // A changed plan re-evaluates at once. A receipt rejection is the cell's final verdict
      // on that interval — recorded, never retried on a timer — and the due batch below still
      // arms, so one repository's verdict cannot freeze every other schedule.
      if (settlement === "changed") {
        const settledRepos = new Set(plan.missed.map((entry) => entry.target.repoId));
        return reconcile({ dirtyAll: false, dirtyRepoIds: settledRepos });
      }
    }
    const first = plan.due.sort((left, right) => left.wakeAt.localeCompare(right.wakeAt))[0],
      delayMs = first ? Math.max(0, Date.parse(first.wakeAt) - Date.parse(now())) : Infinity;
    if (retryAfterMs < delayMs) {
      armRetry(retryAfterMs, plan.retryRepoIds);
      return;
    }
    if (!first) return;
    timer = setTimer(
      () => {
        timer = null;
        void enqueueWork("tick");
      },
      Math.min(delayMs, 2_147_483_647),
    );
    timer.unref?.();
  }

  async function tick(scope: EvaluationScope): Promise<void> {
    if (closed) return;
    const plan = await evaluationPlan({ ...scope, includeDueAt: now() });
    if (plan.missed.length) {
      const settlement = await applyMissed(plan.missed, humanBlocked, Date.parse(now()));
      if (settlement === "changed") {
        const settledRepos = new Set(plan.missed.map((entry) => entry.target.repoId));
        await reconcile({ dirtyAll: false, dirtyRepoIds: settledRepos });
        return;
      }
    }
    const observedAt = now(),
      due = plan.due.filter(({ wakeAt }) => wakeAt <= observedAt),
      firedRepoIds = new Set<string>();
    await Promise.all(
      due.map(async (occurrence) => {
        const key = occurrenceKey(occurrence);
        if (attempted.has(key)) return;
        attempted.add(key);
        firedRepoIds.add(occurrence.target.repoId);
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
    await reconcile({ dirtyAll: false, dirtyRepoIds: firedRepoIds });
  }

  function armRetry(delayMs: number, retryRepoIds: ReadonlySet<string>): void {
    const deadline = Date.parse(now()) + delayMs;
    const targets = [...retryRepoIds].filter((id) => {
      const retry = retryAt.get(id)?.at;
      if (retry !== undefined) return retry <= deadline;
      const state = repoStates.get(id);
      if (
        state &&
        !state.pending &&
        state.unreachable.size === 0 &&
        state.sessionBlockedUntil === null &&
        state.orphanReapWakeAt !== null
      )
        return state.orphanReapWakeAt <= deadline;
      return true;
    });
    timer = setTimer(() => {
      timer = null;
      void enqueueWork("refresh", targets);
    }, delayMs);
    timer.unref?.();
  }

  async function evaluationPlan(scope: EvaluationScope): Promise<{
    readonly due: DueOccurrence[];
    readonly missed: MissedOccurrences[];
    readonly retryAfterMs: number;
    readonly retryRepoIds: Set<string>;
  }> {
    const observedAt = now(),
      observedMs = Date.parse(observedAt),
      due: DueOccurrence[] = [],
      missed: MissedOccurrences[] = [],
      currentOccurrences = new Set<string>(),
      stillUnreachable = new Map<string, number>(),
      retryRepoIds = new Set<string>();
    const deadline = performance.now() + 125;
    const defer = (repoId: string) => {
      const delay = Math.min(30_000, (retryAt.get(repoId)?.delay ?? 500) * 2);
      retryAt.set(repoId, { at: Date.parse(now()) + delay, delay });
      retryRepoIds.add(repoId);
    };

    // Clean up cached state for detached or unavailable repositories.
    for (const [repoId, cached] of [...repoStates.entries()]) {
      const cell = input.cells.get(repoId);
      if (!cell || cell.status().state !== "attached") {
        mapDelete.call(repoStates, repoId);
        mapDelete.call(admissionWindowCache, cached.rootDir);
        mapDelete.call(sessionBlocked, repoId);
        mapDelete.call(retryAt, repoId);
        for (const key of builtinRecoveryRejected)
          if (key.startsWith(`${repoId}:`)) setDelete.call(builtinRecoveryRejected, key);
        for (const key of orphanReapRejected) if (key.startsWith(`${repoId}:`)) setDelete.call(orphanReapRejected, key);
        for (const key of unregisteredBuiltinLogged)
          if (key.startsWith(`${repoId}:`)) setDelete.call(unregisteredBuiltinLogged, key);
      }
    }

    const entries = [...input.cells].flatMap(([repoId, cell]) => {
      const { mode, state, rootDir, generation } = cell.status();
      if (state !== "attached") return [];
      const target = targetFor(repoId, cell);
      if (!target) return [];

      const cached = repoStates.get(repoId);
      const needsFetch =
        scope.dirtyAll ||
        scope.dirtyRepoIds.has(repoId) ||
        cached === undefined ||
        cached.mode !== mode ||
        cached.rootDir !== rootDir ||
        (cached.sessionBlockedUntil !== null && cached.sessionBlockedUntil <= observedMs) ||
        (cached.orphanReapWakeAt !== null && cached.orphanReapWakeAt <= observedMs) ||
        (scope.includeDueAt !== undefined && hasCachedDueOrMissed(cached, scope.includeDueAt, builtinRegistered));

      return [{ repoId, cell, mode, rootDir, generation, target, cached, needsFetch }];
    });
    // Only schedule-list is fanned out. Apply settlements in repository order, after checking
    // the attachment is still the one whose read was launched.
    const pending = entries.filter((entry) => entry.needsFetch).values();
    const results = new Map<string, { schedules: readonly ScheduleListRow[] } | { error: unknown }>();
    const readNext = async () => {
      for (const { repoId, cell, target, generation, rootDir, mode } of pending) {
        if (closed) return;
        // Keep at most one in-flight list per cell. A consistently slow list must still make
        // progress: the next timer consumes its answer once, unless explicitly invalidated.
        if (reads.has(cell) || performance.now() >= deadline) continue;
        const prior = delayed.get(cell);
        let request: ReturnType<typeof listSchedules>;
        if (prior && prior.generation === generation && prior.rootDir === rootDir && prior.mode === mode) {
          request = prior.request;
        } else {
          reads.add(cell);
          request = listSchedules(target).finally(() => WeakSet.prototype.delete.call(reads, cell));
          delayed.set(cell, { generation, rootDir, mode, request });
        }
        const result = await withinPass(request, deadline).then(
          (schedules) => ({ schedules }),
          (error: unknown) => ({ error }),
        );
        if (!reads.has(cell)) WeakMap.prototype.delete.call(delayed, cell);
        results.set(repoId, result);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, readNext));

    for (const { repoId, cell: attached, mode, rootDir, generation, target, cached, needsFetch } of entries) {
      if (closed || input.cells.get(repoId) !== attached) continue;
      const result = results.get(repoId);
      if (attached.status().state !== "attached" && !(result && "error" in result)) continue;
      const cell = {
        status: () => attached.status(),
        scheduleOccurrenceSettlementOwner: (dispatchId: string | undefined) =>
          withinPass(attached.scheduleOccurrenceSettlementOwner(dispatchId), deadline),
        hasBuiltinExecutor: (claimFence: string) => withinPass(attached.hasBuiltinExecutor(claimFence), deadline),
      };
      let repoState: CachedRepoScheduleState;
      if (needsFetch || !cached) {
        let schedules: readonly ScheduleListRow[], admissionWindowMs: number;
        try {
          if (result && "error" in result) throw result.error;
          const current = cell.status();
          if (!result || current.generation !== generation || current.rootDir !== rootDir || current.mode !== mode)
            throw readDeadline;
          schedules = result.schedules;
          sessionBlocked.delete(repoId);
          admissionWindowMs = scheduleAdmissionWindowMs(rootDir, admissionWindowCache, readConfigText);
        } catch (error) {
          consumeKnownError(error);
          if (cellErrorCode(error) === "projection_pending") {
            defer(repoId);
            repoStates.set(repoId, {
              repoId,
              mode,
              rootDir,
              target,
              schedules: [],
              admissionWindowMs: cached?.admissionWindowMs ?? INITIAL_SETTINGS_V1.schedule.admissionWindowMs,
              pending: true,
              unreachable: new Map(),
              sessionBlockedUntil: null,
              orphanReapWakeAt: cached?.orphanReapWakeAt ?? null,
            });
            continue;
          }
          mapDelete.call(retryAt, repoId);
          if (cell.status().state !== "attached") {
            mapDelete.call(repoStates, repoId);
            mapDelete.call(admissionWindowCache, rootDir);
            console.warn(`[schedule-scheduler] ${repoId} skipped: ${errorMessage(error)}`);
            continue;
          }
          if (mode === "remote-edge") {
            if (isHumanSessionBlockCode(cellErrorCode(error))) {
              const retryAt = observedMs + HUMAN_BLOCK_RETRY_MS;
              if (!sessionBlocked.has(repoId))
                console.warn(
                  `[schedule-scheduler] ${repoId} paused: ${errorMessage(error)} ` +
                    "Run `ha bootstrap --operation login` on this edge, then wait for the next refresh.",
                );
              sessionBlocked.set(repoId, retryAt);
              retryRepoIds.add(repoId);
              repoStates.set(repoId, {
                repoId,
                mode,
                rootDir,
                target,
                schedules: [],
                admissionWindowMs: cached?.admissionWindowMs ?? INITIAL_SETTINGS_V1.schedule.admissionWindowMs,
                pending: false,
                unreachable: new Map(),
                sessionBlockedUntil: retryAt,
                orphanReapWakeAt: null,
              });
              continue;
            }
            // The center answers every remote-edge read, so an unanswered one is retried on the edge's
            // own backoff; nothing else would wake this node again. One warning per outage.
            const failures = (unreachable.get(repoId) ?? 0) + 1;
            const repoUnreachable = new Map([[repoId, failures]]);
            stillUnreachable.set(repoId, failures);
            retryRepoIds.add(repoId);
            if (failures === 1)
              console.warn(`[schedule-scheduler] ${repoId} refresh failed, retrying: ${errorMessage(error)}`);
            repoStates.set(repoId, {
              repoId,
              mode,
              rootDir,
              target,
              schedules: [],
              admissionWindowMs: cached?.admissionWindowMs ?? INITIAL_SETTINGS_V1.schedule.admissionWindowMs,
              pending: false,
              unreachable: repoUnreachable,
              sessionBlockedUntil: null,
              orphanReapWakeAt: null,
            });
            continue;
          }
          console.warn(`[schedule-scheduler] ${repoId} refresh failed: ${errorMessage(error)}`);
          repoStates.set(repoId, {
            repoId,
            mode,
            rootDir,
            target,
            schedules: [],
            admissionWindowMs: cached?.admissionWindowMs ?? INITIAL_SETTINGS_V1.schedule.admissionWindowMs,
            pending: false,
            unreachable: new Map(),
            sessionBlockedUntil: null,
            orphanReapWakeAt: null,
          });
          continue;
        }

        let repoPending = false;
        let repoOrphanWakeAt: number | null = null;
        const resolvedSchedules: ScheduleListRow[] = [];
        const activeBuiltinRecoveryKeys = new Set<string>();
        const activeOrphanReapKeys = new Set<string>();
        const settledFences = new Map<string, string>();
        for (const schedule of schedules) {
          try {
            let runtime: AgentRuntimeSessionResult | null = null;
            if (schedule.state !== "invalid") {
              const active = schedule.status.activeRun as ScheduleActiveRunV1 | null;
              if (
                active?.runtimeSessionId &&
                (await cell.scheduleOccurrenceSettlementOwner(active.dispatchId)) === "runtime-attempt"
              ) {
                try {
                  runtime = await withinPass(target.readRuntimeSession(active.runtimeSessionId), deadline);
                } catch (error) {
                  consumeKnownError(error);
                  if (cellErrorCode(error) === "projection_pending") {
                    repoPending = true;
                    continue;
                  }
                  console.warn(
                    `[schedule-scheduler] ${target.repoId}/${schedule.scheduleId} runtime read failed: ${errorMessage(error)}`,
                  );
                }
                if (runtime?.settlement && (mode === "remote-edge" || active.nodeId === "local")) {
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
                    repoPending = true;
                    continue;
                  }
                  if (!rejectionCode || rejectionCode === "schedule_claim_stale") {
                    settledFences.set(schedule.scheduleId, active.claimFence);
                    continue;
                  }
                  console.warn(
                    `[schedule-scheduler] ${target.repoId}/${schedule.scheduleId} terminal settlement rejected: ${rejectionCode}.`,
                  );
                  repoPending = true;
                  continue;
                }
              }
            }
            if (schedule.state !== "invalid" && mode !== "remote-edge") {
              const builtin = schedule.spec.target.kind === "builtin";
              if (!builtin && schedule.status.activeRun) {
                const active = schedule.status.activeRun as ScheduleActiveRunV1,
                  orphanKey = `${repoId}:${schedule.scheduleId}:${active.claimFence}`;
                activeOrphanReapKeys.add(orphanKey);
                if (!orphanReapRejected.has(orphanKey)) {
                  const activeNodeOnline =
                    active.nodeId === "local" ? true : input.assignedNodeOnline?.(repoId, active.nodeId);
                  const decision = judgeScheduleOrphanReap({
                    active,
                    observedAt,
                    activeNodeOnline,
                    lastObservedAt: runtime?.session.activity.lastObservedAt ?? null,
                    runtimeSettlement: runtime?.settlement ?? null,
                    policy: scheduleOrphanReapPolicy.defaultValue,
                  });
                  if (decision.decision === "wait") {
                    repoOrphanWakeAt =
                      repoOrphanWakeAt === null ? decision.wakeAtMs : Math.min(repoOrphanWakeAt, decision.wakeAtMs);
                  } else if (decision.decision === "reap") {
                    let rawSettlement: Awaited<ReturnType<ScheduleTarget["execute"]>>;
                    try {
                      rawSettlement = await executeCenterRecoverySettlement({
                        target,
                        scheduleId: schedule.scheduleId,
                        claimFence: active.claimFence,
                        endedAt: observedAt,
                        force: true,
                        detail: decision.detail,
                        idempotencyKey: decision.idempotencyKey,
                      });
                    } catch (error) {
                      if (error === readDeadline) throw error;
                      consumeKnownError(error);
                      console.warn(
                        `[schedule-scheduler] ${repoId}/${schedule.scheduleId} orphan reap failed: ${errorMessage(error)}`,
                      );
                      if (isHumanSessionBlockCode(cellErrorCode(error))) {
                        orphanReapRejected.add(orphanKey);
                        continue;
                      }
                      repoPending = true;
                      continue;
                    }
                    const rejectionCode = daemonCommandReceiptRejectionCode(
                      makeDaemonCommandReceipt("schedule-settle", rawSettlement),
                    );
                    if (!rejectionCode || rejectionCode === "schedule_claim_stale") {
                      settledFences.set(schedule.scheduleId, active.claimFence);
                      continue;
                    }
                    orphanReapRejected.add(orphanKey);
                    console.warn(
                      `[schedule-scheduler] ${repoId}/${schedule.scheduleId} orphan reap rejected: ${rejectionCode}.`,
                    );
                    continue;
                  }
                }
              } else if (builtin && schedule.status.activeRun) {
                const active = schedule.status.activeRun as ScheduleActiveRunV1,
                  recoveryKey = `${repoId}:${schedule.scheduleId}:${active.claimFence}`;
                activeBuiltinRecoveryKeys.add(recoveryKey);
                if (builtinRecoveryRejected.has(recoveryKey)) continue;
                if (!(await cell.hasBuiltinExecutor(active.claimFence))) {
                  let rawSettlement: Awaited<ReturnType<ScheduleTarget["execute"]>>;
                  try {
                    rawSettlement = await executeCenterRecoverySettlement({
                      target,
                      scheduleId: schedule.scheduleId,
                      claimFence: active.claimFence,
                      endedAt: observedAt,
                      detail: "In-process builtin executor absent after center restart; resume durable checkpoint.",
                      idempotencyKey: `builtin-recovery:${active.claimFence}`,
                    });
                  } catch (error) {
                    if (error === readDeadline) throw error;
                    consumeKnownError(error);
                    console.warn(
                      `[schedule-scheduler] ${repoId}/${schedule.scheduleId} builtin recovery failed: ${errorMessage(error)}`,
                    );
                    if (isHumanSessionBlockCode(cellErrorCode(error))) {
                      builtinRecoveryRejected.add(recoveryKey);
                      continue;
                    }
                    repoPending = true;
                    continue;
                  }
                  const rejectionCode = daemonCommandReceiptRejectionCode(
                    makeDaemonCommandReceipt("schedule-settle", rawSettlement),
                  );
                  if (!rejectionCode || rejectionCode === "schedule_claim_stale") {
                    repoPending = true;
                    continue;
                  }
                  builtinRecoveryRejected.add(recoveryKey);
                  console.warn(
                    `[schedule-scheduler] ${repoId}/${schedule.scheduleId} builtin recovery rejected: ${rejectionCode}.`,
                  );
                  continue;
                }
              }
            }
            resolvedSchedules.push(schedule);
          } catch (error) {
            if (error !== readDeadline) throw error;
            consumeKnownError(error);
            repoPending = true;
            break;
          }
        }
        if (settledFences.size > 0) {
          try {
            const refreshedById = new Map(
              (await withinPass(listSchedules(target), deadline)).map((row) => [row.scheduleId, row] as const),
            );
            for (const [scheduleId, priorFence] of settledFences) {
              const current = refreshedById.get(scheduleId);
              if (!current) {
                repoPending = true;
                continue;
              }
              const activeClaimFence =
                current.state === "invalid"
                  ? null
                  : ((current.status.activeRun as ScheduleActiveRunV1 | null)?.claimFence ?? null);
              if (activeClaimFence === priorFence) {
                // A Fleet edge can see the center's applied receipt before its replica cut
                // includes that settlement. Never record single-flight against that stale claim.
                repoPending = true;
                continue;
              }
              resolvedSchedules.push(current);
            }
          } catch (error) {
            consumeKnownError(error);
            repoPending = true;
          }
        }
        if (!repoPending) {
          for (const key of builtinRecoveryRejected)
            if (key.startsWith(`${repoId}:`) && !activeBuiltinRecoveryKeys.has(key))
              setDelete.call(builtinRecoveryRejected, key);
          for (const key of orphanReapRejected)
            if (key.startsWith(`${repoId}:`) && !activeOrphanReapKeys.has(key)) setDelete.call(orphanReapRejected, key);
          const resolvedSchedulePrefixes = new Set(resolvedSchedules.map((row) => `${repoId}:${row.scheduleId}:`));
          for (const key of unregisteredBuiltinLogged)
            if (key.startsWith(`${repoId}:`) && ![...resolvedSchedulePrefixes].some((prefix) => key.startsWith(prefix)))
              setDelete.call(unregisteredBuiltinLogged, key);
        }

        repoState = {
          repoId,
          mode,
          rootDir,
          target,
          schedules: resolvedSchedules,
          admissionWindowMs,
          pending: repoPending,
          unreachable: new Map(),
          sessionBlockedUntil: null,
          orphanReapWakeAt: repoOrphanWakeAt,
        };
        repoStates.set(repoId, repoState);
        if (repoPending) defer(repoId);
        else mapDelete.call(retryAt, repoId);
      } else {
        repoState = cached;
        if (repoState.sessionBlockedUntil !== null) {
          retryRepoIds.add(repoId);
          continue;
        }
      }

      if (repoState.pending || repoState.orphanReapWakeAt !== null) {
        retryRepoIds.add(repoId);
      }
      for (const [failureKey, count] of repoState.unreachable) {
        stillUnreachable.set(failureKey, count);
        retryRepoIds.add(repoId);
      }

      for (const schedule of repoState.schedules) {
        if (schedule.state === "invalid") continue;
        // Builtins execute on the node holding the canonical cell. Agent assignments can select
        // which remote-edge mirror is allowed to claim the occurrence.
        const builtin = schedule.spec.target.kind === "builtin",
          key = `${repoId}:${schedule.scheduleId}`;
        if (mode === "remote-edge" && builtin) continue;
        if (builtin && schedule.spec.target.kind === "builtin") {
          const logPrefix = `${key}:`,
            logKey = `${logPrefix}${schedule.spec.target.builtinId}`;
          if (schedule.state === "armed" && !builtinRegistered(schedule.spec.target.builtinId)) {
            if (!unregisteredBuiltinLogged.has(logKey)) {
              for (const existing of unregisteredBuiltinLogged)
                if (existing.startsWith(logPrefix)) setDelete.call(unregisteredBuiltinLogged, existing);
              unregisteredBuiltinLogged.add(logKey);
              console.warn(
                `[schedule-scheduler] ${key} skipped: builtin ${schedule.spec.target.builtinId} is not registered on this daemon.`,
              );
            }
            continue;
          }
          for (const existing of unregisteredBuiltinLogged)
            if (existing.startsWith(logPrefix)) setDelete.call(unregisteredBuiltinLogged, existing);
        }
        if (mode === "remote-center" && !builtin) {
          if (
            schedule.spec.target.kind === "agent" &&
            schedule.assignedNodeId &&
            input.assignedNodeOnline?.(repoId, schedule.assignedNodeId) === false
          ) {
            const failureKey = `assignment:${key}:${schedule.assignedNodeId}`,
              failures = (unreachable.get(failureKey) ?? 0) + 1;
            stillUnreachable.set(failureKey, failures);
            retryRepoIds.add(repoId);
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
          input.nodeId?.(repoId, rootDir) !== schedule.assignedNodeId
        )
          continue;
        if (
          schedule.spec.target.kind === "agent" &&
          !agentRuntimeEligible(repoId, cell.status().rootDir, schedule.scheduleId, schedule.spec.target.agentId)
        )
          continue;
        runtimeIneligibleLogged.delete(`${repoId}:${schedule.scheduleId}`);
        const evaluated = evaluateSchedule(repoState.target, schedule, observedAt, repoState.admissionWindowMs);
        if (evaluated.due) {
          const occKey = occurrenceKey(evaluated.due);
          currentOccurrences.add(occKey);
          due.push(
            attempted.has(occKey) && evaluated.due.scheduledFor <= observedAt
              ? {
                  ...evaluated.due,
                  wakeAt: new Date(
                    Date.parse(evaluated.due.scheduledFor) + repoState.admissionWindowMs + 1,
                  ).toISOString(),
                }
              : evaluated.due,
          );
        }
        if (evaluated.missed) {
          missed.push(evaluated.missed);
          if (humanBlocked.has(missedKey(evaluated.missed))) retryRepoIds.add(repoId);
        }
      }
    }
    for (const key of attempted) if (!currentOccurrences.has(key)) attempted.delete(key);
    const currentMissed = new Set(missed.map(missedKey));
    for (const key of humanBlocked.keys()) if (!currentMissed.has(key)) humanBlocked.delete(key);
    unreachable = stillUnreachable;
    const retryAfterMs = Math.min(
      ...[...retryAt.values()].map(({ at }) => Math.max(0, at - Date.parse(now()))),
      ...[...unreachable.values()].map((failures) => fleetEdgeBackoffMs(failures - 1)),
      ...[...sessionBlocked.values()].map((at) => Math.max(0, at - observedMs)),
      ...[...repoStates.values()].flatMap(({ orphanReapWakeAt }) =>
        orphanReapWakeAt === null ? [] : [Math.max(0, orphanReapWakeAt - observedMs)],
      ),
    );
    return { due, missed, retryAfterMs, retryRepoIds };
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

  return { start, refresh, notifyNodeDisconnected, close };
}

function cachedReferencesNode(cached: CachedRepoScheduleState, nodeId: string): boolean {
  return cached.schedules.some((schedule) => {
    if (schedule.state === "invalid") return false;
    const active = schedule.status.activeRun as ScheduleActiveRunV1 | null;
    return active?.nodeId === nodeId || schedule.assignedNodeId === nodeId;
  });
}

const readDeadline = cellCodedError("projection_pending", "Schedule read deferred");
async function withinPass<T>(read: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(readDeadline), Math.max(0, deadline - performance.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function hasCachedDueOrMissed(
  cached: CachedRepoScheduleState,
  observedAt: string,
  builtinRegistered: (builtinId: string) => boolean,
): boolean {
  return cached.schedules.some((schedule) => {
    const skippedBuiltin =
      schedule.state !== "invalid" &&
      schedule.spec.target.kind === "builtin" &&
      (cached.mode === "remote-edge" || !builtinRegistered(schedule.spec.target.builtinId));
    const evaluated = skippedBuiltin
      ? { due: null, missed: null }
      : evaluateSchedule(cached.target, schedule, observedAt, cached.admissionWindowMs);
    return evaluated.missed !== null || (evaluated.due !== null && evaluated.due.wakeAt <= observedAt);
  });
}

/**
 * Every node reads the same Settings: an edge's materialized harness.yaml is the center's facet.
 * Caches parsed admissionWindowMs by (configPath, mtimeMs, size) so unchanged harness.yaml files
 * are not re-read on subsequent refreshes (dec_25C40712521008951E7EBDF56B/CH1).
 */
function scheduleAdmissionWindowMs(
  rootDir: string,
  cache: Map<string, CachedAdmissionWindow>,
  readConfigText: (configPath: string) => string,
): number {
  const { configPath } = resolveHarnessLayout(rootDir);
  if (!configPath) {
    mapDelete.call(cache, rootDir);
    return INITIAL_SETTINGS_V1.schedule.admissionWindowMs;
  }
  const fileStat = statSync(configPath);
  const cached = cache.get(rootDir);
  if (
    cached !== undefined &&
    cached.configPath === configPath &&
    cached.mtimeMs === fileStat.mtimeMs &&
    cached.size === fileStat.size
  ) {
    return cached.admissionWindowMs;
  }
  const admissionWindowMs = readSettingsFacet(readConfigText(configPath)).schedule.admissionWindowMs;
  cache.set(rootDir, { configPath, mtimeMs: fileStat.mtimeMs, size: fileStat.size, admissionWindowMs });
  return admissionWindowMs;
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

function executeCenterRecoverySettlement(input: {
  readonly target: ScheduleTarget;
  readonly scheduleId: string;
  readonly claimFence: string;
  readonly endedAt: string;
  readonly detail: string;
  readonly idempotencyKey: string;
  readonly force?: boolean;
}): Promise<Readonly<Record<string, unknown>>> {
  return input.target.execute({
    kind: "schedule-settle",
    scheduleId: input.scheduleId,
    claimFence: input.claimFence,
    outcome: "unknown",
    endedAt: input.endedAt,
    ...(input.force ? { force: true } : {}),
    detail: input.detail,
    idempotencyKey: input.idempotencyKey,
  });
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
