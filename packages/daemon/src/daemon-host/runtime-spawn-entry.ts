import type { GitHistoryPort } from "@harness-anything/application/internal/queries/file-trace-read.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RuntimeBinding, RuntimeSpawnerInput } from "./runtime-spawn-types.ts";
import type { SpawnAttemptOptions } from "./runtime-spawner.ts";
import type { RuntimeHandoffCheckpoint } from "./runtime-handoff-store.ts";
import type { TaskWorktreeCheckout } from "./task-worktree.ts";
import { collectRuntimeWorkspaceProgress, type RuntimeWorkspaceProgress } from "./runtime-continuation-context.ts";
import { prepareRuntimeCausalGitHistory } from "./repo-cell-trace-view.ts";
import { readDispatchStream } from "./dispatch-stream.ts";
import { requiredRuntimeProjection, requiredRuntimeStore } from "./runtime-spawn-process.ts";
import { runtimeSpawnReceipt } from "../runtime-engine/runtime-spawn-receipt.ts";
import { requireCurrentTaskProjection } from "./projection-readiness.ts";
import { reviewerPinnedCommit } from "./review-dispatch-admission.ts";
import { admitTaskDispatch } from "./task-dispatch-recovery.ts";
import {
  readOnlyAttachDispatch,
  prepareDispatchWorktree,
  preflightRuntimeSelection,
  projectedWorktreeBinding,
  resolveDispatchCwd,
  dispatchTaskPackageRoot,
  managedRootsForTrustedCwd,
} from "./runtime-resume-admission.ts";

/** Host preparation and admission for direct dispatch, continuation and native handoff. */
export function runtimeSpawnEntry(
  input: RuntimeSpawnerInput,
  spawnAttempt: (payload: JsonObject, binding: RuntimeBinding, options: SpawnAttemptOptions) => Promise<JsonObject>,
) {
  return {
    /** Host-only snapshot preparation; callers complete this before enqueueing admission. */
    prepareProgress: async (payload: JsonObject, worktree: TaskWorktreeCheckout | null) => {
      const resumedStream =
          typeof payload.dispatchId === "string" ? readDispatchStream(input.rootDir, payload.dispatchId) : null,
        inherited = resumedStream?.header.cwd,
        taskId = typeof payload.taskId === "string" ? payload.taskId : (resumedStream?.header.taskId ?? null),
        packageRoot = dispatchTaskPackageRoot(input, taskId, null),
        inheritedManagedRoots = managedRootsForTrustedCwd(input.rootDir, resumedStream?.header.trustedManagedCwd),
        { cwd } = resolveDispatchCwd(input.rootDir, payload, inherited, worktree, packageRoot, inheritedManagedRoots);
      return collectRuntimeWorkspaceProgress(cwd);
    },
    /** Checks a task dispatch's worktree out and prepares it; runs before the dispatch is queued for writing. */
    prepareWorktree: async (payload: JsonObject, reviewedCommit?: string | null) => {
      // Explicit-instance and declared-Agent model failures must surface before checkout/setup
      await preflightRuntimeSelection(input, payload);
      const taskId = payload.role === "reviewer" && typeof payload.taskId === "string" ? payload.taskId : null,
        pinnedCommit =
          taskId !== null && !input.remote
            ? reviewedCommit !== undefined
              ? reviewedCommit
              : reviewerPinnedCommit(
                  payload,
                  requireCurrentTaskProjection(requiredRuntimeProjection(input), taskId, "runtime.run").snapshot,
                )
            : undefined;
      return prepareDispatchWorktree(
        input,
        payload,
        readOnlyAttachDispatch(input, payload) ? () => null : projectedWorktreeBinding(input),
        pinnedCommit,
      );
    },
    /** Pre-collects reverse-trace Git history asynchronously before the dispatch enters the write slot. */
    prepareCausalGitHistory: (payload: JsonObject) =>
      prepareRuntimeCausalGitHistory({
        rootDir: input.rootDir,
        payload,
        projection: input.projection,
        remote: input.remote,
        runGitHistoryAsync: input.runGitHistoryAsync,
      }),
    spawnHandoff: (
      checkpoint: RuntimeHandoffCheckpoint,
      payload: JsonObject,
      binding: RuntimeBinding,
      worktree: TaskWorktreeCheckout | null = null,
      rollout?: Uint8Array,
      causalGitHistory?: GitHistoryPort | null,
    ) =>
      spawnAttempt(payload, binding, {
        preparedWorktree: worktree,
        handoff: checkpoint,
        handoffRollout: rollout,
        causalGitHistory,
      }),
    spawn: (
      payload: JsonObject,
      binding: RuntimeBinding,
      worktree: TaskWorktreeCheckout | null = null,
      recoveryRequested = false,
      options?: { readonly trustedDecisionReview?: boolean; readonly causalGitHistory?: GitHistoryPort | null },
    ) =>
      spawnAttempt(payload, binding, {
        preparedWorktree: worktree,
        recoveryRequested,
        trustedManagedCwd: options?.trustedDecisionReview === true ? "decision-package" : undefined,
        causalGitHistory: options?.causalGitHistory,
      }),
    /** The direct RepoCell runtime.run route owns admission and reuses its task projection read. */
    spawnTask: async (
      payload: JsonObject,
      binding: RuntimeBinding,
      worktree: TaskWorktreeCheckout | null = null,
      admissionProjection: ReturnType<typeof requiredRuntimeProjection>,
      workspaceProgress?: RuntimeWorkspaceProgress,
      causalGitHistory?: GitHistoryPort | null,
    ) => {
      const admitted = admitTaskDispatch({
        repoId: input.repoId,
        rootDir: input.rootDir,
        projection: admissionProjection,
        payload,
      });
      if (admitted.kind === "replay")
        return {
          ...runtimeSpawnReceipt(
            admitted.event,
            requiredRuntimeStore(input).publication(admitted.event),
            admitted.event.payload.runtimeSessionId,
            admitted.event.payload.dispatchId,
          ),
          recovery: admitted.recovery,
        } as unknown as JsonObject;
      return spawnAttempt(admitted.payload, binding, {
        recovery: admitted.recovery,
        preparedWorktree: worktree,
        admissionTaskRead: admitted.taskRead,
        workspaceProgress,
        causalGitHistory,
        recoveryRequested: admitted.recovery !== null,
      });
    },
  };
}
