import { reviewDispatchDiagnostic } from "@harness-anything/application/internal/queries/review-dispatch-failure-read.ts";
import { consumeKnownError, type DaemonRepoMode } from "@harness-anything/kernel";
import type { TaskReviewDispatchFailureV1 } from "@harness-anything/kernel";
import { readFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { hostCodedError } from "./daemon-host-errors.ts";
import type { DaemonHostApiContext } from "./daemon-host-context.ts";
import type { DaemonHostOpenInput } from "./daemon-host-types.ts";
import { resolveBoundAccessToken } from "./daemon-host-binding.ts";
import { openDaemonEdgeAutoUpgradeService } from "./edge-auto-upgrade.ts";
import type { FleetTlsCenter } from "./fleet/center.ts";
import { forwardingIntentForAction } from "./fleet/forwarding-intent.ts";
import { forward, resolveRuntimeLocation, type RuntimeForwardingRequest } from "./fleet/forwarding-port.ts";
import {
  createBackgroundAutoDispatchSessionGuard,
  isUnconfiguredRemoteEdgeErrorCode,
  openNodeAutoDispatchLoop,
  parseNodeAutoDispatchSnapshot,
  type NodeAutoDispatchCandidate,
} from "./node-auto-dispatch.ts";
import {
  openNodeAutoClaimLoop,
  parseNodeAutoClaimSnapshot,
  type NodeAutoClaimCandidate,
  type NodeAutoClaimDiagnosticRow,
  type NodeAutoClaimSnapshot,
} from "./node-auto-claim.ts";
import { readNodeAutoClaimPolicy, recordNodeAutoClaimDiagnostic } from "./node-auto-claim-config.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { RepoCell, RepoCellBinding } from "./repo-cell.ts";
import { runtimeErrorCode, runtimeErrorMessage, runtimeSpawnError } from "../runtime-engine/runtime-spawn-errors.ts";
import { centerReviewFailurePrefix } from "./task-review-dispatch.ts";

// Background loops that let an edge node consume center work without a request in flight:
// node auto-claim, node auto-dispatch, center-review fallback, and edge auto-upgrade. Extracted
// from daemon-host-open.ts so host composition keeps only wiring while these loops own their
// candidate reads, spawn/receipt handling, and review-dispatch failure bookkeeping.
export interface DaemonHostEdgeLoopsContext {
  readonly input: DaemonHostOpenInput;
  readonly now: () => string;
  readonly closeSignal: AbortSignal;
  readonly cells: ReadonlyMap<string, RepoCell>;
  readonly edgeRuntimeOwners: ReadonlyMap<string, { readonly activeRuntimeCount: () => number }>;
  readonly binding: DaemonHostApiContext["binding"];
  readonly oidc: DaemonHostApiContext["oidc"];
  readonly forwardRuntime: (request: RuntimeForwardingRequest) => Promise<JsonObject | null>;
  readonly onAutoClaimTrigger: (
    reason: string,
    releasedTask?: { readonly repoId: string; readonly taskId: string },
  ) => void;
  readonly fleetCenter: () => FleetTlsCenter | null;
}

export function openDaemonHostEdgeLoops(ctx: DaemonHostEdgeLoopsContext) {
  type AutoClaimRepo = {
    readonly repoId: string;
    readonly rootDir: string;
    readonly mode: DaemonRepoMode;
    readonly cell: RepoCell;
  };
  const autoDispatchSessionGuard = createBackgroundAutoDispatchSessionGuard({
    readPersonalAccessToken: async (rootDir) =>
      resolveBoundAccessToken(await ctx.oidc.bind({ transportKind: "unix-socket" }, rootDir)),
    errorCode: (error) => runtimeErrorCode(error),
  });
  const autoClaimSnapshots = new Map<string, NodeAutoClaimSnapshot>();
  const autoClaimRepos = (): AutoClaimRepo[] =>
    [...ctx.cells.entries()]
      .map(([repoId, cell]) => ({ repoId, rootDir: cell.status().rootDir, mode: cell.status().mode, cell }))
      .filter((repo): repo is AutoClaimRepo => repo.mode === "remote-edge");
  const bindAutoClaimRepo = async (repo: AutoClaimRepo): Promise<RepoCellBinding> => {
    const { nodeId } = resolveRuntimeLocation(ctx.input.userRoot, repo.repoId),
      bound = {
        ...(await ctx.binding(repo.rootDir, { transportKind: "unix-socket" })),
        source: { kind: "node", nodeId } as const,
      };
    await repo.cell.readNodeAutoClaimAssignments(bound);
    return bound;
  };
  const autoClaimBinding = async (repo: AutoClaimRepo): Promise<RepoCellBinding | null> => {
    if (repo.mode !== "remote-edge" || !readFleetEdgeConfig(ctx.input.userRoot, repo.repoId)) return null;
    const [binding] = await autoDispatchSessionGuard
      .readIfAuthenticated(repo, async () => [await bindAutoClaimRepo(repo)])
      .then(
        (items) => items,
        (error: unknown) => {
          if (ctx.closeSignal.aborted || !isUnconfiguredRemoteEdgeErrorCode(runtimeErrorCode(error))) throw error;
          return [];
        },
      );
    return binding ?? null;
  };
  const readAutoClaimSnapshot = async (repo: AutoClaimRepo): Promise<NodeAutoClaimSnapshot> => {
    if (repo.mode !== "remote-edge" || !readFleetEdgeConfig(ctx.input.userRoot, repo.repoId))
      return { candidates: [], activeTaskIds: [] };
    try {
      const [snapshot] = await autoDispatchSessionGuard.readIfAuthenticated(repo, async () => {
        await bindAutoClaimRepo(repo);
        const result = await ctx.forwardRuntime({
          repoId: repo.repoId,
          method: "repo.tasks.autoClaimCandidates",
          action: {},
          auth: { transportKind: "unix-socket" },
        });
        if (!result) throw hostCodedError("fleet_edge_config_invalid", `Remote-edge ${repo.repoId} is unavailable.`);
        return [parseNodeAutoClaimSnapshot(result)];
      });
      return snapshot ?? { candidates: [], activeTaskIds: [] };
    } catch (error) {
      if (ctx.closeSignal.aborted) throw error;
      if (isUnconfiguredRemoteEdgeErrorCode(runtimeErrorCode(error))) return { candidates: [], activeTaskIds: [] };
      throw error;
    }
  };
  const autoClaimLoop = openNodeAutoClaimLoop<AutoClaimRepo, NodeAutoClaimCandidate>({
    userRoot: ctx.input.userRoot,
    now: ctx.now,
    signal: ctx.closeSignal,
    repos: autoClaimRepos,
    repoIdOf: (repo) => repo.repoId,
    ownerPersonIdFor: async (repo) => (await autoClaimBinding(repo))?.actor.principal.personId ?? null,
    candidates: async (repo) => {
      return (autoClaimSnapshots.get(repo.repoId) ?? (await readAutoClaimSnapshot(repo))).candidates;
    },
    taskIdOf: (candidate) => candidate.taskId,
    assignmentOf: async (candidate) => {
      return candidate.autoAssignment;
    },
    activeTaskKeys: async () => {
      autoClaimSnapshots.clear();
      if (!readNodeAutoClaimPolicy(ctx.input.userRoot).policy.enabled) return [];
      const active = new Set<string>();
      for (const repo of autoClaimRepos()) {
        const snapshot = await readAutoClaimSnapshot(repo);
        autoClaimSnapshots.set(repo.repoId, snapshot);
        for (const taskId of snapshot.activeTaskIds) active.add(`${repo.repoId}:${taskId}`);
      }
      return [...active];
    },
    agentIds: (_repo, policy) => policy.allowedAgentIds,
    claimAndRun: async (repo, candidate, agentId, dispatchKey, signal) => {
      const binding = await autoClaimBinding(repo);
      if (!binding) throw new Error("authentication_required: node identity is unavailable");
      if (signal.aborted) throw new Error("node auto-claim was cancelled");
      const spawnAction = { agentId, taskId: candidate.taskId, dispatchKey },
        receipt = await ctx.forwardRuntime({
          repoId: repo.repoId,
          method: "repo.agentRuntime.spawn",
          action: spawnAction,
          auth: { transportKind: "unix-socket", connectionSignal: signal },
        });
      if (!receipt) throw new Error("node auto-claim runtime is unavailable");
      const runtimeSessionId = typeof receipt.runtimeSessionId === "string" ? receipt.runtimeSessionId : null;
      if (!runtimeSessionId) throw new Error("runtime spawn did not return a runtimeSessionId");
      const awaited = await ctx.forwardRuntime({
        repoId: repo.repoId,
        method: "repo.agentRuntime.sessions.await",
        action: { runtimeSessionIds: [runtimeSessionId], mode: "all" },
        auth: { transportKind: "unix-socket", connectionSignal: signal },
      });
      if (!awaited) throw new Error("node auto-claim runtime is unavailable while awaiting completion");
    },
    onDiagnostic: (row: NodeAutoClaimDiagnosticRow) => {
      recordNodeAutoClaimDiagnostic(ctx.input.userRoot, {
        repoId: row.repoId,
        taskId: row.taskId,
        reason: row.reason,
        observedAt: row.observedAt,
        ...(row.assignedByPersonId ? { assignedByPersonId: row.assignedByPersonId } : {}),
        ...(row.agentId ? { agentId: row.agentId } : {}),
      });
    },
    pauseReason: () => edgeAutoUpgradeService.loop.isAutoClaimPaused(),
  });
  const edgeAutoUpgradeService = openDaemonEdgeAutoUpgradeService({
    userRoot: ctx.input.userRoot,
    daemonId: ctx.input.daemonId,
    now: ctx.now,
    edgeRuntimeOwners: ctx.edgeRuntimeOwners,
    remoteEdgeRoots: () => autoClaimRepos().map((repo) => repo.rootDir),
    autoClaimInFlightCount: () => autoClaimLoop.inFlightCount(),
    onAutoClaimResume: () => void autoClaimLoop.trigger("edge-auto-upgrade-resumed").catch(consumeKnownError),
  });
  const readAutoDispatchCandidates = async (
    repo: AutoClaimRepo,
    signal: AbortSignal,
  ): Promise<readonly NodeAutoDispatchCandidate[]> => {
    try {
      if (!readFleetEdgeConfig(ctx.input.userRoot, repo.repoId)) return [];
      return await autoDispatchSessionGuard.readIfAuthenticated(repo, async () => {
        const result = await ctx.forwardRuntime({
          repoId: repo.repoId,
          method: "repo.tasks.autoDispatchCandidates",
          action: {},
          auth: { transportKind: "unix-socket", connectionSignal: signal },
        });
        if (!result) throw hostCodedError("fleet_edge_config_invalid", `Remote-edge ${repo.repoId} is unavailable.`);
        return parseNodeAutoDispatchSnapshot(result).candidates;
      });
    } catch (error) {
      if (signal.aborted || ctx.closeSignal.aborted) throw error;
      if (isUnconfiguredRemoteEdgeErrorCode(runtimeErrorCode(error))) return [];
      throw error;
    }
  };
  const autoDispatchLoop = openNodeAutoDispatchLoop({
    signal: ctx.closeSignal,
    read: async (signal) =>
      (await Promise.all(autoClaimRepos().map((repo) => readAutoDispatchCandidates(repo, signal)))).flat(),
    spawn: async (candidate, signal) => {
      const repo = autoClaimRepos().find((value) => value.repoId === candidate.repoId);
      if (!repo) throw new Error(`required node repository for ${candidate.taskId} is unavailable`);
      const spawn = (payload: JsonObject) =>
        ctx.forwardRuntime({
          repoId: repo.repoId,
          method: "repo.agentRuntime.spawn",
          action: payload,
          auth: { transportKind: "unix-socket", connectionSignal: signal },
          requiredNodeId: candidate.requiredNodeId,
        });
      let receipt: JsonObject;
      try {
        receipt = (await spawn(candidate.payload)) ?? {};
      } catch (error) {
        if (!candidate.fallbackPayload || runtimeErrorCode(error) !== "runtime_resume_failed") throw error;
        consumeKnownError(error);
        receipt = (await spawn(candidate.fallbackPayload)) ?? {};
      }
      if (receipt.code === "runtime_resume_failed" && candidate.fallbackPayload)
        receipt = (await spawn(candidate.fallbackPayload)) ?? {};
      const runtimeSessionId = typeof receipt.runtimeSessionId === "string" ? receipt.runtimeSessionId : null;
      if (!runtimeSessionId || !["applied", "no_changes"].includes(String(receipt.outcome)))
        throw runtimeSpawnError(
          typeof receipt.code === "string" ? receipt.code : "node_auto_dispatch_failed",
          `Node ${candidate.requiredNodeId} runtime spawn did not start ${candidate.dispatchKey}: ` +
            String(receipt.rejectionExplanation ?? receipt.summary ?? receipt.code ?? receipt.outcome),
        );
      return {
        completion: ctx
          .forwardRuntime({
            repoId: repo.repoId,
            method: "repo.agentRuntime.sessions.await",
            action: { runtimeSessionIds: [runtimeSessionId], mode: "all" },
            auth: { transportKind: "unix-socket", connectionSignal: signal },
            requiredNodeId: candidate.requiredNodeId,
          })
          .then((result) => {
            if (!result) throw new Error(`auto-dispatch node ${candidate.requiredNodeId} is unavailable`);
          }),
      };
    },
    onFailure: async (candidate, error, signal) => {
      if (signal.aborted || ctx.closeSignal.aborted) return "continue" as const;
      if (autoDispatchSessionGuard.observeFailure(candidate.repoId, error)) return "continue" as const;
      if (runtimeErrorCode(error) === "review_cut_superseded") {
        queueMicrotask(() => ctx.onAutoClaimTrigger("review-cut-superseded"));
        return "continue" as const;
      }
      if (candidate.kind !== "review") return;
      const failure = {
        executionId: candidate.executionId,
        dispatchKey: candidate.dispatchKey,
        ...reviewDispatchDiagnostic({
          code: runtimeErrorCode(error),
          message: `Node ${candidate.requiredNodeId}: ${runtimeErrorMessage(error)}`,
        }),
        failedAt: ctx.now(),
      };
      try {
        await writeNodeReviewDispatchFailure(candidate, failure, signal);
        triggerCenterReviewFallback("edge-review-dispatch-failed");
      } catch (publicationError) {
        if (signal.aborted || ctx.closeSignal.aborted) throw publicationError;
        throw runtimeSpawnError(
          failure.code,
          `review dispatch failed: ${failure.code}; ${failure.message} ` +
            `Recording the failure also failed: ${runtimeErrorCode(publicationError) ?? "review_dispatch_state_rejected"}; ${runtimeErrorMessage(publicationError)}`,
        );
      }
    },
    onSuccess: async (candidate, signal) => {
      if (signal.aborted || ctx.closeSignal.aborted) return;
      if (candidate.kind === "review") await writeNodeReviewDispatchFailure(candidate, null, signal);
    },
  });
  async function writeNodeReviewDispatchFailure(
    candidate: NodeAutoDispatchCandidate,
    failure: TaskReviewDispatchFailureV1 | null,
    signal?: AbortSignal,
  ): Promise<void> {
    const repo = autoClaimRepos().find((value) => value.repoId === candidate.repoId);
    if (!repo) throw new Error(`auto-dispatch repository ${candidate.repoId} is unavailable`);
    const action = {
        kind: "task-amend",
        taskId: candidate.taskId,
        patches: [{ field: "reviewDispatchFailure", value: JSON.stringify(failure) }],
      },
      receipt = await forward({
        userRoot: ctx.input.userRoot,
        repoId: repo.repoId,
        intent: forwardingIntentForAction("repo.task.run", action, {
          requiredNodeId: candidate.requiredNodeId,
        }),
        auth: { transportKind: "unix-socket" },
        oidc: ctx.oidc,
        signal: signal ? AbortSignal.any([signal, ctx.closeSignal]) : ctx.closeSignal,
        runRuntime: async () => {
          throw new Error("Review-dispatch state must use the repository command intent.");
        },
      });
    if (!receipt) throw new Error(`auto-dispatch node ${candidate.requiredNodeId} is unavailable`);
    if (!["applied", "no_changes"].includes(String(receipt.outcome)))
      throw Object.assign(new Error(`The center rejected review-dispatch state for task ${candidate.taskId}.`), {
        code: typeof receipt.code === "string" ? receipt.code : "review_dispatch_state_rejected",
      });
  }
  const centerReviewTarget = (candidate: NodeAutoDispatchCandidate) => {
    const cell = ctx.cells.get(candidate.repoId);
    if (!cell || !ctx.fleetCenter())
      throw hostCodedError(
        "execution_scope_mismatch",
        `Center review repository for ${candidate.taskId} is unavailable.`,
      );
    return cell;
  };
  const centerReviewLoop = openNodeAutoDispatchLoop({
    signal: ctx.closeSignal,
    read: async (signal) => {
      const center = ctx.fleetCenter();
      if (!center) return [];
      const candidates = (
        await Promise.all(
          [...ctx.cells.values()].map((cell) =>
            cell.status().mode === "local"
              ? (cell.readNodeAutoDispatchCandidates?.({ kind: "center-review-fallback" }, signal) ?? [])
              : [],
          ),
        )
      ).flat();
      const online = new Map<string, boolean>();
      return candidates.filter((candidate) => {
        if (candidate.edgeDispatchFailed) return true;
        const nodeId = candidate.requiredNodeId;
        if (!online.has(nodeId)) {
          const inspected = center.inspectNode(nodeId);
          online.set(nodeId, inspected.replicationOnline ?? inspected.online);
        }
        return online.get(nodeId) === false;
      });
    },
    spawn: async (candidate, signal) => {
      const cell = centerReviewTarget(candidate),
        binding = await ctx.binding(cell.status().rootDir, { transportKind: "unix-socket" }, null, candidate.repoId);
      signal.throwIfAborted();
      const inspected = ctx.fleetCenter()?.inspectNode(candidate.requiredNodeId);
      if (!candidate.edgeDispatchFailed && (inspected?.replicationOnline ?? inspected?.online) !== false)
        throw hostCodedError("execution_scope_mismatch", "The implementation node became available before fallback.");
      const receipt = await cell.spawnCenterReview(candidate.payload, binding),
        runtimeSessionId = typeof receipt.runtimeSessionId === "string" ? receipt.runtimeSessionId : null;
      if (!runtimeSessionId || !["applied", "no_changes"].includes(String(receipt.outcome)))
        throw runtimeSpawnError(
          typeof receipt.code === "string" ? receipt.code : "center_review_dispatch_failed",
          `Center reviewer did not start ${candidate.dispatchKey}: ` +
            String(receipt.rejectionExplanation ?? receipt.summary ?? receipt.code ?? receipt.outcome),
        );
    },
    onFailure: async (candidate, error, signal) => {
      const errorCode = runtimeErrorCode(error);
      if (
        signal.aborted ||
        ctx.closeSignal.aborted ||
        errorCode === "execution_scope_mismatch" ||
        errorCode === "review_cut_superseded"
      ) {
        if (!signal.aborted && !ctx.closeSignal.aborted && errorCode === "review_cut_superseded")
          triggerCenterReviewFallback("review-cut-superseded");
        return "continue" as const;
      }
      const failure = {
        executionId: candidate.executionId,
        dispatchKey: candidate.dispatchKey,
        ...reviewDispatchDiagnostic({
          code: runtimeErrorCode(error),
          message: `${centerReviewFailurePrefix} ${runtimeErrorMessage(error)}`,
        }),
        failedAt: ctx.now(),
      };
      await writeCenterReviewDispatchFailure(candidate, failure);
      return "continue" as const;
    },
    onSuccess: async (candidate) => {
      if (ctx.closeSignal.aborted) return;
      if (candidate.edgeDispatchFailed) await writeCenterReviewDispatchFailure(candidate, null);
    },
  });
  async function writeCenterReviewDispatchFailure(
    candidate: NodeAutoDispatchCandidate,
    failure: TaskReviewDispatchFailureV1 | null,
  ): Promise<void> {
    const cell = centerReviewTarget(candidate),
      binding = await ctx.binding(cell.status().rootDir, { transportKind: "unix-socket" }, null, candidate.repoId),
      receipt = await cell.recordReviewDispatchFailure(candidate.taskId, failure, binding);
    if (!["applied", "no_changes"].includes(String(receipt.outcome)))
      throw hostCodedError(
        typeof receipt.code === "string" ? receipt.code : "review_dispatch_state_rejected",
        `The Center rejected review-dispatch state for task ${candidate.taskId}.`,
      );
  }

  function triggerCenterReviewFallback(reason: string): void {
    if (!ctx.fleetCenter() || ctx.closeSignal.aborted) return;
    void centerReviewLoop.trigger(reason).catch((error: unknown) => {
      process.emitWarning(error instanceof Error ? error : new Error(String(error)), {
        code: "CENTER_REVIEW_FALLBACK_SCAN_FAILED",
      });
    });
  }

  return {
    autoClaimLoop,
    autoDispatchLoop,
    centerReviewLoop,
    edgeAutoUpgradeService,
    autoDispatchSessionGuard,
    triggerCenterReviewFallback,
  };
}
