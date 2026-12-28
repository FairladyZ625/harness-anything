import { openCloudRuntime } from "./runtime-cloud-target.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_RUNTIME_STALL_TIMEOUT_MS,
  dispatchOwner,
  dispatchOwnerForNode,
  sameWriteSource,
  runtimeSessionIdFromActor,
  type DispatchLifecycleView,
} from "@harness-anything/kernel";
import { daemonRuntimePolicy } from "@harness-anything/kernel/internal/domain/cli-operational-policy.ts";
import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import type { ActiveRuntime, RuntimeSessionSelection } from "./runtime-spawn-types.ts";
import {
  readDispatchAdoptionState,
  writeDispatchAdoptionState,
  type UnrecoverableDispatchRecord,
} from "./dispatch-adoption-state.ts";
import { isPermanentRuntimeRecoveryError } from "./runtime-recovery-watch.ts";
import {
  appendRuntimeWorkerRecord,
  dispatchStreamPath,
  parseRecord,
  readDispatchStream,
  readDispatchStreamHeader,
  readDispatchStreamSummary,
  removeDispatchStream,
  readDispatchStreamHeaders,
  readRuntimeWorkerChunk,
  reopenDispatchStream,
  type DispatchStreamHeader,
} from "./dispatch-stream.ts";
import { releaseFallbackResources } from "./runtime-spawn-fallback.ts";
import { reconcileDispatchSteerStateFromStream } from "./dispatch-steer-state.ts";
import { removeRuntimeCallbackRelay } from "./runtime-callback-relay.ts";
import { listLocalSkillSnapshotSessionIds, reclaimSessionSkillSnapshot } from "./agent-skill-snapshot.ts";
import { createActiveRuntime, attachActiveRuntime, isRuntimeProcessProvenStopped } from "./runtime-spawn-active.ts";
import { adoptNativeProcess } from "./runtime-spawn-process.ts";
import {
  consumeDurableOutput,
  durableOutputRecordCount,
  restoreDurableOutputRecords,
} from "./runtime-spawn-provider-stream.ts";
import { runtimeBindingForDispatch, type RuntimeBinding, type RuntimeSpawnerInput } from "./runtime-spawn-types.ts";
import type { RuntimeMcpPolicy, RuntimePermissionMode } from "../runtime-engine/runtime-permissions.ts";
import type { RuntimeSpawnerContext } from "./runtime-spawn-context.ts";
import type { RuntimeInstanceKind } from "./agent-runtime-instance-types.ts";
import { isRuntimeKindId, isRuntimeMcpPolicy } from "../runtime-engine/runtime-inventory.ts";
import { runtimeErrorCode } from "../runtime-engine/runtime-spawn-errors.ts";
import {
  dispatchLifecyclePendingError,
  readActiveDispatchLifecycle,
  readDispatchLifecycle,
  readDispatchLifecycleByIds,
} from "./runtime-dispatch-admission.ts";
import { readRuntimeDispatchOwnerEvidence } from "./runtime-dispatch-owner-evidence.ts";
import { probeProcessGroup, sweepUntilProvenStopped } from "./runtime/process-group-reconciler.ts";
import { runtimePidIsAlive } from "../runtime-engine/runtime-process-liveness.ts";

export interface RuntimeRecoveryResult {
  readonly runtimeSessionId: string;
  readonly dispatchId: string | null;
  readonly outcome: OperationalStatus.RuntimeRecoveryOutcome;
  readonly error?: unknown;
}

export const SETTLED_TEMP_SWEEP_CONCURRENCY = daemonRuntimePolicy.defaultValue.batch.defaultConcurrency;

const recoveries = new WeakMap<
  RuntimeSpawnerContext,
  Map<
    string,
    {
      readonly promise: Promise<RuntimeRecoveryResult>;
      result?: RuntimeRecoveryResult;
    }
  >
>();
const reconciledTerminalIds = new WeakMap<RuntimeSpawnerContext, Set<string>>();

function isViewStopProven(proof: DispatchLifecycleView["attempt"]["stopProof"]): boolean {
  return proof === "proven_stopped";
}

function recoveryFailure(
  context: RuntimeSpawnerContext,
  runtimeSessionId: string,
  dispatchId: string | null,
  error: unknown,
): RuntimeRecoveryResult {
  context.input.recordLifecycle?.({
    event: "runtime_recovery_failed",
    runtimeSessionId,
    ...(dispatchId ? { dispatchId } : {}),
    code: runtimeErrorCode(error) ?? "runtime_recovery_failed",
    error: error instanceof Error ? error.message : String(error),
  });
  console.error(`[runtime-recovery] ${runtimeSessionId}`, error);
  return {
    runtimeSessionId,
    dispatchId,
    outcome: "failed" as const,
    error,
  };
}

// A native resume opens the stream and records its process before dispatch acceptance.
// A crash in that interval leaves no lifecycle row for normal adoption.
async function retireInterruptedResume(context: RuntimeSpawnerContext, header: DispatchStreamHeader) {
  const { rootDir } = context.input;
  const { dispatchId, runtimeSessionId, binding, taskId, executionId, leaseVersion } = header;
  if (
    !header.resumeProviderSessionId ||
    header.executionOwner !== "local" ||
    !binding ||
    !header.dispatchOpId ||
    context.ownsModelSlot?.(runtimeSessionId)
  )
    return;
  const summary = readDispatchStreamSummary(rootDir, dispatchId);
  if (!summary || summary.header.dispatchOpId !== header.dispatchOpId || summary.terminalOutcome) return;
  if (context.requiredRuntimeProjection(context.input).readRuntimeDispatchById(dispatchId)) return;
  const pid = summary.process?.pid;
  if (
    pid !== undefined &&
    (pid === process.pid ||
      (await sweepUntilProvenStopped({ pid, dispatch: { rootDir, dispatchId } })) !== "proven_stopped")
  )
    throw context.runtimeSpawnError(
      "runtime_recovery_pending",
      `Cannot prove interrupted resume ${dispatchId} stopped.`,
    );
  await context.input.writeRuntime!(async () => {
    if (
      context.requiredRuntimeProjection(context.input).readRuntimeDispatchById(dispatchId) ||
      readDispatchStreamHeader(rootDir, dispatchId)?.dispatchOpId !== header.dispatchOpId
    )
      return;
    if (taskId && executionId && leaseVersion != null && runtimeSessionIdFromActor(binding.actor) === runtimeSessionId)
      await context.input.releaseInterruptedLease!({ taskId, executionId, leaseVersion }, binding);
    removeRuntimeCallbackRelay(dispatchId);
    reclaimFailedLaunchTempDirectory(context.input, header.instanceId, runtimeSessionId);
    reclaimSessionSkillSnapshot(rootDir, runtimeSessionId, header.cwd);
    removeDispatchStream(rootDir, dispatchId);
  }, binding);
}

export async function adoptRuntimes(
  context: RuntimeSpawnerContext,
  onProgress?: (completed: number) => void,
  options?: {
    readonly runtimeSessionId?: string;
    readonly authorizationBinding?: RuntimeBinding;
    readonly failIfRecoveryInFlight?: boolean;
  },
): Promise<readonly RuntimeRecoveryResult[]> {
  if (context.closed?.()) return [];
  if (options?.failIfRecoveryInFlight && options.runtimeSessionId) {
    const inFlight = recoveries.get(context)?.get(options.runtimeSessionId);
    if (inFlight && !inFlight.result)
      throw context.runtimeSpawnError(
        "runtime_recovery_pending",
        `Runtime ${options.runtimeSessionId} is still recovering.`,
      );
  }
  const owner = dispatchOwnerForNode(context.input.runtimeNode?.nodeId),
    candidates = new Map<string, DispatchLifecycleView>(),
    reusePersistedState = !options?.authorizationBinding;
  let contextReconciled = reconciledTerminalIds.get(context);
  if (!contextReconciled) reconciledTerminalIds.set(context, (contextReconciled = new Set()));
  const adoptionState = readDispatchAdoptionState(context.input.rootDir),
    persistedSettled = new Set(adoptionState.settledByOwner[owner] ?? []),
    persistedUnrecoverable = new Map<string, UnrecoverableDispatchRecord>(Object.entries(adoptionState.unrecoverable)),
    skipHeaderIds = reusePersistedState
      ? new Set([...contextReconciled, ...persistedSettled, ...persistedUnrecoverable.keys()])
      : undefined,
    streamHeaders = readDispatchStreamHeaders(context.input.rootDir, false, skipHeaderIds);
  let stateDirty = false;
  const registerCandidate = (view: DispatchLifecycleView): void => {
    const { runtimeSessionId, instanceId, stopProof } = view.attempt;
    candidates.set(runtimeSessionId, view);
    if (context.exiting.has(runtimeSessionId)) return;
    if (stopProof === "proven_stopped") context.dispatchState?.deactivate(runtimeSessionId);
    else context.dispatchState?.activate(runtimeSessionId, instanceId);
  };
  // Read the bounded active index across all instances so dispatches owned by retired or renamed
  // instances are still discovered and recovered when their local dispatch streams are gone.
  const activeViews = await readActiveDispatchLifecycle(
    (query) => readDispatchLifecycle(context, query),
    context.runtimeSpawnError,
  );
  if (context.closed?.()) return [];
  let pending = recoveries.get(context);
  if (!pending) recoveries.set(context, (pending = new Map()));
  const preFailedResults: RuntimeRecoveryResult[] = [];
  for (const view of activeViews) {
    if (!view.attempt.fence.verified || view.attempt.fence.owner !== owner) continue;
    const unrecoverable = reusePersistedState ? persistedUnrecoverable.get(view.attempt.dispatchId) : undefined;
    if (unrecoverable) {
      context.dispatchState?.deactivate(view.attempt.runtimeSessionId);
      const result: RuntimeRecoveryResult = {
        runtimeSessionId: view.attempt.runtimeSessionId,
        dispatchId: view.attempt.dispatchId,
        outcome: "failed",
        error: context.runtimeSpawnError(unrecoverable.code as never, unrecoverable.message),
      };
      pending.set(view.attempt.runtimeSessionId, { promise: Promise.resolve(result), result });
      if (!options?.runtimeSessionId || options.runtimeSessionId === view.attempt.runtimeSessionId)
        preFailedResults.push(result);
      continue;
    }
    registerCandidate(view);
  }
  const activeDispatchIds = new Set(activeViews.map(({ attempt }) => attempt.dispatchId)),
    terminalHeaders = new Map(
      streamHeaders
        .filter(({ dispatchId }) => !activeDispatchIds.has(dispatchId))
        .map((header) => [header.dispatchId, header]),
    );
  if (terminalHeaders.size) {
    const lifecycleRows = await readDispatchLifecycleByIds(
      (query) => readDispatchLifecycle(context, query),
      [...terminalHeaders.keys()],
      context.runtimeSpawnError,
    );
    if (context.closed?.()) return [];
    if (!options && !context.input.remote && context.input.writeRuntime && context.input.releaseInterruptedLease) {
      const recorded = new Set(lifecycleRows.map((view) => view.attempt.dispatchId));
      for (const [id, header] of terminalHeaders) {
        if (recorded.has(id)) continue;
        const failure = await retireInterruptedResume(context, header).then(
          () => null,
          (error: unknown) => recoveryFailure(context, header.runtimeSessionId, id, error),
        );
        if (failure) preFailedResults.push(failure);
      }
    }
    for (const view of lifecycleRows) {
      const header = terminalHeaders.get(view.attempt.dispatchId);
      if (
        view.policy.attemptSettled &&
        header?.runtimeSessionId === view.attempt.runtimeSessionId &&
        header.instanceId === view.attempt.instanceId &&
        view.attempt.fence.verified
      ) {
        if (view.attempt.fence.owner === owner) registerCandidate(view);
        else if (view.policy.groupSettled && !view.policy.successorAdmissible) {
          contextReconciled.add(view.attempt.dispatchId);
          if (isViewStopProven(view.attempt.stopProof)) {
            persistedSettled.add(view.attempt.dispatchId);
            stateDirty = true;
          }
        }
      }
    }
  }
  let completed = 0;
  const attempts = [...candidates]
    .filter(([id]) => !options?.runtimeSessionId || id === options.runtimeSessionId)
    .map(([runtimeSessionId, initial]) => {
      const existing = pending.get(runtimeSessionId);
      if (reusePersistedState && existing && isPermanentRuntimeRecoveryError(existing.result?.error)) {
        return existing.promise;
      }
      if (existing && existing.result?.outcome !== "failed") {
        // An in-flight recovery waits on the single-writer queue; awaiting it from inside a
        // queued control mutation would deadlock, so callers inside the write turn fail closed.
        if (options?.failIfRecoveryInFlight && !existing.result)
          throw context.runtimeSpawnError(
            "runtime_recovery_pending",
            `Runtime ${runtimeSessionId} is still recovering.`,
          );
        // Retry the durable stream when the aggregate no longer observes a live process.
        if (
          initial.attempt.executionTarget ||
          existing.result?.outcome !== "ready" ||
          initial.attempt.process === "alive"
        )
          return existing.promise;
        pending.delete(runtimeSessionId);
      }
      let restored = false;
      const dispatchId = initial.attempt.dispatchId;
      const markSettledIfFinal = (view: DispatchLifecycleView, settled: boolean): void => {
        if (!settled || !view.policy.attemptSettled || !view.policy.groupSettled || view.policy.successorAdmissible)
          return;
        contextReconciled.add(view.attempt.dispatchId);
        if (isViewStopProven(view.attempt.stopProof)) {
          persistedSettled.add(view.attempt.dispatchId);
          stateDirty = true;
        }
      };
      const entry: { promise: Promise<RuntimeRecoveryResult>; result?: RuntimeRecoveryResult } = {
        promise: Promise.resolve()
          .then(async () => {
            // Settlement retains ownership after releasing its process/model slot, until the
            // terminal publication finishes. Re-adoption would create a second process owner.
            if (
              context.closed?.() ||
              context.exiting.has(runtimeSessionId) ||
              context.ownsModelSlot?.(runtimeSessionId)
            )
              return "ready" as const;
            if (initial.policy.attemptSettled) {
              const header =
                terminalHeaders.get(dispatchId!) ?? readDispatchStreamHeader(context.input.rootDir, dispatchId!);
              if (header) {
                const settled = await restoreRuntime(
                  context,
                  header,
                  undefined,
                  initial,
                  options?.authorizationBinding,
                );
                restored = !settled;
                markSettledIfFinal(initial, settled);
                return settled ? ("settled" as const) : ("ready" as const);
              }
            }
            const lifecycle = await readDispatchLifecycle(context, { by: "dispatch", dispatchIds: [dispatchId!] });
            if (context.closed?.()) return "ready" as const;
            if (lifecycle.status === "pending")
              throw dispatchLifecyclePendingError(lifecycle, context.runtimeSpawnError);
            const view = lifecycle.rows.find(({ attempt }) => attempt.dispatchId === dispatchId);
            if (!view)
              throw context.runtimeSpawnError(
                "runtime_recovery_missing_dispatch",
                "Dispatch is missing from its lifecycle.",
              );
            if (!view.attempt.fence.verified || view.attempt.fence.owner !== owner) return "foreign" as const;
            const session =
              (context.input.remote
                ? await context.input.remote.readRuntimeSession(runtimeSessionId)
                : context.requiredRuntimeProjection(context.input).readRuntimeSession(runtimeSessionId)) ?? undefined;
            if (context.closed?.()) return "ready" as const;
            const header = readDispatchStreamHeader(context.input.rootDir, dispatchId!);
            if (!session && header) {
              const dispatch = context.input.remote
                  ? await context.input.remote.readRuntimeDispatch(runtimeSessionId)
                  : readLocalDispatchForRecovery(context, runtimeSessionId),
                dispatchSource = dispatch && dispatchOwner(dispatch.source);
              if (!dispatch?.actor || !dispatchSource?.verified || dispatchSource.owner !== owner)
                return "foreign" as const;
            }
            if (!header) {
              const canProbeRecordedPid = !view.attempt.executionTarget;
              if (isViewStopProven(view.attempt.stopProof) || canProbeRecordedPid) {
                const dispatch = context.input.remote
                  ? await context.input.remote.readRuntimeDispatch(runtimeSessionId)
                  : readLocalDispatchForRecovery(context, runtimeSessionId);
                const recordedPid =
                  canProbeRecordedPid &&
                  dispatch &&
                  "processGroupPid" in dispatch &&
                  typeof dispatch.processGroupPid === "number"
                    ? dispatch.processGroupPid
                    : null;
                const stopProven =
                  isViewStopProven(view.attempt.stopProof) ||
                  (recordedPid !== null && probeProcessGroup(recordedPid) === "proven_stopped");
                const dispatchSource = dispatch && dispatchOwner(dispatch.source);
                if (stopProven && dispatch?.actor && dispatchSource?.verified && dispatchSource.owner === owner) {
                  await settleMissingDispatchStream(context, runtimeSessionId, dispatchId!, {
                    actor: dispatch.actor,
                    source: dispatch.source,
                  });
                  context.dispatchState?.deactivate(runtimeSessionId);
                  return "settled" as const;
                }
              }
              throw context.runtimeSpawnError(
                "runtime_recovery_missing_dispatch",
                `Runtime ${runtimeSessionId} has no readable dispatch.`,
              );
            }
            const settled = await restoreRuntime(context, header, session, view, options?.authorizationBinding);
            restored = !settled;
            markSettledIfFinal(view, settled);
            return settled ? ("settled" as const) : ("ready" as const);
          })
          .then(
            (outcome) => ({
              runtimeSessionId,
              dispatchId,
              outcome,
            }),
            (error: unknown) => {
              if (context.closed?.() && runtimeErrorCode(error) === "daemon_closed") {
                return {
                  runtimeSessionId,
                  dispatchId,
                  outcome: "ready" as const,
                };
              }
              if (isPermanentRuntimeRecoveryError(error)) {
                context.dispatchState?.deactivate(runtimeSessionId);
                if (dispatchId) {
                  removeRuntimeCallbackRelay(dispatchId);
                  persistedUnrecoverable.set(dispatchId, {
                    code: runtimeErrorCode(error) ?? "execution_credential_rejected",
                    message: error instanceof Error ? error.message : String(error),
                    runtimeSessionId,
                    recordedAt: context.input.now?.() ?? new Date().toISOString(),
                  });
                  stateDirty = true;
                }
              }
              return recoveryFailure(context, runtimeSessionId, dispatchId, error);
            },
          )
          .then((result) => {
            entry.result = result;
            if (result.outcome === "ready" && restored) onProgress?.(++completed);
            return result;
          }),
      };
      pending.set(runtimeSessionId, entry);
      return entry.promise;
    });
  const settledResults = await Promise.all(attempts);
  if (stateDirty && !context.closed?.()) {
    writeDispatchAdoptionState(context.input.rootDir, {
      owner,
      settledDispatchIds: persistedSettled,
      unrecoverable: persistedUnrecoverable,
      activeDispatchIds,
    });
  }
  return [...preFailedResults, ...settledResults];
}

/**
 * Awaits any currently in-flight recovery attempt without triggering new recovery or rethrowing
 * settled recovery failures. Returns true when at least one in-flight recovery was awaited.
 */
export async function awaitInFlightRuntimeRecovery(
  context: RuntimeSpawnerContext,
  runtimeSessionId?: string,
): Promise<boolean> {
  const pending = recoveries.get(context);
  if (!pending) return false;
  if (runtimeSessionId !== undefined) {
    const recovery = pending.get(runtimeSessionId);
    if (!recovery || recovery.result) return false;
    await recovery.promise.catch(() => undefined);
    return true;
  }
  const inFlight = [...pending.values()].filter((recovery) => !recovery.result);
  if (inFlight.length === 0) return false;
  await Promise.all(inFlight.map((recovery) => recovery.promise.catch(() => undefined)));
  return true;
}

export async function assertRuntimeRecoveryReady(
  context: RuntimeSpawnerContext,
  runtimeSessionId: string,
  dispatchId?: string | null,
): Promise<boolean> {
  const recovery = recoveries.get(context)?.get(runtimeSessionId);
  if (dispatchId === null || recovery?.result?.outcome === "foreign" || recovery?.result?.outcome === "settled")
    return false;
  if (recovery?.result?.outcome === "failed") {
    const lifecycle = await readDispatchLifecycle(context, { by: "session", runtimeSessionId });
    if (lifecycle.status === "pending") throw dispatchLifecyclePendingError(lifecycle, context.runtimeSpawnError);
    if (lifecycle.rows.some(({ policy }) => policy.attemptSettled)) return false;
    throw recovery.result.error;
  }
  if (recovery && !recovery.result)
    throw context.runtimeSpawnError("runtime_recovery_pending", `Runtime ${runtimeSessionId} is still recovering.`);
  return true;
}

async function settleMissingDispatchStream(
  context: RuntimeSpawnerContext,
  runtimeSessionId: string,
  dispatchId: string,
  binding: RuntimeBinding,
): Promise<void> {
  const resultBody = "Runtime session lost: runtime process was no longer alive after daemon restart.",
    resultSha256 = createHash("sha256").update(resultBody).digest("hex"),
    opId = `runtime-recovery-${dispatchId}`;
  await context.publishRuntimeEvent(
    "runtime_session_exited",
    { runtimeSessionId, dispatchId },
    `${opId}-exited`,
    binding,
  );
  await context.publishRuntimeEvent(
    "runtime_session_outcome_observed",
    {
      runtimeSessionId,
      outcome: "unknown",
      exitCode: null,
      resultRef: `artifact:runtime-result/sha256/${resultSha256}`,
      result: { sha256: resultSha256, size: Buffer.byteLength(resultBody), mediaType: context.resultMediaType },
      dispatchId,
      endedAt: context.input.now(),
    },
    `${opId}-outcome`,
    binding,
    resultBody,
  );
}

function readLocalDispatchForRecovery(context: RuntimeSpawnerContext, runtimeSessionId: string) {
  const projection = context.requiredRuntimeProjection(context.input);
  if (typeof projection.readRuntimeSessionEventsByType === "function") {
    const evidence = readRuntimeDispatchOwnerEvidence(projection, runtimeSessionId);
    if (evidence) return evidence;
  }
  return projection.readRuntimeDispatch(runtimeSessionId);
}

async function restoreRuntime(
  context: RuntimeSpawnerContext,
  header: DispatchStreamHeader,
  session: RuntimeSessionSelection | undefined,
  lifecycle: DispatchLifecycleView,
  authorizationBinding?: RuntimeBinding,
): Promise<boolean> {
  if (context.closed?.()) return false;
  if (context.exiting.has(header.runtimeSessionId) || context.ownsModelSlot?.(header.runtimeSessionId)) return false;
  const metadata = adoptableMetadata(header);
  if (!metadata) return false;
  if (
    authorizationBinding &&
    authorizationBinding.actor.principal.personId !== metadata.binding.actor.principal.personId
  )
    throw context.runtimeSpawnError(
      "execution_scope_mismatch",
      "Only the original runtime owner can authorize recovery.",
    );
  const streamSummary = readDispatchStreamSummary(context.input.rootDir, header.dispatchId);
  if (header.fallbackAttempt) await context.reconcileFallback(header.dispatchId);
  if (lifecycle.policy.attemptSettled) {
    if (streamSummary && lifecycle.policy.groupSettled && !lifecycle.policy.successorAdmissible)
      await releaseFallbackResources(context, lifecycle, header.role, header.cwd);
    removeRuntimeCallbackRelay(header.dispatchId);
    return true;
  }
  const fullStream = readDispatchStream(context.input.rootDir, header.dispatchId),
    stream = fullStream ?? streamSummary;
  if (!stream) return false;
  const processState = stream.process,
    processPid = processState?.pid ?? 0,
    metadataBinding = stripExecutionCredential(metadata.binding),
    binding: RuntimeBinding = authorizationBinding
      ? {
          ...metadataBinding,
          ...stripExecutionCredential(authorizationBinding),
          source: metadata.binding.source,
          authorizationDecision: undefined,
        }
      : { ...metadataBinding, authorizationDecision: undefined },
    livenessEvent = {
      type: "runtime_session_liveness_changed",
      payload: {
        runtimeSessionId: stream.header.runtimeSessionId,
        liveness: runtimePidIsAlive(processPid) ? ("live" as const) : ("unknown" as const),
        ...(processPid > 1 ? { processGroupPid: processPid } : {}),
      },
    } as const;
  if (!lifecycle.attempt.executionTarget && lifecycle.attempt.process !== "exited")
    await context.publishRuntimeEvent(
      livenessEvent.type,
      livenessEvent.payload,
      `runtime-observation-${stream.header.dispatchId}-${randomUUID()}`,
      binding,
    );
  if (context.closed?.()) return false;
  // F12 & F17: Reconcile (or hydrate from a legacy stream) per-dispatch steer state once on
  // adoption when the stream is within the read ceiling (`fullStream !== null`), so a crash
  // between stream append and sidecar write never re-delivers a steer and oversized truncated
  // streams (>200 MiB) are never scanned end-to-end.
  if (fullStream !== null) {
    reconcileDispatchSteerStateFromStream(
      context.input.rootDir,
      stream.header.dispatchId,
      dispatchStreamPath(context.input.rootDir, stream.header.dispatchId),
      readRuntimeWorkerChunk,
      parseRecord,
      { forceTailScan: true },
    );
  }
  const cloudTarget = lifecycle.attempt.executionTarget;
  if (
    cloudTarget &&
    (!fullStream || header.executionTarget?.hostId !== cloudTarget.hostId || header.executionAttempt === undefined)
  )
    throw context.runtimeSpawnError("runtime_recovery_pending", "Cloud sandbox dispatch stream is unavailable.");
  const stopping = lifecycle.attempt.phase === "settling" && lifecycle.attempt.stopProof !== "proven_stopped";
  const cloudProcess = cloudTarget
    ? openCloudRuntime({
        rootDir: context.input.rootDir,
        registration: context.input.cloudRuntime,
        target: cloudTarget,
        attempt: {
          repoId: context.input.repoId,
          dispatchId: header.dispatchId,
          runtimeSessionId: header.runtimeSessionId,
          attempt: header.executionAttempt!,
        },
        stopping,
        now: context.input.now,
        records: fullStream!.records,
      })
    : null;
  const runtimeProcess = cloudProcess
    ? {
        ...cloudProcess,
        release: () => {
          cloudProcess.release?.();
          recoveries.get(context)?.delete(header.runtimeSessionId);
        },
      }
    : adoptNativeProcess(
        context.input.rootDir,
        stream.header.dispatchId,
        processPid,
        durableOutputRecordCount(fullStream?.records ?? []),
      );
  if (!fullStream) runtimeProcess.release?.();
  const active = createActiveRuntime({
    process: runtimeProcess,
    dispatchId: stream.header.dispatchId,
    runtimeSessionId: stream.header.runtimeSessionId,
    dispatchOpId: metadata.dispatchOpId,
    instanceId: stream.header.instanceId,
    kindId: metadata.kindId,
    resolvedProviderDirectory: stream.header.resolvedProviderDirectory ?? null,
    permissionMode: metadata.permissionMode,
    mcpPolicy: metadata.mcpPolicy,
    agent: stream.header.agentId
      ? { id: stream.header.agentId, name: stream.header.agentName ?? stream.header.agentId }
      : null,
    role: stream.header.role ?? null,
    delegatedBy: stream.header.delegatedByAgentId
      ? {
          id: stream.header.delegatedByAgentId,
          name: stream.header.delegatedByAgentName ?? stream.header.delegatedByAgentId,
        }
      : null,
    squadId: stream.header.squadId ?? null,
    publicationOwner: stream.header.publicationOwner ?? "runtime",
    parentRuntimeSessionId: stream.header.parentRuntimeSessionId ?? null,
    binding,
    task:
      stream.header.taskId && stream.header.executionId
        ? {
            taskId: stream.header.taskId,
            executionId: stream.header.executionId,
            leaseVersion: stream.header.leaseVersion ?? null,
          }
        : null,
    decisionReviewTarget:
      stream.header.reviewTarget?.kind === "decision"
        ? {
            decisionId: stream.header.reviewTarget.decisionId,
            digest: stream.header.reviewTarget.digest,
          }
        : null,
    schedule: stream.header.schedule ?? null,
    cwd: metadata.cwd,
    prompt: metadata.prompt,
    ...(stream.header.promptSource ? { promptSource: stream.header.promptSource } : {}),
    onExitCommand: stream.header.onExitCommand ?? null,
    model: metadata.model,
    reasoningEffort: metadata.reasoningEffort,
    fast: metadata.fast,
    tokenLimit: stream.header.tokenLimit ?? null,
    stallTimeoutMs: stream.header.stallTimeoutMs ?? DEFAULT_RUNTIME_STALL_TIMEOUT_MS,
    lastProgressAtMs: Date.parse(streamSummary?.lastProgressAt ?? stream.header.startedAt),
    lastRealProgressAtMs: Date.parse(streamSummary?.lastProgressAt ?? stream.header.startedAt),
    providerUnreachable: session?.providerUnreachable ?? null,
    workspaceActivityCount: streamSummary?.workspaceActivityCount ?? 0,
    stalledAt: streamSummary?.stalledAt ?? null,
    steerReceiptCapable: stream.header.steerReceiptProtocolVersion === 1,
    startedAt: stream.header.startedAt,
    stream: reopenDispatchStream(context.input.rootDir, stream.header),
    fallbackAttempt: stream.header.fallbackAttempt ?? null,
    resumeProviderSessionId: stream.header.resumeProviderSessionId ?? null,
    providerSessionId: stream.providerSessionId,
  });
  context.input.recordLifecycle?.({
    event: "runtime_spawn",
    runtimeSessionId: active.runtimeSessionId,
    dispatchId: active.dispatchId,
    ...(processState ? { pid: processState.pid } : {}),
  });
  await restoreDurableOutputRecords(context, active, fullStream?.records ?? []);
  if (context.closed?.()) {
    active.process.release?.();
    active.releaseAuthorization?.();
    return false;
  }
  const observedLifecycle = await readDispatchLifecycle(context, { by: "dispatch", dispatchIds: [active.dispatchId] });
  if (context.closed?.()) {
    active.process.release?.();
    active.releaseAuthorization?.();
    return false;
  }
  if (observedLifecycle.status !== "ready")
    throw dispatchLifecyclePendingError(observedLifecycle, context.runtimeSpawnError);
  const observedAttempt = observedLifecycle.rows.find(
    ({ attempt }) => attempt.runtimeSessionId === active.runtimeSessionId,
  );
  if (!observedAttempt)
    throw context.runtimeSpawnError(
      "runtime_recovery_pending",
      `Runtime ${active.runtimeSessionId} is missing from its dispatch lifecycle after observation.`,
    );
  if (observedAttempt.policy.attemptSettled) {
    if (observedAttempt.attempt.stopProof === "proven_stopped")
      context.dispatchState?.deactivate(active.runtimeSessionId);
    active.process.release?.();
    return true;
  }
  context.processes.set(active.runtimeSessionId, active);
  if (runtimeProcess.cloud) {
    const cancel = fullStream?.records.findLast((record) => record.kind === "sandbox_cancel_requested");
    if (typeof cancel?.opId === "string") {
      active.cancelRequested = true;
      active.cancelOpId = cancel.opId;
    }
    attachAdoptedObservations(context, active);
    // Reissue a cancellation interrupted by daemon replacement through the same admitted stop;
    // the sandbox command carries the attempt's original idempotency key.
    if (stopping || active.cancelRequested)
      context.input.schedule(() => context.publishExit(active, null), active.binding);
    return false;
  }
  if (observedAttempt.attempt.process === "alive") {
    if (active.spendCapExceeded) await context.enforceSpendCap(active);
    else if (fullStream) attachAdoptedObservations(context, active);
    return false;
  }
  const reason = processState
    ? `runtime process ${String(processState.pid)} is no longer alive after daemon restart`
    : "runtime process was never recorded before daemon restart";
  active.lossReason = processState?.exited ? null : reason;
  active.lossExitCode = processState?.exitCode ?? null;
  active.lossSignal = processState?.signal ?? null;
  removeRuntimeCallbackRelay(active.dispatchId);
  if (!processState?.exited)
    appendRuntimeWorkerRecord(context.input.rootDir, active.dispatchId, {
      kind: "process_lost",
      occurredAt: context.input.now(),
      reason,
      exitCode: active.lossExitCode,
      signal: active.lossSignal,
    });
  const stop = await isRuntimeProcessProvenStopped(context, active, observedAttempt.attempt, processPid);
  await consumeDurableOutput(context, active);
  if (stop !== "proven_stopped") {
    context.processes.delete(active.runtimeSessionId);
    active.process.release?.();
    active.releaseAuthorization?.();
    const rulingHint =
      stop === "unknown_unreachable"
        ? ` If no provider process is running, abandon explicitly with: ha runtime cancel ${active.runtimeSessionId} --ruling "<reason>".`
        : "";
    throw context.runtimeSpawnError(
      "runtime_recovery_pending",
      `Runtime ${active.runtimeSessionId} process group is ${stop}; its reservation remains held.${rulingHint}`,
    );
  }
  await context.publishExit(active, active.lossExitCode);
  return true;
}

/** Record and rethrow an observation attach failure so recovery cannot leave an unwatched worker. */
function attachAdoptedObservations(context: RuntimeSpawnerContext, active: ActiveRuntime): void {
  try {
    attachActiveRuntime(context, active);
  } catch (error) {
    appendRuntimeWorkerRecord(context.input.rootDir, active.dispatchId, {
      kind: "process_lost",
      occurredAt: context.input.now(),
      reason: `runtime observations could not be attached: ${error instanceof Error ? error.message : String(error)}`,
    });
    context.processes.delete(active.runtimeSessionId);
    if (!active.process.cloud) active.process.terminate();
    active.process.release?.();
    active.releaseAuthorization?.();
    throw error;
  }
}

export async function sweepSettledRuntimeTempDirectories(
  context: RuntimeSpawnerContext,
  options?: { readonly concurrency?: number },
): Promise<void> {
  if (context.closed?.()) return;
  const snapshotSessionIds = new Set(listLocalSkillSnapshotSessionIds(context.input.rootDir)),
    runtimeSessionIds = [...new Set([...snapshotSessionIds, ...(context.input.listRuntimeTempSessionIds?.() ?? [])])];
  if (runtimeSessionIds.length === 0) {
    context.input.reclaimSettledRuntimeTempDirectories?.([]);
    return;
  }
  const concurrency = Math.max(
      1,
      Math.min(
        options?.concurrency ?? SETTLED_TEMP_SWEEP_CONCURRENCY,
        daemonRuntimePolicy.defaultValue.batch.maximumConcurrency,
        runtimeSessionIds.length,
      ),
    ),
    lifecycleReads: PromiseSettledResult<Awaited<ReturnType<typeof readDispatchLifecycle>>>[] = Array.from({
      length: runtimeSessionIds.length,
    });
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIndex < runtimeSessionIds.length) {
        if (context.closed?.()) return;
        const index = nextIndex++;
        const id = runtimeSessionIds[index]!;
        const [read] = await Promise.allSettled([
          (async () => readDispatchLifecycle(context, { by: "session", runtimeSessionId: id }))(),
        ]);
        lifecycleReads[index] = read!;
      }
    }),
  );
  if (context.closed?.()) return;
  const settledRuntimeSessionIds: string[] = [];
  for (const [index, read] of lifecycleReads.entries()) {
    if (!read || read.status !== "fulfilled" || read.value.status !== "ready") continue;
    if (!read.value.rows.some(({ policy }) => policy.groupSettled)) continue;
    settledRuntimeSessionIds.push(runtimeSessionIds[index]!);
  }
  if (settledRuntimeSessionIds.length === 0) return;
  for (const sessionId of settledRuntimeSessionIds)
    if (snapshotSessionIds.has(sessionId)) reclaimSessionSkillSnapshot(context.input.rootDir, sessionId);
  const reclaimFailures = context.input.reclaimSettledRuntimeTempDirectories?.(settledRuntimeSessionIds) ?? [];
  for (const failure of reclaimFailures)
    logRuntimeTempReclaimFailure(failure.instanceId, failure.runtimeSessionId, "by the startup sweep", failure.error);
}

export function reclaimFailedLaunchTempDirectory(
  input: Pick<RuntimeSpawnerInput, "reclaimRuntimeTempDirectory">,
  instanceId: string,
  runtimeSessionId: string,
): void {
  const failure = input.reclaimRuntimeTempDirectory?.(instanceId, runtimeSessionId);
  if (failure) logRuntimeTempReclaimFailure(instanceId, runtimeSessionId, "after a failed launch", failure);
}

function logRuntimeTempReclaimFailure(instanceId: string, runtimeSessionId: string, stage: string, error: Error): void {
  console.error(`[runtime-temp] ${instanceId}/${runtimeSessionId} could not be reclaimed ${stage}: ${error.message}`);
}

export function ownedByRuntimeSpawner(
  binding: Pick<RuntimeBinding, "source"> & Partial<Pick<RuntimeBinding, "actor">>,
  runtimeNode: RuntimeSpawnerInput["runtimeNode"],
  header?: DispatchStreamHeader | null,
): boolean {
  if (header?.binding) {
    if (!sameWriteSource(binding.source, header.binding.source)) return false;
    if (binding.actor && binding.actor.principal.personId !== header.binding.actor.principal.personId) return false;
    if (header.executionOwner !== undefined)
      return header.executionOwner === "local"
        ? runtimeNode === undefined
        : header.executionOwner.nodeId === runtimeNode?.nodeId;
    if (runtimeNode === undefined) return true;
  }
  if (runtimeNode === undefined) return binding.source === "local";
  const source: unknown = binding.source;
  if (source === null || typeof source !== "object" || Array.isArray(source)) return false;
  const node = source as Record<string, unknown>;
  return node.kind === "node" && node.nodeId === runtimeNode.nodeId;
}

function adoptableMetadata(header: DispatchStreamHeader): {
  readonly dispatchOpId: string;
  readonly kindId: RuntimeInstanceKind;
  readonly permissionMode: RuntimePermissionMode | null;
  readonly mcpPolicy: RuntimeMcpPolicy | null;
  readonly binding: RuntimeBinding;
  readonly cwd: string;
  readonly prompt: string;
  readonly model: string;
  readonly reasoningEffort: string | null;
  readonly fast: boolean;
} | null {
  if (
    typeof header.dispatchOpId !== "string" ||
    !isRuntimeKindId(header.kindId) ||
    (header.permissionMode !== null &&
      !["bypass", "workspace-write", "read-only"].includes(String(header.permissionMode))) ||
    (header.mcpPolicy !== undefined && header.mcpPolicy !== null && !isRuntimeMcpPolicy(header.mcpPolicy)) ||
    !isBinding(header.binding) ||
    typeof header.cwd !== "string" ||
    typeof header.prompt !== "string" ||
    typeof header.model !== "string" ||
    (header.fast !== undefined && typeof header.fast !== "boolean") ||
    (header.reasoningEffort !== null && typeof header.reasoningEffort !== "string")
  )
    return null;
  return {
    dispatchOpId: header.dispatchOpId,
    kindId: header.kindId,
    permissionMode: header.permissionMode as RuntimePermissionMode | null,
    mcpPolicy: (header.mcpPolicy ?? null) as RuntimeMcpPolicy | null,
    binding: runtimeBindingForDispatch(header.binding),
    cwd: header.cwd,
    prompt: header.prompt,
    model: header.model,
    reasoningEffort: header.reasoningEffort,
    fast: header.fast ?? false,
  };
}
function stripExecutionCredential(binding: RuntimeBinding): Omit<RuntimeBinding, "authorizationDecision"> {
  const copy = { ...binding } as Record<string, unknown>;
  delete copy.executionPrincipal;
  delete copy.authorizationDecision;
  return copy as unknown as Omit<RuntimeBinding, "authorizationDecision">;
}
function isBinding(value: unknown): value is RuntimeBinding {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  const actor = binding.actor;
  return (
    actor !== null &&
    typeof actor === "object" &&
    !Array.isArray(actor) &&
    typeof (actor as { principal?: { personId?: unknown } }).principal?.personId === "string" &&
    binding.source !== undefined
  );
}
