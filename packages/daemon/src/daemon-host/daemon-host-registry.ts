import { ledgerRepoMode } from "./fleet-center-config.ts";
import { existsSync } from "node:fs";
import { observeDaemonOperation } from "./daemon-operation.ts";
import { centerMovedError, enforceRepoStorageBackend, resolveRequiredStorageBackend } from "@harness-anything/storage";
import {
  consumeKnownError,
  readDaemonRegistry,
  disableDaemonRepo,
  type DaemonRepoMode,
} from "@harness-anything/kernel";
import { hostCodedError, revokedAttachError } from "./daemon-host-errors.ts";
import { canonicalRoot, workspaceId } from "./protocol/daemon-protocol.contract.ts";
import type { RepoCell } from "./repo-cell-types.ts";
import type { RuntimeAttemptTerminal } from "./runtime-spawn.ts";
import { triggerExpiredRuntimeExecutionClientSweep } from "./runtime-execution-credential.ts";
import type { DaemonHostRegistryContext } from "./daemon-host-context.ts";
import { observeRepoStatusForWatermarkCache } from "./watermark-read-cache.ts";

export async function closeCell(context: DaemonHostRegistryContext, repoId: string): Promise<void> {
  context.watermarkReadCache?.invalidateRepo(repoId);
  const cell = context.cells.get(repoId),
    closing = cell?.close();
  if (closing) await closing;
  context.cells.delete(repoId);
  context.watermarkReadCache?.invalidateRepo(repoId);
  await context.scheduleScheduler.refresh(repoId);
}

// Registry hygiene: a registered root that no longer exists on disk (an OS-cleaned temp
// fixture, a deleted checkout) is disabled instead of attach-failing forever. The row is
// retained so an operator can distinguish a temporarily unavailable mount from an intentional unbind; the lifecycle
// log records exactly what was retired and when it was first registered.
export function pruneMissingRoot(
  context: DaemonHostRegistryContext,
  repo: {
    readonly repoId: string;
    readonly canonicalRoot: string;
    readonly registeredAt: string;
  },
): boolean {
  if (existsSync(repo.canonicalRoot)) return false;
  try {
    disableDaemonRepo(repo.repoId, {
      userRoot: context.input.userRoot,
      createConvenienceLinks: false,
    });
  } catch (error) {
    consumeKnownError(error);
    return false;
  }
  context.settleWarming(repo.repoId);
  context.unavailable.delete(repo.repoId);
  context.input.recordLifecycle?.({
    event: "repo_registry_pruned",
    repoId: repo.repoId,
    rootDir: repo.canonicalRoot,
    registeredAt: repo.registeredAt,
  });
  return true;
}

// A RepoCell open that never settles must not hold startup hostage: every open races a
// per-repo budget. Losing the race latches the repo unavailable and startup moves on; the
// underlying open keeps running, and a late completion heals the latch through
// performOpenRegistered. The dedupe entry survives until the underlying open truly settles so
// a timed-out caller can never trigger a second concurrent open of the same root.
export function openRegistered(
  context: DaemonHostRegistryContext,
  repo: {
    readonly repoId: string;
    readonly canonicalRoot: string;
    readonly authoredBranch: string | null;
    readonly mode: DaemonRepoMode;
  },
  progress?: {
    readonly attachIndex: number;
    readonly attachTotal: number;
  },
): Promise<void> {
  const tracked =
    context.openings.get(repo.repoId) ??
    observeDaemonOperation(
      { method: "repo.attach", repoId: repo.repoId, actor: "daemon", phase: "opening-and-recovery" },
      () => context.performOpenRegistered(repo, progress),
    );
  if (!context.openings.has(repo.repoId)) {
    context.openings.set(repo.repoId, tracked);
    void tracked.then(clearOpening, clearOpening);
  }
  return context.raceAttachBudget(tracked, repo.repoId, repo.canonicalRoot, progress);
  function clearOpening(): void {
    if (context.openings.get(repo.repoId) === tracked) context.openings.delete(repo.repoId);
  }
}

export function raceAttachBudget(
  context: DaemonHostRegistryContext,
  opening: Promise<void>,
  repoId: string,
  rootDir: string,
  progress?: {
    readonly attachIndex: number;
    readonly attachTotal: number;
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      context.input.recordLifecycle?.({
        event: "repo_attach_timed_out",
        repoId,
        rootDir,
        ...(progress ?? {}),
        durationMs: context.attachTimeoutMs,
      });
      reject(context.attachBudgetError(repoId, context.attachTimeoutMs));
    }, context.attachTimeoutMs);
    timer.unref?.();
    opening.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// A cold attach can outlive the registry decision that asked for it: `daemon repo update
// --state disabled` returns as soon as the on-disk row flips, while an open started earlier is
// still inside openCell. The registry row is therefore re-read at publication time and is the
// only authority on whether that Cell may be published. This is a publication check, not a
// synchronous write barrier: a Cell that was already published, or one still opening, can be
// writing right up until it is closed, so a migration must still see the repo fully attached
// before it disables it.
function stillRegistered(
  context: DaemonHostRegistryContext,
  repoId: string,
): { readonly mode: DaemonRepoMode; readonly canonicalRoot: string } | null {
  const row = readDaemonRegistry({ userRoot: context.input.userRoot }).repos.find((repo) => repo.repoId === repoId);
  return row?.state === "enabled" && row.mode !== "remote-proxy" && row.canonicalRoot !== null
    ? { mode: row.mode, canonicalRoot: row.canonicalRoot }
    : null;
}

export async function performOpenRegistered(
  context: DaemonHostRegistryContext,
  repo: {
    readonly repoId: string;
    readonly canonicalRoot: string;
    readonly authoredBranch: string | null;
    readonly mode: DaemonRepoMode;
  },
  progress?: {
    readonly attachIndex: number;
    readonly attachTotal: number;
  },
): Promise<void> {
  const started = performance.now(),
    pendingDecisionOutcomes: Extract<
      import("@harness-anything/kernel").AgentRuntimeEventV1,
      { readonly type: "runtime_session_outcome_observed" }
    >[] = [],
    lifecycle = {
      repoId: repo.repoId,
      rootDir: repo.canonicalRoot,
      ...(progress ?? {}),
    };
  context.input?.recordLifecycle?.({ event: "repo_attach_started", ...lifecycle });
  const relocationUserRoot = context.input?.userRoot;
  if (repo.mode !== "remote-edge" && typeof relocationUserRoot === "string" && relocationUserRoot.length > 0) {
    const moved = centerMovedError(relocationUserRoot, repo.repoId);
    if (moved !== null) throw moved;
  }
  const resolvedStorage = context.input?.storage?.[repo.repoId];
  enforceRepoStorageBackend({
    requiredBackend: resolveRequiredStorageBackend(context.input?.requiredStorageBackend),
    repoId: repo.repoId,
    mode: repo.mode,
    storage: resolvedStorage,
    hostCodedError: context.hostCodedError ?? hostCodedError,
  });
  const resolvedRoot = canonicalRoot(repo.canonicalRoot),
    ledgerMode = ledgerRepoMode(context.input.userRoot, context.input.daemonId, repo.mode);
  let opened: RepoCell | undefined, publishedState: ReturnType<RepoCell["status"]>["state"] | undefined;
  const observeWatermarkStatus = observeRepoStatusForWatermarkCache(context.watermarkReadCache, repo.repoId);
  const closeOpenedCell = async (cell: RepoCell | undefined): Promise<void> => {
    if (cell && typeof cell.close === "function") await cell.close();
  };
  try {
    opened = await context.openCell({
      repoId: workspaceId(repo.repoId),
      rootDir: resolvedRoot,
      mode: repo.mode,
      ledgerMode,
      ownerId: context.input.daemonId,
      storage: resolvedStorage,
      ...(repo.mode === "remote-edge" ? {} : { defaultWriterEpochFence: context.writerEpochFence(repo.repoId) }),
      ...(context.input.now ? { now: context.input.now } : {}),
      userRoot: context.input.userRoot,
      runtimeDaemonRoute: context.runtimeDaemonRoute,
      ...(context.fleetCursorSecret ? { fleetCursorSecret: context.fleetCursorSecret } : {}),
      authorizationCenter: context.authorizationCenter,
      identitySession: context.identitySession,
      ...(repo.authoredBranch ? { authoredBranch: repo.authoredBranch } : {}),
      ...(context.input.shutdownRequested ? { shouldStop: context.input.shutdownRequested } : {}),
      ...(context.input.recordLifecycle ? { recordLifecycle: context.input.recordLifecycle } : {}),
      ...(repo.mode === "local"
        ? {
            onRuntimeOutcome: (
              event: Extract<
                import("@harness-anything/kernel").AgentRuntimeEventV1,
                { readonly type: "runtime_session_outcome_observed" }
              >,
            ) => {
              if (context.closing) return;
              const cell = context.cells.get(repo.repoId);
              if (!cell) {
                if (context.openings.has(repo.repoId)) pendingDecisionOutcomes.push(event);
                return;
              }
              if (publishedState === "closed") return;
              settleDecision(event, cell);
            },
          }
        : {}),
      onAttemptTerminal: (terminal: RuntimeAttemptTerminal) => {
        void context.scheduleScheduler.refresh(repo.repoId, { preserveRejections: true });
        // Settlement closes the task's slot before this attempt's detached session wait returns:
        // a finished runtime must not keep holding maxConcurrent against its successor.
        context.onAutoClaimTrigger?.(
          "runtime-terminal",
          terminal.task ? { repoId: repo.repoId, taskId: terminal.task.taskId } : undefined,
        );
      },
      onRuntimeSignal: (_runtimeSessionId, signal) => {
        if (signal.type === "exit") context.onAutoClaimTrigger?.("runtime-exit");
      },
      ...(context.publishRepoStatus
        ? {
            onMetricsStatus: (status) => {
              context.publishRepoStatus!(repo.repoId, status);
            },
          }
        : {}),
      onStatus: (status) => {
        const previousState = publishedState;
        publishedState = status.state;
        observeWatermarkStatus(status);
        if (context.warming.has(repo.repoId)) context.warming.set(repo.repoId, status);
        else context.publishRepoStatus?.(repo.repoId, status);
        context.input.onRepoStatusChange?.();
        if (context.cells.has(repo.repoId) && previousState !== "attached" && status.state === "attached")
          void context.scheduleScheduler.refresh(repo.repoId);
      },
      // Live getter: cells attach at daemon boot, before the fleet center may be
      // admitted, so the schedule read resolves the roster at read time.
      ...context.runtimePorts,
      runtimeInstanceCapacities: context.input.runtimeInstanceCapacities,
      ...(context.input.runtimeLaunch ? { runtimeLaunch: context.input.runtimeLaunch } : {}),
    });
    const wanted = context.closing ? null : stillRegistered(context, repo.repoId);
    if (wanted?.mode !== repo.mode || wanted.canonicalRoot !== resolvedRoot) {
      const discarded = opened;
      opened = undefined;
      await closeOpenedCell(discarded);
      context.input.recordLifecycle?.({
        event: "repo_attach_discarded",
        ...lifecycle,
        durationMs: performance.now() - started,
      });
      if (wanted === null) context.settleWarming(repo.repoId);
      else
        context.latchUnavailable(
          repo.repoId,
          context.unavailableStatus(repo.repoId, repo.canonicalRoot, repo.mode, revokedAttachError(repo.repoId)),
        );
      return;
    }
    // A listener can start while this writer is warming. Reopen it with the current role
    // before exposing it or running scheduler work against the obsolete publisher.
    if (ledgerMode !== ledgerRepoMode(context.input.userRoot, context.input.daemonId, repo.mode)) {
      const superseded = opened;
      opened = undefined;
      await closeOpenedCell(superseded);
      return context.performOpenRegistered(repo, progress);
    }
    const cell = opened;
    opened = undefined;
    context.cells.set(repo.repoId, cell);
    context.settleWarming(repo.repoId);
    context.unavailable.delete(repo.repoId);
    for (const event of pendingDecisionOutcomes.splice(0)) settleDecision(event, cell);
    context.onAutoClaimTrigger?.("repo-attached");
    context.input.recordLifecycle?.({
      event: "repo_attach_completed",
      ...lifecycle,
      durationMs: performance.now() - started,
    });
    // Schedule reconciliation can call into the cell's writer worker (e.g. hasBuiltinExecutor);
    // never block attach publication or repo_attach_completed on unrelated scheduler work.
    void context.scheduleScheduler.refresh(repo.repoId);
  } catch (error) {
    // The publication re-read and the discard close are new throw sites downstream of a live
    // Cell, so an open that never reaches `cells` still gets torn down instead of leaking its
    // writer worker and workspace lock. Guard close so a cleanup failure never masks `error`.
    if (opened) await Promise.allSettled([closeOpenedCell(opened)]);
    context.input.recordLifecycle?.({
      event: "repo_attach_failed",
      ...lifecycle,
      durationMs: performance.now() - started,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
    throw error;
  }

  function settleDecision(
    event: Extract<
      import("@harness-anything/kernel").AgentRuntimeEventV1,
      { readonly type: "runtime_session_outcome_observed" }
    >,
    cell: RepoCell,
  ): void {
    void context
      .decisionPointExecutorFor(repo.repoId, repo.canonicalRoot)
      .settle(cell, event)
      .catch((error: unknown) => console.error(error));
    if (context.authorizationCenter)
      void triggerExpiredRuntimeExecutionClientSweep(
        context.authorizationCenter,
        context.input.now ? Date.parse(context.input.now()) : Date.now(),
      );
  }
}

export async function refreshRegistry(context: DaemonHostRegistryContext): Promise<void> {
  const registry = readDaemonRegistry({ userRoot: context.input.userRoot }),
    enabledRepos = registry.repos.filter(
      (
        repo,
      ): repo is typeof repo & {
        readonly canonicalRoot: string;
        readonly authoredBranch: string | null;
      } => repo.state === "enabled" && repo.mode !== "remote-proxy" && repo.canonicalRoot !== null,
    ),
    enabled = new Map(enabledRepos.map((repo) => [repo.repoId, repo])),
    invalid = new Map(
      registry.invalidRepos
        .filter((repo) => repo.state !== "disabled")
        .map((repo) => [context.invalidRepoId(repo), repo]),
    );
  for (const [repoId, cell] of [...context.cells]) {
    const repo = enabled.get(repoId);
    if (!repo || cell.status().mode !== repo.mode || cell.status().rootDir !== repo.canonicalRoot) {
      await context.closeCell(repoId);
      context.unavailable.delete(repoId);
      context.unavailableProbes.delete(repoId);
    }
  }
  for (const repoId of [...context.warming.keys()])
    if (!enabled.has(repoId) && !invalid.has(repoId)) context.settleWarming(repoId);
  for (const repoId of [...context.unavailable.keys()])
    if (!enabled.has(repoId) && !invalid.has(repoId)) {
      context.unavailable.delete(repoId);
      context.unavailableProbes.delete(repoId);
    }
  for (const repo of invalid.values())
    context.latchUnavailable(context.invalidRepoId(repo), context.invalidRegistryStatus(repo));
  for (const repo of enabled.values())
    if (!context.cells.has(repo.repoId)) {
      if (context.pruneMissingRoot(repo)) continue;
      context.markWarming(repo.repoId, context.warmingStatus(repo));
      try {
        await context.openRegistered(repo);
      } catch (error) {
        consumeKnownError(error);
        context.latchUnavailable(
          repo.repoId,
          context.unavailableStatus(repo.repoId, repo.canonicalRoot, repo.mode, error),
        );
      }
    }
}
