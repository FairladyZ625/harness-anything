import { canonicalEventWritePlan, type CanonicalEventStore, type TaskProjection } from "@harness-anything/kernel";
import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import { compileInboxEnqueuedEvent } from "@harness-anything/kernel/internal/domain/agent-runtime-event.ts";
import { INBOX_SUMMARY_LIMIT } from "@harness-anything/kernel/internal/domain/inbox.ts";
import {
  createTaskThreadRecord,
  evaluateTaskThreadStartupRecovery,
  evaluateTaskThreadWaitingTtl,
  transitionTaskThreadToClosed,
  transitionTaskThreadToConverging,
  transitionTaskThreadToRunning,
  transitionTaskThreadToWaiting,
  type TaskThreadRecord,
  type TaskThreadTtlReason,
} from "@harness-anything/kernel/internal/domain/task-thread.ts";
import { createMailboxWakePump, type MailboxWakePump } from "./mailbox-wake-pump.ts";
import { listTaskThreadRecords, readTaskThreadRecord, saveTaskThreadRecord } from "./task-thread-store.ts";
import { notifyRuntimeCollectWaiters } from "./runtime-report-collect-action.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RuntimeBinding } from "./runtime-spawn-types.ts";

const TERMINAL_OR_FROZEN_TASK_STATUSES = new Set(["submitted", "in_review", "done", "cancelled", "archived"]);

function truncateSummary(text: string, limit = INBOX_SUMMARY_LIMIT): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, Math.max(1, limit - 3)).trimEnd()}...`;
}

function resolveWorkId(projection: Pick<TaskProjection, "read">, taskId: string): string | null {
  const visited = new Set<string>();
  let cursor: string | null = taskId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const task: ReturnType<TaskProjection["read"]>["snapshot"]["task"] = projection.read(cursor).snapshot.task;
    if (!task) return null;
    const parentId: string | null = task.metadata?.parentTaskId ?? null;
    if (task.taskClass === "work" || parentId === null) return task.taskId;
    cursor = parentId;
  }
  return null;
}

export interface TaskThreadWakeTrigger {
  readonly record: TaskThreadRecord;
  readonly binding: RuntimeBinding;
  readonly convergenceReason?: TaskThreadTtlReason;
}

export interface TaskThreadControllerInput {
  readonly repoId: string;
  readonly rootDir: string;
  readonly closeSignal: AbortSignal;
  readonly isClosing?: () => boolean;
  readonly now: () => string;
  readonly readProjection: () => TaskProjection;
  readonly readStore: () => CanonicalEventStore;
  readonly hasActiveRuntimeForTask: (taskId: string) => boolean;
  readonly commitInboxBundles: (
    bundles: readonly Parameters<CanonicalEventStore["append"]>[0][],
    binding: RuntimeBinding,
  ) => Promise<{ readonly revision: number }>;
  readonly writeRuntime: <T>(work: () => T | Promise<T>, binding: RuntimeBinding) => Promise<T>;
  readonly detachBackground?: <T>(work: () => T) => T;
  readonly wakeThreadFromInbox: (trigger: TaskThreadWakeTrigger) => Promise<{ readonly woken: boolean }>;
  readonly wakeThreadForConvergence: (trigger: TaskThreadWakeTrigger) => Promise<{ readonly woken: boolean }>;
  readonly releaseParentTaskLease: (taskId: string, reason: string, binding: RuntimeBinding) => Promise<void>;
  readonly resolveRecoveryBinding?: () => Promise<RuntimeBinding | null>;
}

/**
 * Task-scoped persistent Commander thread runtime built on the shared {@link createMailboxWakePump}.
 *
 * Guarantees:
 * - Zero-idle `thread_waiting`: provider slot is released (`proven_stopped`) while parent lease stays held.
 * - Single-flight per `task:<taskId>`: at most 1 active Commander turn; concurrent child settlements
 *   batch serially into ordered inbox consumption without duplicate wakes or dropped events.
 * - Anti-zombie dual TTLs (`zeroActiveChildrenGraceTtl` + `maxIdleTtl`): expiration triggers a final
 *   `converging` turn and releases the parent task lease, including across host restarts.
 */
export function createTaskThreadRuntimeController(input: TaskThreadControllerInput) {
  const pump: MailboxWakePump = createMailboxWakePump({
    closeSignal: input.closeSignal,
    ...(input.isClosing ? { isClosing: input.isClosing } : {}),
    now: input.now,
    retryDelayMs: 1_000,
  });
  const bindingsByTask = new Map<string, RuntimeBinding>();

  const watcherKey = (taskId: string): string => `${input.repoId}:task:${taskId}`;

  const currentNowMs = (): number => {
    const parsed = Date.parse(input.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  };

  const countActiveDirectChildren = (projection: TaskProjection, parentTaskId: string): number => {
    const children = projection.readTaskIndex({ parentTaskId, limit: 200 }).rows;
    let activeCount = 0;
    for (const child of children) {
      if (TERMINAL_OR_FROZEN_TASK_STATUSES.has(child.status)) continue;
      if (child.status === "active") {
        activeCount += 1;
        continue;
      }
      const latest = projection.readLatestRuntimeDispatchesByTaskIds?.([child.taskId])[0];
      if (latest) {
        const session = projection.readRuntimeSession(latest.payload.runtimeSessionId);
        if (session && session.outcome === null) activeCount += 1;
      }
    }
    return activeCount;
  };

  const hasConvergedSelfReportSince = (projection: TaskProjection, taskId: string, sinceIso: string): boolean => {
    const sinceMs = Date.parse(sinceIso);
    const read = projection.readInbox({ by: "inbox", inboxId: `task:${taskId}`, limit: 50 });
    if (read.status !== "ready") return false;
    return read.items.some(
      (item) =>
        item.source === "runtime_report" &&
        item.lane === "converged" &&
        item.sourceRef === `self-report/${taskId}/converged` &&
        (!Number.isFinite(sinceMs) || Date.parse(item.enqueuedAt) >= sinceMs),
    );
  };

  const hasPendingUnattendedInboxItems = (projection: TaskProjection, taskId: string): boolean => {
    const read = projection.readInbox({
      by: "queue",
      status: "pending",
      consumerKind: "unattended_dispatch",
      inboxId: `task:${taskId}`,
      limit: 1,
    });
    return read.status === "ready" && read.items.length > 0;
  };

  const resolveBinding = async (taskId: string): Promise<RuntimeBinding | null> => {
    const saved = bindingsByTask.get(taskId);
    if (saved) return saved;
    if (!input.resolveRecoveryBinding) return null;
    const recovered = await input.resolveRecoveryBinding();
    if (recovered) bindingsByTask.set(taskId, recovered);
    return recovered;
  };

  const ensureThreadWatcher = (taskId: string): void => {
    const key = watcherKey(taskId);
    if (pump.getWatcher(key)) {
      pump.nudgeWatcher(key);
      return;
    }
    pump.startWatcher({
      key,
      inboxId: `task:${taskId}`,
      onIteration: async (ctx) => {
        ctx.signal.throwIfAborted();
        await ctx.waitUntilInFlightDrained();
        ctx.signal.throwIfAborted();

        const record = readTaskThreadRecord(input.rootDir, taskId);
        if (!record || record.status === "closed") return "stop";

        const projection = input.readProjection();
        const task = projection.read(taskId).snapshot.task;
        if (!task || TERMINAL_OR_FROZEN_TASK_STATUSES.has(task.status)) {
          saveTaskThreadRecord(
            input.rootDir,
            transitionTaskThreadToClosed(record, { now: input.now(), reason: `task_${task?.status ?? "missing"}` }),
          );
          return "stop";
        }
        const lease = projection.currentLease(taskId, input.now());
        if (!lease || lease.phase !== "held") {
          saveTaskThreadRecord(
            input.rootDir,
            transitionTaskThreadToClosed(record, { now: input.now(), reason: "lease_released" }),
          );
          return "stop";
        }

        ctx.entry.state = "active";
        ctx.entry.consecutiveFailures = 0;
        ctx.entry.lastErrorCode = null;
        ctx.entry.lastErrorMessage = null;
        ctx.entry.lastErrorAt = null;
        ctx.entry.lastCheckedAt = input.now();

        if (record.status !== "thread_waiting" || input.hasActiveRuntimeForTask(taskId)) {
          await ctx.sleepInterruptible(5_000);
          return "continue";
        }

        if (hasConvergedSelfReportSince(projection, taskId, record.createdAt)) {
          const binding = await resolveBinding(taskId);
          saveTaskThreadRecord(
            input.rootDir,
            transitionTaskThreadToClosed(record, { now: input.now(), reason: "commander_converged" }),
          );
          if (binding) {
            await input.releaseParentTaskLease(taskId, "Persistent Commander thread converged.", binding);
          }
          return "stop";
        }

        if (hasPendingUnattendedInboxItems(projection, taskId)) {
          const binding = await resolveBinding(taskId);
          if (!binding) {
            await ctx.sleepInterruptible(500);
            return "continue";
          }
          const woken = await pump.runSingleFlight(key, () => input.wakeThreadFromInbox({ record, binding }));
          if (woken.woken) return "continue";
        }

        const activeChildrenCount = countActiveDirectChildren(projection, taskId);
        const ttl = evaluateTaskThreadWaitingTtl(record, { activeChildrenCount, now: input.now() });
        if (ttl.kind === "wake_converge") {
          const binding = await resolveBinding(taskId);
          const converging = saveTaskThreadRecord(
            input.rootDir,
            transitionTaskThreadToConverging(record, { now: input.now(), reason: ttl.reason }),
          );
          if (!binding) {
            saveTaskThreadRecord(
              input.rootDir,
              transitionTaskThreadToClosed(converging, {
                now: input.now(),
                reason: `${ttl.reason}:no_binding`,
              }),
            );
            return "stop";
          }
          const attemptConverge = async (): Promise<{ readonly woken: boolean; readonly error: unknown | null }> => {
            try {
              const result = await pump.runSingleFlight(key, () =>
                input.wakeThreadForConvergence({ record: converging, binding, convergenceReason: ttl.reason }),
              );
              return { woken: result.woken, error: null };
            } catch (error) {
              return { woken: false, error };
            }
          };
          const attempt = await attemptConverge();
          if (attempt.error !== null) console.error("[task-thread-convergence]", attempt.error);
          if (!attempt.woken) {
            saveTaskThreadRecord(
              input.rootDir,
              transitionTaskThreadToClosed(converging, {
                now: input.now(),
                reason: `${ttl.reason}:lease_released`,
              }),
            );
            await input.releaseParentTaskLease(
              taskId,
              `Persistent Commander thread TTL expired (${ttl.reason}); releasing parent lease to prevent zombie lock.`,
              binding,
            );
            return "stop";
          }
          return "continue";
        }

        if (ttl.kind === "wait") {
          if (ttl.waitConditionChanged) {
            saveTaskThreadRecord(input.rootDir, {
              ...record,
              waitCondition: ttl.waitCondition,
              updatedAt: input.now(),
            });
          }
          const waitMs = Math.max(1, Math.min(25_000, ttl.nextWakeAtMs - currentNowMs()));
          await ctx.sleepInterruptible(waitMs);
          return "continue";
        }

        return "stop";
      },
    });
  };

  const ensureDetachedThreadWatcher = (taskId: string): void => {
    if (input.detachBackground) input.detachBackground(() => ensureThreadWatcher(taskId));
    else ensureThreadWatcher(taskId);
  };

  const registerThreadTurnStarted = (params: {
    readonly taskId: string;
    readonly agentId: string | null;
    readonly role: string | null;
    readonly instanceId: string | null;
    readonly model: string | null;
    readonly permissionMode: string | null;
    readonly mcpPolicy: string | null;
    readonly dispatchId: string;
    readonly runtimeSessionId: string;
    readonly kindId: string | null;
    readonly targetNodeId?: string | null;
    readonly zeroActiveChildrenGraceTtlMs?: number;
    readonly maxIdleTtlMs?: number;
    readonly converging?: boolean;
    readonly binding: RuntimeBinding;
  }): TaskThreadRecord => {
    bindingsByTask.set(params.taskId, params.binding);
    const existing = readTaskThreadRecord(input.rootDir, params.taskId);
    const next =
      existing && existing.status !== "closed"
        ? transitionTaskThreadToRunning(existing, {
            now: input.now(),
            activeDispatchId: params.dispatchId,
            runtimeSessionId: params.runtimeSessionId,
            kindId: params.kindId,
            agentId: params.agentId,
            instanceId: params.instanceId,
            model: params.model,
            permissionMode: params.permissionMode,
            mcpPolicy: params.mcpPolicy,
            targetNodeId: params.targetNodeId ?? existing.targetNodeId,
            converging: params.converging === true || existing.status === "converging",
          })
        : createTaskThreadRecord({
            taskId: params.taskId,
            repoId: input.repoId,
            agentId: params.agentId,
            role: params.role,
            instanceId: params.instanceId,
            model: params.model,
            permissionMode: params.permissionMode,
            mcpPolicy: params.mcpPolicy,
            dispatchId: params.dispatchId,
            runtimeSessionId: params.runtimeSessionId,
            kindId: params.kindId,
            targetNodeId: params.targetNodeId ?? "center",
            ...(params.zeroActiveChildrenGraceTtlMs !== undefined
              ? { zeroActiveChildrenGraceTtlMs: params.zeroActiveChildrenGraceTtlMs }
              : {}),
            ...(params.maxIdleTtlMs !== undefined ? { maxIdleTtlMs: params.maxIdleTtlMs } : {}),
            now: input.now(),
          });
    const saved = saveTaskThreadRecord(input.rootDir, next);
    ensureDetachedThreadWatcher(params.taskId);
    return saved;
  };

  /**
   * Checked inside `commitRuntimeSettlement`: returns true ONLY when a persistent thread turn
   * is cleanly entering `thread_waiting` (provider slot released with `proven_stopped`, parent
   * task lease preserved under bounded dual TTLs).
   */
  const shouldPreserveLeaseAtSettlement = (params: {
    readonly taskId: string;
    readonly dispatchId: string;
    readonly outcome: string;
    readonly hasRuling: boolean;
  }): boolean => {
    if ((params.outcome !== "succeeded" && params.outcome !== "stopped") || params.hasRuling) return false;
    const record = readTaskThreadRecord(input.rootDir, params.taskId);
    if (!record || record.status !== "running") return false;
    const projection = input.readProjection();
    const task = projection.read(params.taskId).snapshot.task;
    if (!task || TERMINAL_OR_FROZEN_TASK_STATUSES.has(task.status)) return false;
    if (hasConvergedSelfReportSince(projection, params.taskId, record.createdAt)) return false;
    return true;
  };

  const onThreadTurnSettled = async (params: {
    readonly taskId: string;
    readonly dispatchId: string;
    readonly runtimeSessionId: string;
    readonly kindId: string | null;
    readonly providerSessionId: string | null;
    readonly finalText: string | null;
    readonly outcome: string;
    readonly failureReason?: string | null;
    readonly hasRuling: boolean;
    readonly binding: RuntimeBinding;
  }): Promise<TaskThreadRecord | null> => {
    const existing = readTaskThreadRecord(input.rootDir, params.taskId);
    if (!existing || existing.status === "closed") return null;
    bindingsByTask.set(params.taskId, params.binding);
    const projection = input.readProjection();
    const task = projection.read(params.taskId).snapshot.task;
    const converged = hasConvergedSelfReportSince(projection, params.taskId, existing.createdAt);
    const shouldClose =
      !task ||
      TERMINAL_OR_FROZEN_TASK_STATUSES.has(task.status) ||
      converged ||
      params.hasRuling ||
      params.outcome === "cancelled" ||
      existing.status === "converging";

    if (shouldClose) {
      const reason = converged
        ? "commander_converged"
        : params.hasRuling
          ? "awaiting_ruling"
          : existing.status === "converging"
            ? `converged_after_${existing.convergenceReason ?? "ttl"}`
            : params.outcome === "cancelled"
              ? "cancelled"
              : `task_${task?.status ?? "missing"}`;
      const closed = saveTaskThreadRecord(
        input.rootDir,
        transitionTaskThreadToClosed(existing, { now: input.now(), reason }),
      );
      pump.stopWatcher(watcherKey(params.taskId));
      const lease = projection.currentLease(params.taskId, input.now());
      if (lease && lease.phase === "held" && (converged || existing.status === "converging")) {
        await input.releaseParentTaskLease(
          params.taskId,
          `Persistent Commander thread closed (${reason}).`,
          params.binding,
        );
      }
      notifyRuntimeCollectWaiters(input.repoId, [params.taskId]);
      return closed;
    }

    const activeChildrenCount = countActiveDirectChildren(projection, params.taskId);
    const waiting = saveTaskThreadRecord(
      input.rootDir,
      transitionTaskThreadToWaiting(existing, {
        now: input.now(),
        activeChildrenCount,
        lastDispatchId: params.dispatchId,
        lastRuntimeSessionId: params.runtimeSessionId,
        lastKindId: params.kindId,
        persistentSessionId: params.providerSessionId ?? existing.persistentSessionId,
        lastTurnFinalText: params.finalText,
        turnSucceeded: params.outcome === "succeeded" || params.outcome === "stopped",
        failureReason: params.failureReason ?? null,
      }),
    );
    ensureDetachedThreadWatcher(params.taskId);
    notifyRuntimeCollectWaiters(input.repoId, [params.taskId]);
    return waiting;
  };

  /**
   * Atomically enqueue a `child_settled` notification into `task:<parentTaskId>` when a direct
   * child task settles, then nudge the parent thread's Mailbox Wake Pump.
   */
  const notifyChildTaskSettled = async (params: {
    readonly childTaskId: string;
    readonly parentTaskId: string;
    readonly childDispatchId: string;
    readonly childOutcome: string;
    readonly childReason?: string | null;
    readonly childFinalText?: string | null;
    readonly binding: RuntimeBinding;
  }): Promise<boolean> => {
    const parentThread = readTaskThreadRecord(input.rootDir, params.parentTaskId);
    if (!parentThread || parentThread.status === "closed") return false;
    const inboxId = `task:${params.parentTaskId}`;
    const dedupeKey = `child-settled:${params.childTaskId}:${params.childDispatchId}`;
    const itemId = `child_${nonCryptoHex(`${input.repoId}\0${inboxId}\0${dedupeKey}`, 24)}`;
    const opId = `child-settled-${nonCryptoHex(`${input.repoId}\0${inboxId}\0${dedupeKey}`, 32)}`;

    const enqueued = await input.writeRuntime(async () => {
      const projection = input.readProjection();
      const existingRead = projection.readInbox({ by: "dedupe", inboxId, dedupeKey });
      if (existingRead.status === "ready" && existingRead.items.length > 0) return false;
      const store = input.readStore();
      const rev = (store.readHead()?.revision ?? 0) + 1;
      const now = input.now();
      const childTask = projection.read(params.childTaskId).snapshot.task;
      const excerpt = params.childFinalText?.trim()
        ? ` — ${params.childFinalText.trim().slice(0, 320)}`
        : params.childReason?.trim()
          ? ` — ${params.childReason.trim().slice(0, 240)}`
          : "";
      const summary = truncateSummary(
        `[child_settled] ${params.childTaskId} (${childTask?.status ?? "unknown"}) outcome=${params.childOutcome} dispatch=${params.childDispatchId}${excerpt}`,
      );
      const event = compileInboxEnqueuedEvent({
        eventId: `event-${opId}`,
        workspaceRevision: rev,
        opId,
        actor: { principal: params.binding.actor.principal, executor: null },
        source: params.binding.source,
        occurredAt: now,
        payload: {
          inboxId,
          itemId,
          source: "runtime_report",
          sourceRef: `task/${params.childTaskId}/child_settled`,
          sourceEpoch: rev,
          dedupeKey,
          admission: "dispatchable",
          consumerKind: "unattended_dispatch",
          taskId: params.parentTaskId,
          agentId: null,
          senderPersonId: params.binding.actor.principal.personId,
          workId: resolveWorkId(projection, params.parentTaskId),
          lane: "child_settled",
          correlationId: params.childTaskId,
          minRevision: rev,
          summary,
          enqueuedAt: now,
        },
      });
      const plan = canonicalEventWritePlan(event, "inbox", inboxId);
      await input.commitInboxBundles([{ event, plan, blobs: [] }], {
        ...params.binding,
        actor: { principal: params.binding.actor.principal, executor: null },
      });
      projection.apply(event, plan);
      return true;
    }, params.binding);

    notifyRuntimeCollectWaiters(input.repoId, [params.parentTaskId, params.childTaskId]);
    ensureDetachedThreadWatcher(params.parentTaskId);
    return enqueued;
  };

  /** Called when any projection event lands on `task:<taskId>` (steer, report, child change). */
  const nudgeTask = (taskId: string): void => {
    const record = readTaskThreadRecord(input.rootDir, taskId);
    if (!record || record.status === "closed") return;
    ensureDetachedThreadWatcher(taskId);
  };

  /** Reconcile persisted `thread_waiting` / `converging` threads on daemon startup/recovery. */
  const reconcileStartup = async (overrideBinding?: RuntimeBinding | null): Promise<number> => {
    const records = listTaskThreadRecords(input.rootDir).filter(
      (entry) => entry.repoId === input.repoId && entry.status !== "closed",
    );
    let reconciled = 0;
    for (const record of records) {
      if (overrideBinding) bindingsByTask.set(record.taskId, overrideBinding);
      const projection = input.readProjection();
      const task = projection.read(record.taskId).snapshot.task;
      const lease = projection.currentLease(record.taskId, input.now());
      const activeChildrenCount = countActiveDirectChildren(projection, record.taskId);
      const action = evaluateTaskThreadStartupRecovery(record, {
        taskTerminalOrFrozen: !task || TERMINAL_OR_FROZEN_TASK_STATUSES.has(task.status),
        leaseHeld: lease !== null && lease.phase === "held",
        activeChildrenCount,
        now: input.now(),
      });
      if (action.kind === "noop") continue;
      reconciled += 1;
      if (action.kind === "close") {
        saveTaskThreadRecord(
          input.rootDir,
          transitionTaskThreadToClosed(record, { now: input.now(), reason: action.reason }),
        );
        continue;
      }
      if (action.kind === "release_lease_and_close") {
        saveTaskThreadRecord(
          input.rootDir,
          transitionTaskThreadToClosed(record, { now: input.now(), reason: action.reason }),
        );
        const binding = overrideBinding ?? (await resolveBinding(record.taskId));
        if (binding && lease && lease.phase === "held") {
          await input.releaseParentTaskLease(
            record.taskId,
            `Reconciled interrupted converging thread on startup (${action.reason}).`,
            binding,
          );
        }
        continue;
      }
      if (action.kind === "wake_converge") {
        const converging = saveTaskThreadRecord(
          input.rootDir,
          transitionTaskThreadToConverging(record, { now: input.now(), reason: action.reason }),
        );
        const binding = overrideBinding ?? (await resolveBinding(record.taskId));
        const attemptStartupConverge = async (): Promise<{
          readonly woken: boolean;
          readonly error: unknown | null;
        }> => {
          if (!binding) return { woken: false, error: null };
          try {
            const res = await pump.runSingleFlight(watcherKey(record.taskId), () =>
              input.wakeThreadForConvergence({
                record: converging,
                binding,
                convergenceReason: action.reason,
              }),
            );
            return { woken: res.woken, error: null };
          } catch (error) {
            return { woken: false, error };
          }
        };
        const startupAttempt = await attemptStartupConverge();
        if (startupAttempt.error !== null) console.error("[task-thread-startup-convergence]", startupAttempt.error);
        if (!startupAttempt.woken) {
          saveTaskThreadRecord(
            input.rootDir,
            transitionTaskThreadToClosed(converging, {
              now: input.now(),
              reason: `startup_${action.reason}:lease_released`,
            }),
          );
          if (binding && lease && lease.phase === "held") {
            await input.releaseParentTaskLease(
              record.taskId,
              `Expired thread_waiting (${action.reason}) reconciled on host restart.`,
              binding,
            );
          }
        }
        continue;
      }
      if (action.kind === "rearm") {
        if (action.waitConditionChanged) {
          saveTaskThreadRecord(input.rootDir, {
            ...record,
            waitCondition: action.waitCondition,
            updatedAt: input.now(),
          });
        }
        ensureDetachedThreadWatcher(record.taskId);
        continue;
      }
      ensureDetachedThreadWatcher(record.taskId);
    }
    return reconciled;
  };

  const inspectThread = (taskId: string): JsonObject | null => {
    const record = readTaskThreadRecord(input.rootDir, taskId);
    if (!record) return null;
    return record as unknown as JsonObject;
  };

  return {
    pump,
    hasActiveWatchers: () => pump.hasWatchers(),
    registerThreadTurnStarted,
    shouldPreserveLeaseAtSettlement,
    onThreadTurnSettled,
    notifyChildTaskSettled,
    nudgeTask,
    reconcileStartup,
    inspectThread,
    readThread: (taskId: string) => readTaskThreadRecord(input.rootDir, taskId),
    close: () => pump.closeAll(),
  };
}

export type TaskThreadRuntimeController = ReturnType<typeof createTaskThreadRuntimeController>;
