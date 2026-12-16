import { AsyncLocalStorage } from "node:async_hooks";
import { readRuntimeAttemptChain } from "./runtime-attempt-read.ts";
import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import { makeTaskLifecycleService } from "@harness-anything/application/internal/task-lifecycle-service";
import {
  prepareDaemonRepoStorage,
  readNodeMaterializationDocuments,
  activateEmptyCanonicalGeneration,
  applyAttachMigrations,
  makeTaskEventStore,
  makeTaskProjection,
  makeTaskProjectionReader,
  ProjectionIdentityMismatchError,
} from "@harness-anything/storage";
import {
  blockingOf,
  closeoutReadiness,
  consumeKnownError,
  type DaemonRepoMode,
  type TaskProjectionQueries,
  type TaskProjectionReader,
} from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { makeAgentRuntimeReadModel } from "./agent-runtime-read.ts";
import { readSessionGroupDispatches, readTaskDispatchSession } from "./dispatch-read.ts";
import {
  artifactImportSourceResolution,
  executeArtifactEntityImport,
  executeArtifactEntityMutation,
  relationDirectionRegistry,
} from "./artifact-entity-action.ts";
import { workspaceText } from "./repo-cell-packets.ts";
import { resolveDecisionReviewAction } from "./repo-cell-action-parse.ts";
import { attachDecisionReviewerArtifact } from "./reviewer-artifact-publication.ts";
import { makeEntityActionCatalogExecutor } from "@harness-anything/application/internal/commands/entity-action-catalog-executor.ts";
import type { ArtifactSourceResolution } from "@harness-anything/application";
import type { CommandAction } from "@harness-anything/application/internal/commands/command-ports.ts";
import { cellErrorCode, cellErrorMessage } from "./repo-cell-errors.ts";
import { readEffectiveCloseoutGates, readRepositorySettings } from "./repo-cell-settings-state.ts";
import {
  deliveryBasisNeedsGit,
  readCompletionDeliveryBasis,
  unresolvedCompletionDeliveryStatus,
} from "@harness-anything/application/internal/queries/task-completion-read.ts";
import { readCompletionDeliveryStatus } from "./task-completion-read.ts";
import { requestGitFacts } from "./task-git-fact-batch.ts";
import {
  isInsideReadWorkerDeliveryGuard,
  recordReadWorkerDeferredDelivery,
} from "./task-delivery-containment-async.ts";
import { observeProjectionCommitForCollectWaiters } from "./runtime-report-collect-action.ts";
import type { DaemonLifecycleRecorder } from "./lifecycle-log.ts";
import type {
  RepoCellAttachProgress,
  RepoCellBinding,
  RepoCellQueueObservation,
  RepoCellWriteQueueEntry,
  RepoCellWriteQueueHead,
  RepoCellWriteQueueLabel,
  RepoCellWriteQueueState,
} from "./repo-cell-types.ts";
import { resolveWriteSessionIdentity } from "./session-identity/index.ts";
import type { TaskQueryJudgments } from "./task-query-read.ts";
import type { AgentRuntimeStreamHub } from "./agent-runtime-stream.ts";
import type { RuntimeInstanceSummary } from "./agent-runtime-instances.ts";
import {
  withFollowerEpochFenceDescriptor,
  withFollowerEpochFenceDescriptorAsync,
  type WriterEpochFenceDescriptor,
} from "@harness-anything/storage";
import { writePortExternalObservation } from "./write-port-external-observation.ts";
import { guardRepoCellWriteStore, repoCellWriteCoordinates } from "./repo-cell-write-authorization.ts";

export { causeClassOf, latchReprobeThrottleMs } from "./repo-cell-lock.ts";
export type {
  RepoCell,
  RepoCellBinding,
  RepoCellReadMethod,
  RepoCellStatus,
  RepoTaskAction,
  RuntimeIngressAction,
} from "./repo-cell-types.ts";

/** Cold attach replays content-heavy historical events. Committing projection cuts in batches of
 * this size lets the supervisor observe advancing watermarks during reconstruction, before ready. */
const coldAttachCatchUpLimit = storageReadPolicy.defaultValue.recovery.coldAttachCatchUpLimit;

/**
 * Read judgments bound to one projection cut: the closeout verdict follows the effective gate set.
 * Its delivery evidence comes from one read's Git facts, so a page of rows asks Git in batches.
 */
export function repoCellTaskQueryJudgmentsFor(projection: TaskProjectionQueries): TaskQueryJudgments {
  const deferDelivery = isInsideReadWorkerDeliveryGuard(),
    git = deferDelivery ? null : requestGitFacts(),
    delivery = deliveryReadsAtCut(projection),
    pending: {
      readonly taskId: string;
      readonly rootDir: string;
      readonly closeoutGates: ReturnType<typeof readEffectiveCloseoutGates>;
      readonly basis: ReturnType<typeof readCompletionDeliveryBasis>;
    }[] = [];
  return {
    closeout: (snapshot, availability, _gates, _delivery, rootDir) => {
      const gates = readEffectiveCloseoutGates(projection, snapshot);
      if (!deferDelivery) {
        return closeoutReadiness(
          snapshot,
          availability,
          gates,
          readCompletionDeliveryStatus(delivery, snapshot, rootDir, git!.probe),
        );
      }
      const basis = readCompletionDeliveryBasis(delivery, snapshot, rootDir);
      if (deliveryBasisNeedsGit(basis, rootDir) && snapshot.task?.taskId) {
        pending.push({
          taskId: snapshot.task.taskId,
          rootDir: rootDir!,
          closeoutGates: gates,
          basis,
        });
      }
      return closeoutReadiness(snapshot, availability, gates, unresolvedCompletionDeliveryStatus(basis));
    },
    ...(deferDelivery
      ? {
          flushDeferredCloseout: (attestationOnly: boolean) => {
            if (pending.length === 0) return false;
            recordReadWorkerDeferredDelivery({ kind: "task-list", attestationOnly, pending });
            return true;
          },
        }
      : {
          prepareCloseout: (snapshots, rootDir) => {
            const judgments = snapshots.map(
              (snapshot) => (probe: Parameters<typeof readCompletionDeliveryStatus>[3]) =>
                readCompletionDeliveryStatus(delivery, snapshot, rootDir, probe),
            );
            git!.prefetch(judgments);
          },
        }),
    blocking: (tasks, relations, state) => blockingOf(tasks, relations, state),
  };
}

/** The delivery judgment reads each task's package once per cut, however many Git rounds it takes. */
function deliveryReadsAtCut(projection: TaskProjectionQueries): TaskProjectionQueries {
  const reads = new Map<string, ReturnType<TaskProjectionQueries["read"]>>();
  return new Proxy(projection, {
    get: (target, property, receiver) =>
      property === "read"
        ? (...args: Parameters<TaskProjectionQueries["read"]>) => {
            const readKey = JSON.stringify(args);
            const known = reads.get(readKey);
            if (known !== undefined) return known;
            const read = target.read(...args);
            reads.set(readKey, read);
            return read;
          }
        : Reflect.get(target, property, receiver),
  });
}

export interface RepoCellCoreInput {
  readonly input: {
    readonly repoId: string;
    readonly ledgerMode?: DaemonRepoMode;
    readonly storage?: import("./repo-cell-types.ts").RepoCellOpenInput["storage"];
    readonly canonicalWriter?: import("./repo-cell-types.ts").RepoCellOpenInput["canonicalWriter"];
    readonly killpoint?: Parameters<typeof makeTaskEventStore>[0]["killpoint"];
    readonly runtimeInstances?: () => readonly RuntimeInstanceSummary[];
    readonly onMaterializationHealthChange?: Parameters<typeof makeTaskEventStore>[0]["onMaterializationHealthChange"];
    readonly onOpenProgress?: (progress: RepoCellAttachProgress) => void;
    readonly recordLifecycle?: DaemonLifecycleRecorder;
  };
  readonly rootDir: string;
  readonly authoredBranch?: string;
  readonly activeWriterEpochFence: (<T>(operation: () => T) => T) | null;
  readonly activeWriterEpochFenceDescriptor: WriterEpochFenceDescriptor | null;
  readonly mode: DaemonRepoMode;
  readonly now: () => string;
  readonly runtimeStream: AgentRuntimeStreamHub;
}

export interface RepoCellCore {
  readonly store: ReturnType<typeof makeTaskEventStore>;
  readonly recovery: {
    readonly status: OperationalStatus.RepoRecoveryStatus;
    readonly elapsedMs: number;
    readonly error?: string;
    readonly errorCode?: string;
  };
  readonly projection: ReturnType<typeof makeTaskProjection>;
  readonly entityActionExecutor: ReturnType<typeof makeEntityActionCatalogExecutor>;
  readonly runtimeReads: ReturnType<typeof makeAgentRuntimeReadModel>;
  readonly service: ReturnType<typeof makeTaskLifecycleService>;
  readonly replica: import("./repo-cell-types.ts").ReplicaCutSource;
}

export async function initializeRepoCell(context: RepoCellCoreInput): Promise<RepoCellCore> {
  let projection: ReturnType<typeof makeTaskProjection> | null = null,
    materializationReader: TaskProjectionReader | null = null;
  const withMaterializationProjection: TaskProjectionReader["withSession"] = (read) => {
    if (!projection) throw new Error("Materialization projection is not open");
    materializationReader ??= makeTaskProjectionReader({
      rootDir: context.rootDir,
      projectionPath: projection.path,
      now: context.now,
    });
    return materializationReader.withSession(read);
  };
  const readMaterializationDocuments = (
    includePolicySkippedPaths: readonly string[] = [],
    afterRevision?: number,
    expectedRevision?: number,
    previouslyMaterializedPaths?: readonly string[],
    reconcileNodePolicy?: boolean,
  ) => {
    if (!projection) return null;
    return withMaterializationProjection((q) => {
      const cut = q.readCut();
      if (cut.status !== "ready" || cut.watermark !== (expectedRevision ?? cut.sourceRevision)) return null;
      return readNodeMaterializationDocuments(
        q,
        reconcileNodePolicy && context.input.storage?.nodeTaskMaterializationPolicy === "none"
          ? "in_flight"
          : (context.input.storage?.nodeTaskMaterializationPolicy ?? "include_done"),
        includePolicySkippedPaths,
        afterRevision,
        previouslyMaterializedPaths,
      );
    });
  };
  prepareDaemonRepoStorage({
    rootDir: context.rootDir,
    repoId: context.input.repoId,
    mode: context.input.ledgerMode ?? context.mode,
    storage: context.input.storage,
  });
  let openProgressSequence = 0;
  context.input.onOpenProgress?.({
    phase: "recovering",
    applied: null,
    total: null,
    watermark: null,
  });
  const writerFence = () => {
    const fence = context.activeWriterEpochFenceDescriptor;
    if (!fence) throw new Error("writer epoch fence is unavailable for canonical acceptance");
    return fence;
  };
  const eventStore = makeTaskEventStore({
    mode: context.input.ledgerMode ?? context.mode,
    withMaterializationProjection,
    canonicalWriter: context.input.canonicalWriter?.({ writerFence }),
    storage: context.input.storage,
    repoId: context.input.repoId,
    rootDir: context.rootDir,
    authoredBranch: context.authoredBranch,
    activationPreflight: activateEmptyCanonicalGeneration,
    killpoint: context.input.killpoint,
    onMaterializationHealthChange: context.input.onMaterializationHealthChange,
    readMaterializationDocuments,
    onOpenProgress: (progress) =>
      context.input.onOpenProgress?.({
        phase: "recovering",
        applied: ++openProgressSequence,
        total: progress.total,
        watermark: null,
      }),
    writerFence: () => {
      const fence = context.activeWriterEpochFenceDescriptor;
      if (!fence) throw new Error("writer epoch fence is unavailable for SQLite acceptance");
      return fence;
    },
    withFollowerFence: (operation) => {
      const fence = context.activeWriterEpochFenceDescriptor;
      return fence ? withFollowerEpochFenceDescriptor(fence, operation) : operation();
    },
    withFollowerFenceAsync: (operation) => {
      const fence = context.activeWriterEpochFenceDescriptor;
      return fence ? withFollowerEpochFenceDescriptorAsync(fence, operation) : operation();
    },
    withAppendFence: (operation) =>
      context.activeWriterEpochFence ? context.activeWriterEpochFence(operation) : operation(),
  });
  const store = guardRepoCellWriteStore(eventStore, context.input.repoId, () => ({
    ...repoCellWriteCoordinates(context.input),
    writerEpoch: context.activeWriterEpochFenceDescriptor?.epoch,
  }));
  const migrationProgressOffset = openProgressSequence;
  let attachRecoveryProgress = migrationProgressOffset;
  try {
    // Historical shape upgrades are accepted through the same fenced writer as every other
    // canonical event. Projection opening is deliberately after this step so a cold rebuild
    // never observes an unregistered retired field.
    if (context.mode !== "remote-edge")
      applyAttachMigrations({
        store,
        now: context.now,
        onProgress: (progress) => {
          attachRecoveryProgress = migrationProgressOffset + progress.applied;
          context.input.onOpenProgress?.({
            phase: "recovering",
            applied: attachRecoveryProgress,
            total: migrationProgressOffset + progress.total,
            watermark: null,
          });
        },
      });
    let recovery: RepoCellCore["recovery"] = { status: "none", elapsedMs: 0 };
    projection = makeTaskProjection({
      storage: context.input.storage,
      rootDir: context.rootDir,
      eventStore: store,
      now: context.now,
      catchUpLimit: coldAttachCatchUpLimit,
      onValidationProgress: (progress) =>
        context.input.onOpenProgress?.({
          phase: "recovering",
          applied: attachRecoveryProgress + progress.applied,
          total: attachRecoveryProgress + progress.total,
          watermark: null,
        }),
      onProgress: (progress) =>
        context.input.onOpenProgress?.({
          phase: "catching-up",
          applied: progress.applied,
          total: progress.total ?? null,
          watermark: progress.watermark,
        }),
    });
    const baseProjection = projection,
      applyProjection = projection.apply,
      closeProjection = projection.close;
    let projectionClosed = false;
    projection = {
      ...baseProjection,
      apply: (event, plan) => {
        const receipt = applyProjection(event, plan);
        queueMicrotask(() => {
          if (!projectionClosed) observeProjectionCommitForCollectWaiters(context.input.repoId, baseProjection, event);
        });
        return receipt;
      },
      close: () => {
        projectionClosed = true;
        materializationReader?.close();
        closeProjection();
      },
    };
    // Attach advances one bounded, complete projection cut. Serving reads never mutates L2; future
    // writer events remain the authority and apply through the normal single-writer path.
    try {
      // Cold attach can replay a large canonical ledger. Yield between bounded batches so the
      // transport can continue serving protocol/status requests while the projection warms.
      if (projection.catchUpAsync) await projection.catchUpAsync();
      else projection.catchUp?.();
      // Opening a reader generation is also a structural probe: a watermark can
      // be current while a persisted snapshot row is corrupt.
      projection.readTaskIndex({ limit: storageReadPolicy.defaultValue.pageSizes.one });
    } catch (error) {
      consumeKnownError(error);
      if (error instanceof ProjectionIdentityMismatchError) {
        // A cache pinning another ledger's digest at this ledger's own revision is discardable
        // damage whose reads fail closed until an explicit rebuild (a restored snapshot produces
        // it). Attach performs that rebuild so the repository opens healed instead of stranded on
        // a repair command the latched cell could never reach.
        projection.rebuild();
        projection.readTaskIndex({ limit: storageReadPolicy.defaultValue.pageSizes.one });
      } else {
        recovery = {
          ...recovery,
          status: "indeterminate",
          error: cellErrorMessage(error),
          errorCode: cellErrorCode(error),
        };
      }
    }
    // Projection is ready; runtime adoption is the next attach stage. Keep this boundary monotonic
    // so the worker heartbeat remains valid while the first adoption publication is pending.
    context.input.onOpenProgress?.({
      phase: "restoring-runtimes",
      applied: 0,
      total: null,
      watermark: null,
    });
    const currentSessionIdentity = (binding: RepoCellBinding) => resolveWriteSessionIdentity(binding, projection!);
    const entityActionExecutor = makeEntityActionCatalogExecutor({
      rootDir: context.rootDir,
      repositoryId: context.input.repoId,
      store,
      projection,
      now: context.now,
      sessionIdentity: currentSessionIdentity,
      readSettings: () => readRepositorySettings(projection!),
      killpoint: context.input.killpoint,
      artifactActions: {
        importEntity: ({ action, binding, authorizationDecision }) =>
          executeArtifactEntityImport({
            rootDir: context.rootDir,
            repositoryId: context.input.repoId,
            action,
            binding,
            store,
            projection: projection!,
            now: context.now,
            authorizationDecision,
            sourceResolution: (
              action as CommandAction & { readonly [artifactImportSourceResolution]?: ArtifactSourceResolution }
            )[artifactImportSourceResolution],
          }),
        mutateEntity: ({ action, binding, authorizationDecision }) =>
          executeArtifactEntityMutation({
            rootDir: context.rootDir,
            repositoryId: context.input.repoId,
            action,
            binding,
            store,
            projection: projection!,
            now: context.now,
            authorizationDecision,
          }),
      },
      resolveDecisionReviewAction: (action) => resolveDecisionReviewAction(context.rootDir, action),
      attachDecisionReviewerArtifact: (bundle, { action, binding }) =>
        attachDecisionReviewerArtifact(bundle, {
          rootDir: context.rootDir,
          projection: projection!,
          action,
          binding,
        }),
      relationDirections: () => relationDirectionRegistry(projection!, context.input.repoId),
      readWorkspaceText: (value, field) => workspaceText(context.rootDir, value, field),
      get nodeTaskMaterializationPolicy() {
        return context.input.storage?.nodeTaskMaterializationPolicy;
      },
    });
    const runtimeReads = makeAgentRuntimeReadModel({
        readAttemptChain: (runtimeSessionId) => readRuntimeAttemptChain(runtimeSessionId, projection!),
        readDispatch: (taskId, dispatchId) => readTaskDispatchSession(projection!, taskId, dispatchId),
        readDispatches: ({ sessions, events, shallow }) =>
          readSessionGroupDispatches({ sessions, events, projection: projection!, ...(shallow ? { shallow } : {}) }),
        projection,
        store,
        rootDir: context.rootDir,
        now: context.now,
      }),
      service = makeTaskLifecycleService({
        eventStore: store,
        projection,
        killpoint: context.input.killpoint,
      }),
      replica = { kick: () => undefined, close: () => undefined, ledgerCut: store.currentCut };
    return {
      store,
      recovery,
      projection,
      entityActionExecutor,
      runtimeReads,
      service,
      replica,
    };
  } catch (error) {
    projection?.close();
    try {
      await store.drain();
    } catch (cleanupError) {
      consumeKnownError(cleanupError);
    }
    throw error;
  }
}

/** The worker binds the host-owned slot to every exclusive turn, including later publications. */
type RepoCellWriteSlot = <T>(work: () => T | PromiseLike<T>) => Promise<T>;
const writeSlotContext = new AsyncLocalStorage<{ slot: RepoCellWriteSlot; queued?: () => void }>();
export function currentRepoCellWriteSlot(): RepoCellWriteSlot | undefined {
  return writeSlotContext.getStore()?.slot;
}
export function withRepoCellWriteSlot<T>(
  slot: RepoCellWriteSlot,
  operation: () => Promise<T>,
  queued?: () => void,
): Promise<T> {
  return writeSlotContext.run({ slot, queued }, operation);
}

export function chainRepoCellWrite<T>(
  tail: Promise<void>,
  work: () => T | PromiseLike<T>,
  options?: {
    readonly queue: RepoCellWriteQueueState;
    readonly label: RepoCellWriteQueueLabel;
    readonly observation?: RepoCellQueueObservation;
    readonly onDequeued?: () => void;
    readonly writeSlot?: <U>(work: () => U | PromiseLike<U>) => Promise<U>;
  },
): Promise<T> {
  const entry: RepoCellWriteQueueEntry | null =
    options === undefined ? null : { label: options.label, appendedAtMs: options.queue.nowMs() };
  // Capture before pushing this turn: the head then is the write blocking this one. Pushing at append
  // time (not at start) keeps a burst queued in one tick attributable to the turn ahead of it.
  if (entry !== null && options?.observation !== undefined && options.observation.head === undefined)
    options.observation.head = captureRepoCellWriteQueueHead(options.queue);
  if (entry !== null && options !== undefined) options.queue.waiting.push(entry);
  // One event-loop turn between serialized writes, so timers and I/O are not starved by a write backlog.
  const turn = tail.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  const context = writeSlotContext.getStore();
  if (options?.writeSlot === undefined || options.writeSlot === context?.slot) context?.queued?.();
  const writeSlot: RepoCellWriteSlot = options?.writeSlot ?? context?.slot ?? (async (work) => await work());
  let turnActive = true;
  return turn
    .then(() => {
      options?.onDequeued?.();
      if (entry !== null && options !== undefined) entry.startedAtMs = options.queue.nowMs();
      const execute = (): T | PromiseLike<T> =>
        options?.queue.exitRecovery
          ? options.queue.exitRecovery(
              () => writeSlot(work),
              () => turnActive,
            )
          : writeSlot(work);
      return writePortExternalObservation.runInWritePort(execute);
    })
    .finally(() => {
      turnActive = false;
      // Slot acquisition can reject an aborted request without ever invoking work().
      if (entry !== null && options !== undefined) remove(entry, options.queue);
    });
}

function remove(entry: RepoCellWriteQueueEntry, queue: RepoCellWriteQueueState): void {
  const index = queue.waiting.indexOf(entry);
  if (index >= 0) queue.waiting.splice(index, 1);
}

/** The oldest appended turn and how long it has run, or null when the queue is idle. */
export function captureRepoCellWriteQueueHead(queue: RepoCellWriteQueueState): RepoCellWriteQueueHead | null {
  const head = queue.waiting[0];
  if (head === undefined) return null;
  return {
    requestId: head.label.requestId,
    command: head.label.command,
    executingMs: head.startedAtMs === undefined ? 0 : Math.max(0, Math.round(queue.nowMs() - head.startedAtMs)),
  };
}
