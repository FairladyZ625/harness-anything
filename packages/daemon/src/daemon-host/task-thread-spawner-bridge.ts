import { randomUUID } from "node:crypto";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import { buildTaskThreadConvergencePrompt, consumeQueuedSteersAfterTurn } from "./runtime-queued-steer.ts";
import { registerTaskThreadCommitObserver } from "./runtime-report-collect-action.ts";
import type { RuntimeSpawnerContext } from "./runtime-spawn-context.ts";
import type { RuntimeBinding } from "./runtime-spawn-types.ts";
import { createTaskThreadRuntimeController, type TaskThreadRuntimeController } from "./task-thread-runtime.ts";

export interface AttachedTaskThreadBridge {
  readonly controller: TaskThreadRuntimeController;
  readonly unregisterObserver: () => void;
}

/**
 * Attach the persistent task-thread wake controller to a local RepoCell spawner context.
 * Remote Edge spawners do not own canonical task-thread leases and return `undefined`.
 */
export function attachTaskThreadControllerToSpawner(
  context: RuntimeSpawnerContext,
  lifecycle: {
    readonly closeSignal: AbortSignal;
    readonly isClosing: () => boolean;
  },
): AttachedTaskThreadBridge | undefined {
  const { input } = context;
  if (input.remote || !input.store || !input.projection || !input.commitRuntimeInboxBundles) {
    return undefined;
  }
  const controller = createTaskThreadRuntimeController({
    repoId: input.repoId,
    rootDir: input.rootDir,
    closeSignal: lifecycle.closeSignal,
    isClosing: lifecycle.isClosing,
    now: input.now,
    readProjection: () => context.requiredRuntimeProjection(input),
    readStore: () => context.requiredRuntimeStore(input),
    hasActiveRuntimeForTask: (taskId) => {
      for (const entry of context.processes.values()) {
        if (entry.task?.taskId === taskId) return true;
      }
      return false;
    },
    commitInboxBundles: (bundles, binding) => Promise.resolve(input.commitRuntimeInboxBundles!(bundles, binding)),
    writeRuntime: (work, binding) => (input.writeRuntime ? input.writeRuntime(work, binding) : Promise.resolve(work())),
    wakeThreadFromInbox: async ({ record, binding }) => {
      const consumed = await consumeQueuedSteersAfterTurn(context, {
        taskId: record.taskId,
        previousDispatchId: record.lastDispatchId,
        previousRuntimeSessionId: record.lastRuntimeSessionId,
        previousKindId: record.lastKindId,
        previousProviderSessionId: record.persistentSessionId,
        previousAgentId: record.agentId,
        previousRole: record.role,
        previousInstanceId: record.instanceId,
        previousModel: record.model,
        previousPermissionMode: record.permissionMode,
        previousMcpPolicy: record.mcpPolicy,
        previousFinalText: record.lastTurnFinalText,
        includeTaskReports: true,
        threadMode: true,
        trackedConsecutiveFailures: record.consecutiveFailures,
        trackedFailureReasons: record.failureReasons,
        binding,
      });
      return { woken: consumed !== null };
    },
    wakeThreadForConvergence: async ({ record, binding, convergenceReason }) => {
      if (!input.authorizeRuntimeContinuation || !context.spawnQueuedSteerTurn) return { woken: false };
      const prompt = buildTaskThreadConvergencePrompt({
        taskId: record.taskId,
        reason: convergenceReason ?? "ttl_expired",
        previousTurnSummary: record.lastTurnFinalText,
      });
      const dispatchKey = `thread-converge:${record.rootDispatchId}:${randomUUID().slice(0, 12)}`;
      const payload: JsonObject = {
        taskId: record.taskId,
        prompt,
        dispatchKey,
        thread: true,
        threadConverging: true,
        ...(record.agentId ? { agentId: record.agentId } : {}),
        ...(!record.agentId && record.instanceId ? { runtimeInstanceId: record.instanceId } : {}),
        ...(record.model ? { model: record.model } : {}),
        ...(record.permissionMode ? { permissionMode: record.permissionMode } : {}),
        ...(record.mcpPolicy ? { mcpPolicy: record.mcpPolicy } : {}),
      };
      const {
        authorizationDecision: _staleAuth,
        executionPrincipal: _staleExec,
        ...restBinding
      } = binding as RuntimeBinding & { readonly executionPrincipal?: unknown };
      const daemonBinding: RuntimeBinding = {
        ...restBinding,
        actor: { principal: binding.actor.principal, executor: null },
      };
      const authorized = await input.authorizeRuntimeContinuation(
        payload,
        daemonBinding,
        `task-thread-converge:${record.taskId}:${dispatchKey}`,
      );
      if (!authorized?.authorizationDecision || authorized.authorizationDecision.outcome !== "allowed") {
        return { woken: false };
      }
      await context.spawnQueuedSteerTurn(payload, authorized, {
        recoveryRequested: true,
        handoffFromRuntimeSessionId: record.lastRuntimeSessionId,
      });
      return { woken: true };
    },
    releaseParentTaskLease: async (taskId, reason, binding) => {
      if (input.releaseParentTaskLease) {
        await input.releaseParentTaskLease(taskId, reason, binding);
      }
    },
    ...(input.localRecoveryBinding
      ? { resolveRecoveryBinding: () => input.localRecoveryBinding!().catch(() => null) }
      : {}),
  });
  (context as { taskThreads?: TaskThreadRuntimeController }).taskThreads = controller;
  const unregisterObserver = registerTaskThreadCommitObserver(input.repoId, (taskId) => controller.nudgeTask(taskId));
  return { controller, unregisterObserver };
}

export function registerSpawnedTaskThreadTurn(
  controller: TaskThreadRuntimeController | undefined,
  input: {
    readonly payload: JsonObject;
    readonly taskId: string | undefined;
    readonly agentId: string | null;
    readonly role: string | null;
    readonly instanceId: string;
    readonly model: string;
    readonly permissionMode: string | null;
    readonly mcpPolicy: string | null;
    readonly dispatchId: string;
    readonly runtimeSessionId: string;
    readonly kindId: string;
    readonly binding: RuntimeBinding;
  },
): void {
  if (!controller || !input.taskId) return;
  const existing = controller.readThread(input.taskId);
  if (input.payload.thread !== true && !(existing && existing.status !== "closed")) return;
  controller.registerThreadTurnStarted({
    taskId: input.taskId,
    agentId: input.agentId,
    role: input.role,
    instanceId: input.instanceId,
    model: input.model,
    permissionMode: input.permissionMode,
    mcpPolicy: input.mcpPolicy,
    dispatchId: input.dispatchId,
    runtimeSessionId: input.runtimeSessionId,
    kindId: input.kindId,
    ...(typeof input.payload.zeroActiveChildrenGraceTtlMs === "number"
      ? { zeroActiveChildrenGraceTtlMs: input.payload.zeroActiveChildrenGraceTtlMs }
      : {}),
    ...(typeof input.payload.maxIdleTtlMs === "number" ? { maxIdleTtlMs: input.payload.maxIdleTtlMs } : {}),
    ...(input.payload.threadConverging === true ? { converging: true } : {}),
    binding: input.binding,
  });
}

export function createTaskThreadSpawnerSurface(controller: TaskThreadRuntimeController | undefined) {
  return {
    shouldPreserveLeaseForThreadWaiting: (params: {
      readonly taskId: string;
      readonly dispatchId: string;
      readonly outcome: string;
      readonly hasRuling: boolean;
    }) => controller?.shouldPreserveLeaseAtSettlement(params) ?? false,
    reconcileTaskThreads: (binding?: RuntimeBinding | null) =>
      controller ? controller.reconcileStartup(binding) : Promise.resolve(0),
    inspectTaskThread: (taskId: string) => controller?.inspectThread(taskId) ?? null,
  };
}

export type RuntimeTaskClaimScope = { release?: () => Promise<void> };

export function releaseFailedTaskClaim<Args extends unknown[]>(
  spawn: (claim: RuntimeTaskClaimScope, ...args: Args) => Promise<JsonObject>,
): (...args: Args) => Promise<JsonObject> {
  return async (...args) => {
    const claim: RuntimeTaskClaimScope = {};
    try {
      return await spawn(claim, ...args);
    } catch (error) {
      try {
        await claim.release?.();
      } catch (releaseError) {
        throw new AggregateError([error, releaseError], "Runtime spawn and task claim release both failed.");
      }
      throw error;
    }
  };
}
