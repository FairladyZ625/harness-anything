/**
 * Task-scoped persistent Commander thread state machine & anti-zombie dual TTL policy.
 *
 * Models `thread_waiting` as a first-class state (releasing provider slots with `proven_stopped`
 * while preserving the parent task lease under bounded wait conditions):
 * - `zeroActiveChildrenGraceTtlMs`: grace window once active direct children drop to 0.
 * - `maxIdleTtlMs`: absolute idle ceiling in `thread_waiting` regardless of child activity.
 *
 * When either TTL expires (live or on daemon restart recovery), the thread transitions to
 * `converging` to wake a final convergence turn and release the parent task lease.
 */

export const TASK_THREAD_SCHEMA = "task-thread/v1" as const;

export const taskThreadStatuses = ["running", "thread_waiting", "converging", "closed"] as const;
export type TaskThreadStatus = (typeof taskThreadStatuses)[number];

export const taskThreadTtlReasons = ["zero_active_children_grace_expired", "max_idle_ttl_expired"] as const;
export type TaskThreadTtlReason = (typeof taskThreadTtlReasons)[number];

export const DEFAULT_ZERO_ACTIVE_CHILDREN_GRACE_TTL_MS = 120_000;
export const DEFAULT_MAX_IDLE_TTL_MS = 1_800_000;
export const MIN_TASK_THREAD_TTL_MS = 1;
export const MAX_TASK_THREAD_IDLE_TTL_MS = 86_400_000;

export interface TaskThreadWaitCondition {
  readonly waitingSince: string;
  readonly zeroActiveChildrenSince: string | null;
  readonly zeroActiveChildrenGraceTtlMs: number;
  readonly maxIdleTtlMs: number;
}

export interface TaskThreadRecord {
  readonly schema: typeof TASK_THREAD_SCHEMA;
  readonly taskId: string;
  readonly repoId: string;
  readonly inboxId: string;
  readonly status: TaskThreadStatus;
  readonly agentId: string | null;
  readonly role: string | null;
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly permissionMode: string | null;
  readonly mcpPolicy: string | null;
  readonly rootDispatchId: string;
  readonly activeDispatchId: string | null;
  readonly lastDispatchId: string;
  readonly lastRuntimeSessionId: string;
  readonly lastKindId: string | null;
  readonly persistentSessionId: string | null;
  readonly lastTurnFinalText: string | null;
  readonly targetNodeId: string | null;
  readonly waitCondition: TaskThreadWaitCondition | null;
  readonly zeroActiveChildrenGraceTtlMs: number;
  readonly maxIdleTtlMs: number;
  readonly consecutiveFailures: number;
  readonly failureReasons: readonly string[];
  readonly convergenceReason: TaskThreadTtlReason | null;
  readonly closedReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskThreadTtlInput {
  readonly zeroActiveChildrenGraceTtlMs?: number;
  readonly maxIdleTtlMs?: number;
}

export function normalizeTaskThreadTtls(input?: TaskThreadTtlInput): {
  readonly zeroActiveChildrenGraceTtlMs: number;
  readonly maxIdleTtlMs: number;
} {
  const maxIdleRaw = input?.maxIdleTtlMs ?? DEFAULT_MAX_IDLE_TTL_MS;
  if (!Number.isFinite(maxIdleRaw) || maxIdleRaw < MIN_TASK_THREAD_TTL_MS || maxIdleRaw > MAX_TASK_THREAD_IDLE_TTL_MS)
    throw new Error(
      `maxIdleTtlMs must be a finite number between ${String(MIN_TASK_THREAD_TTL_MS)} and ${String(MAX_TASK_THREAD_IDLE_TTL_MS)}.`,
    );
  const graceRaw = input?.zeroActiveChildrenGraceTtlMs ?? DEFAULT_ZERO_ACTIVE_CHILDREN_GRACE_TTL_MS;
  if (!Number.isFinite(graceRaw) || graceRaw < MIN_TASK_THREAD_TTL_MS || graceRaw > MAX_TASK_THREAD_IDLE_TTL_MS)
    throw new Error(
      `zeroActiveChildrenGraceTtlMs must be a finite number between ${String(MIN_TASK_THREAD_TTL_MS)} and ${String(MAX_TASK_THREAD_IDLE_TTL_MS)}.`,
    );
  const maxIdleTtlMs = Math.trunc(maxIdleRaw);
  const zeroActiveChildrenGraceTtlMs = Math.min(Math.trunc(graceRaw), maxIdleTtlMs);
  return { zeroActiveChildrenGraceTtlMs, maxIdleTtlMs };
}

export function createTaskThreadRecord(input: {
  readonly taskId: string;
  readonly repoId: string;
  readonly agentId: string | null;
  readonly role: string | null;
  readonly instanceId: string | null;
  readonly model: string | null;
  readonly permissionMode: string | null;
  readonly mcpPolicy: string | null;
  readonly dispatchId: string;
  readonly runtimeSessionId: string;
  readonly kindId: string | null;
  readonly persistentSessionId?: string | null;
  readonly targetNodeId?: string | null;
  readonly zeroActiveChildrenGraceTtlMs?: number;
  readonly maxIdleTtlMs?: number;
  readonly now: string;
}): TaskThreadRecord {
  const ttls = normalizeTaskThreadTtls({
    ...(input.zeroActiveChildrenGraceTtlMs !== undefined
      ? { zeroActiveChildrenGraceTtlMs: input.zeroActiveChildrenGraceTtlMs }
      : {}),
    ...(input.maxIdleTtlMs !== undefined ? { maxIdleTtlMs: input.maxIdleTtlMs } : {}),
  });
  return {
    schema: TASK_THREAD_SCHEMA,
    taskId: input.taskId,
    repoId: input.repoId,
    inboxId: `task:${input.taskId}`,
    status: "running",
    agentId: input.agentId,
    role: input.role,
    instanceId: input.instanceId,
    model: input.model,
    permissionMode: input.permissionMode,
    mcpPolicy: input.mcpPolicy,
    rootDispatchId: input.dispatchId,
    activeDispatchId: input.dispatchId,
    lastDispatchId: input.dispatchId,
    lastRuntimeSessionId: input.runtimeSessionId,
    lastKindId: input.kindId,
    persistentSessionId: input.persistentSessionId ?? null,
    lastTurnFinalText: null,
    targetNodeId: input.targetNodeId ?? null,
    waitCondition: null,
    zeroActiveChildrenGraceTtlMs: ttls.zeroActiveChildrenGraceTtlMs,
    maxIdleTtlMs: ttls.maxIdleTtlMs,
    consecutiveFailures: 0,
    failureReasons: [],
    convergenceReason: null,
    closedReason: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

export function transitionTaskThreadToWaiting(
  record: TaskThreadRecord,
  input: {
    readonly now: string;
    readonly activeChildrenCount: number;
    readonly lastDispatchId?: string;
    readonly lastRuntimeSessionId?: string;
    readonly lastKindId?: string | null;
    readonly persistentSessionId?: string | null;
    readonly lastTurnFinalText?: string | null;
    readonly turnSucceeded?: boolean;
    readonly failureReason?: string | null;
  },
): TaskThreadRecord {
  const succeeded = input.turnSucceeded !== false;
  const consecutiveFailures = succeeded ? 0 : record.consecutiveFailures + 1;
  const failureReasons = succeeded
    ? []
    : [...record.failureReasons, (input.failureReason ?? "turn_failed").slice(0, 240)].slice(-5);
  return {
    ...record,
    status: "thread_waiting",
    activeDispatchId: null,
    lastDispatchId: input.lastDispatchId ?? record.lastDispatchId,
    lastRuntimeSessionId: input.lastRuntimeSessionId ?? record.lastRuntimeSessionId,
    lastKindId: input.lastKindId !== undefined ? input.lastKindId : record.lastKindId,
    persistentSessionId:
      input.persistentSessionId !== undefined ? input.persistentSessionId : record.persistentSessionId,
    lastTurnFinalText: input.lastTurnFinalText !== undefined ? input.lastTurnFinalText : record.lastTurnFinalText,
    waitCondition: {
      waitingSince: input.now,
      zeroActiveChildrenSince: input.activeChildrenCount <= 0 ? input.now : null,
      zeroActiveChildrenGraceTtlMs: record.zeroActiveChildrenGraceTtlMs,
      maxIdleTtlMs: record.maxIdleTtlMs,
    },
    consecutiveFailures,
    failureReasons,
    updatedAt: input.now,
  };
}

export function transitionTaskThreadToRunning(
  record: TaskThreadRecord,
  input: {
    readonly now: string;
    readonly activeDispatchId: string;
    readonly runtimeSessionId: string;
    readonly kindId?: string | null;
    readonly agentId?: string | null;
    readonly instanceId?: string | null;
    readonly model?: string | null;
    readonly permissionMode?: string | null;
    readonly mcpPolicy?: string | null;
    readonly targetNodeId?: string | null;
    readonly converging?: boolean;
  },
): TaskThreadRecord {
  return {
    ...record,
    status: input.converging ? "converging" : "running",
    activeDispatchId: input.activeDispatchId,
    lastDispatchId: input.activeDispatchId,
    lastRuntimeSessionId: input.runtimeSessionId,
    lastKindId: input.kindId !== undefined ? input.kindId : record.lastKindId,
    agentId: input.agentId !== undefined ? input.agentId : record.agentId,
    instanceId: input.instanceId !== undefined ? input.instanceId : record.instanceId,
    model: input.model !== undefined ? input.model : record.model,
    permissionMode: input.permissionMode !== undefined ? input.permissionMode : record.permissionMode,
    mcpPolicy: input.mcpPolicy !== undefined ? input.mcpPolicy : record.mcpPolicy,
    targetNodeId: input.targetNodeId !== undefined ? input.targetNodeId : record.targetNodeId,
    waitCondition: null,
    updatedAt: input.now,
  };
}

export function transitionTaskThreadToConverging(
  record: TaskThreadRecord,
  input: { readonly now: string; readonly reason: TaskThreadTtlReason },
): TaskThreadRecord {
  return {
    ...record,
    status: "converging",
    waitCondition: null,
    convergenceReason: input.reason,
    updatedAt: input.now,
  };
}

export function transitionTaskThreadToClosed(
  record: TaskThreadRecord,
  input: { readonly now: string; readonly reason: string },
): TaskThreadRecord {
  return {
    ...record,
    status: "closed",
    activeDispatchId: null,
    waitCondition: null,
    closedReason: input.reason,
    updatedAt: input.now,
  };
}

export function nextTaskThreadTtlDeadlineMs(record: TaskThreadRecord): number | null {
  if (record.status !== "thread_waiting" || record.waitCondition === null) return null;
  const waitingSinceMs = Date.parse(record.waitCondition.waitingSince);
  if (!Number.isFinite(waitingSinceMs)) return null;
  const maxIdleDeadline = waitingSinceMs + record.waitCondition.maxIdleTtlMs;
  if (record.waitCondition.zeroActiveChildrenSince === null) return maxIdleDeadline;
  const zeroSinceMs = Date.parse(record.waitCondition.zeroActiveChildrenSince);
  if (!Number.isFinite(zeroSinceMs)) return maxIdleDeadline;
  return Math.min(maxIdleDeadline, zeroSinceMs + record.waitCondition.zeroActiveChildrenGraceTtlMs);
}

export type TaskThreadTtlVerdict =
  | { readonly kind: "not_waiting" }
  | {
      readonly kind: "wake_converge";
      readonly reason: TaskThreadTtlReason;
      readonly deadlineAt: string;
    }
  | {
      readonly kind: "wait";
      readonly nextWakeAtMs: number;
      readonly waitConditionChanged: boolean;
      readonly waitCondition: TaskThreadWaitCondition;
    };

/** Evaluate bounded dual-TTL wait conditions for a `thread_waiting` persistent Commander thread. */
export function evaluateTaskThreadWaitingTtl(
  record: TaskThreadRecord,
  input: { readonly activeChildrenCount: number; readonly now: string },
): TaskThreadTtlVerdict {
  if (record.status !== "thread_waiting" || record.waitCondition === null) return { kind: "not_waiting" };
  const nowMs = Date.parse(input.now);
  const waitingSinceMs = Date.parse(record.waitCondition.waitingSince);
  if (!Number.isFinite(nowMs) || !Number.isFinite(waitingSinceMs)) {
    return { kind: "wake_converge", reason: "max_idle_ttl_expired", deadlineAt: input.now };
  }
  const maxIdleDeadlineMs = waitingSinceMs + record.waitCondition.maxIdleTtlMs;
  if (nowMs >= maxIdleDeadlineMs) {
    return {
      kind: "wake_converge",
      reason: "max_idle_ttl_expired",
      deadlineAt: new Date(maxIdleDeadlineMs).toISOString(),
    };
  }
  let zeroActiveChildrenSince = record.waitCondition.zeroActiveChildrenSince;
  let waitConditionChanged = false;
  if (input.activeChildrenCount <= 0) {
    if (zeroActiveChildrenSince === null) {
      zeroActiveChildrenSince = input.now;
      waitConditionChanged = true;
    }
    const zeroSinceMs = Date.parse(zeroActiveChildrenSince);
    const graceDeadlineMs = Number.isFinite(zeroSinceMs)
      ? zeroSinceMs + record.waitCondition.zeroActiveChildrenGraceTtlMs
      : nowMs;
    if (nowMs >= graceDeadlineMs) {
      return {
        kind: "wake_converge",
        reason: "zero_active_children_grace_expired",
        deadlineAt: new Date(graceDeadlineMs).toISOString(),
      };
    }
    const updated: TaskThreadWaitCondition = {
      ...record.waitCondition,
      zeroActiveChildrenSince,
    };
    return {
      kind: "wait",
      nextWakeAtMs: Math.min(maxIdleDeadlineMs, graceDeadlineMs),
      waitConditionChanged,
      waitCondition: updated,
    };
  }
  if (zeroActiveChildrenSince !== null) {
    waitConditionChanged = true;
  }
  const updated: TaskThreadWaitCondition = {
    ...record.waitCondition,
    zeroActiveChildrenSince: null,
  };
  return {
    kind: "wait",
    nextWakeAtMs: maxIdleDeadlineMs,
    waitConditionChanged,
    waitCondition: updated,
  };
}

export type TaskThreadStartupRecoveryAction =
  | { readonly kind: "noop" }
  | { readonly kind: "close"; readonly reason: string }
  | { readonly kind: "release_lease_and_close"; readonly reason: string }
  | { readonly kind: "wake_converge"; readonly reason: TaskThreadTtlReason; readonly deadlineAt: string }
  | {
      readonly kind: "rearm";
      readonly nextWakeAtMs: number;
      readonly waitConditionChanged: boolean;
      readonly waitCondition: TaskThreadWaitCondition;
    }
  | { readonly kind: "rearm_running" };

/** Determine host-restart reconciliation for a persisted task thread record. */
export function evaluateTaskThreadStartupRecovery(
  record: TaskThreadRecord,
  input: {
    readonly taskTerminalOrFrozen: boolean;
    readonly leaseHeld: boolean;
    readonly activeChildrenCount: number;
    readonly now: string;
  },
): TaskThreadStartupRecoveryAction {
  if (record.status === "closed") return { kind: "noop" };
  if (input.taskTerminalOrFrozen) return { kind: "close", reason: "task_terminal_or_frozen" };
  if (!input.leaseHeld) return { kind: "close", reason: "lease_not_held" };
  if (record.status === "converging") {
    return { kind: "release_lease_and_close", reason: "converging_interrupted_on_restart" };
  }
  if (record.status === "running") return { kind: "rearm_running" };
  const ttl = evaluateTaskThreadWaitingTtl(record, {
    activeChildrenCount: input.activeChildrenCount,
    now: input.now,
  });
  if (ttl.kind === "wake_converge") return ttl;
  if (ttl.kind === "wait") {
    return {
      kind: "rearm",
      nextWakeAtMs: ttl.nextWakeAtMs,
      waitConditionChanged: ttl.waitConditionChanged,
      waitCondition: ttl.waitCondition,
    };
  }
  return { kind: "close", reason: "invalid_wait_condition" };
}

export function isValidTaskThreadRecord(value: unknown): value is TaskThreadRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schema === TASK_THREAD_SCHEMA &&
    typeof record.taskId === "string" &&
    record.taskId.length > 0 &&
    typeof record.repoId === "string" &&
    record.repoId.length > 0 &&
    typeof record.inboxId === "string" &&
    record.inboxId === `task:${record.taskId}` &&
    typeof record.status === "string" &&
    (taskThreadStatuses as readonly string[]).includes(record.status) &&
    typeof record.rootDispatchId === "string" &&
    typeof record.lastDispatchId === "string" &&
    typeof record.lastRuntimeSessionId === "string" &&
    typeof record.zeroActiveChildrenGraceTtlMs === "number" &&
    Number.isFinite(record.zeroActiveChildrenGraceTtlMs) &&
    record.zeroActiveChildrenGraceTtlMs >= MIN_TASK_THREAD_TTL_MS &&
    typeof record.maxIdleTtlMs === "number" &&
    Number.isFinite(record.maxIdleTtlMs) &&
    record.maxIdleTtlMs >= MIN_TASK_THREAD_TTL_MS &&
    typeof record.createdAt === "string" &&
    typeof record.updatedAt === "string"
  );
}
