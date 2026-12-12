import type { RepoCellOperationalContext, RepoCellRuntimeContext, RepoCellApiContext } from "./repo-cell-types.ts";
import { publicPublication } from "./repo-cell-receipts.ts";
import { attachWriteReceiptAcceptance } from "@harness-anything/application/commands";
import { nodeMaterializationStorage } from "./node-materialization-settings.ts";
import { readRuntimeCanAttach } from "./agent-runtime-read.ts";
import { readCanonicalEventPage, taskListQueryFromPayload } from "@harness-anything/application/queries";
import {
  type CanonicalEventReadRequest,
  type TaskProjection,
  type TaskProjectionQueries,
  type TaskProjectionReader,
  type WriteReceiptDraft,
} from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { makeDaemonProjectionReader, makeTaskEventReader } from "@harness-anything/storage";
import { closeReaderQuietly, isPoisonedReaderError, readerIsClosed, releaseReaderQuietly } from "./pg-reader-poison.ts";
import type { FleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { relationDirectionRegistry } from "./artifact-entity-action.ts";
import { workspaceText } from "./repo-cell-packets.ts";
import { resolveDecisionReviewAction } from "./repo-cell-action-parse.ts";
import {
  makeEntityActionCatalogExecutor,
  type EntityActionCatalogRuntimes,
} from "@harness-anything/application/commands";
import { readEntityLocator } from "./entity-locator-read.ts";
import { readEdgeDocWorkspace } from "./fleet-edge-doc-read.ts";
import type { FleetMirrorView } from "./fleet-edge-mirror.ts";
import { withEdgeReadModel } from "./fleet-edge-task-read.ts";
import { readReplicaHealth } from "../fleet-sync/fleet/replica-health.ts";
import { readObserveEventTail } from "./observe-tail.ts";
import { nodeReworkDispatchCandidate } from "./task-return-dispatch.ts";
import { readNodeAutoClaimTaskBasisFromProjection, type NodeAutoClaimTaskBasisQuery } from "./node-auto-claim-basis.ts";
import type { NodeAutoDispatchQuery } from "./node-auto-dispatch.ts";
import { nodeReviewDispatchCandidate } from "./task-review-dispatch.ts";
import { makePersonActionRuntime } from "./person-action-runtime.ts";
import { commandDescriptorForAction } from "./protocol/daemon-protocol-commands.ts";
import type { RepositoryReadFrame } from "./protocol/repository-read-frame.ts";
import { createRepoCellActionContext } from "./repo-cell-action-context.ts";
import { executeRepoReadAction } from "./repo-cell-action-dispatch.ts";
import { completeKbReadImageAction, prepareKbReadImageAction } from "./kb-action.ts";
import { createRepoCellApi, repoCellSynchronousRead } from "./repo-cell-api.ts";
import {
  bindVerifiedExecutorClaim,
  collectTaskAuthorizationAncestry,
  type TaskAuthorizationAncestryCutCache,
} from "./repo-cell-authorization.ts";
import { dispatchRead } from "./repo-cell-command.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import type { RepoCellOpenInput } from "./repo-cell-types.ts";
import { makeRepoCellSettingsState } from "./repo-cell-settings-state.ts";
import { requiredCellText } from "./repo-cell-settlement.ts";
import type { RepoCell, RepoCellBinding, RepoCellStatus, RepoTaskAction } from "./repo-cell-types.ts";
import { repoCellTaskQueryJudgmentsFor } from "./repo-cell.ts";
import { readRepoHomeSummaryFromProjection } from "./home/home-summary-read.ts";
import type { RepoHomeSummaryQuery } from "./home/home-overview-types.ts";
import { readRepoInFlightWork } from "./repo-in-flight-work.ts";
import { repositoryRuntimeReads } from "./repository-runtime-reads.ts";
import { readEdgeViewBlob, readEdgeViewBlobRange } from "./runtime-result-read.ts";
import { makeScheduleActionRuntime } from "./schedule-action-runtime.ts";
import { scheduleOccurrenceSettlementOwner } from "./schedule-runtime-outcome.ts";
import { makeAgentActionRuntime, makeSquadActionRuntime } from "./squad-action-runtime.ts";
import { explainAuthenticationRequired } from "./task-action-explanation-read.ts";
import { makeTaskQueryReadModel } from "./task-query-read.ts";
import { readTaskDeliveryDiffBasis } from "./task-delivery-diff-read.ts";

/** Query-only runtime. Created exclusively inside the bounded reader workers. */
export function makeRepoReadRuntime(
  input: Pick<
    RepoCellOpenInput,
    | "repoId"
    | "rootDir"
    | "userRoot"
    | "storage"
    | "mode"
    | "ledgerMode"
    | "authoredBranch"
    | "now"
    | "runtimeInstances"
    | "fleetRuntimeInstances"
    | "fleetCursorSecret"
  > & {
    readonly edgeConfig?: () => FleetEdgeConfig | null;
    readonly openProjectionReader?: () => TaskProjectionReader;
    readonly openLedgerReader?: () => ReturnType<typeof makeTaskEventReader>;
  },
) {
  input = { ...input, storage: nodeMaterializationStorage(input) };
  type LedgerReader = ReturnType<typeof makeTaskEventReader>;
  const ledgerOptions = {
    mode: input.ledgerMode ?? input.mode,
    repoId: input.repoId,
    rootDir: input.rootDir,
    authoredBranch: input.authoredBranch,
    storage: input.storage,
  };
  let ledgerReader: LedgerReader | null = null;
  let reader: TaskProjectionReader | null = null;
  let cachedRuntime:
    | {
        readonly projection: TaskProjectionQueries;
        readonly api: ReturnType<typeof createRepoCellApi>;
        readonly actionContext: RepoCellOperationalContext;
      }
    | undefined;
  let closed = false;
  const openProjectionReader = (): TaskProjectionReader =>
    input.openProjectionReader?.() ??
    makeDaemonProjectionReader({
      repoId: input.repoId,
      rootDir: input.rootDir,
      storage: input.storage,
      ...(input.now ? { now: input.now } : {}),
    });
  // Drop only the handle that just failed. A newer reader installed for the next request stays put.
  const recycleReader = (expected: TaskProjectionReader): void => {
    if (reader !== expected) return;
    reader = null;
    cachedRuntime = undefined;
    closeReaderQuietly(expected);
  };
  const ensureReader = (): TaskProjectionReader => {
    if (reader !== null && readerIsClosed(reader)) recycleReader(reader);
    reader ??= openProjectionReader();
    return reader;
  };
  const withProjection = <T>(read: (projection: TaskProjectionQueries) => T): T => {
    if (closed) throw cellCodedError("repo_unavailable", "RepoCell reader is closed.");
    const current = ensureReader();
    try {
      const value = current.withSession(read);
      if (readerIsClosed(current)) recycleReader(current);
      return value;
    } catch (error) {
      if (readerIsClosed(current) || isPoisonedReaderError(error)) recycleReader(current);
      throw error;
    }
  };
  const recycleLedger = (expected: LedgerReader): void => {
    if (ledgerReader !== expected) return;
    ledgerReader = null;
    releaseReaderQuietly(() => expected.drain());
  };
  const ensureLedger = (): LedgerReader => {
    if (ledgerReader !== null && readerIsClosed(ledgerReader)) recycleLedger(ledgerReader);
    if (ledgerReader === null) {
      if (closed) throw cellCodedError("repo_unavailable", "RepoCell reader is closed.");
      ledgerReader = input.openLedgerReader?.() ?? makeTaskEventReader(ledgerOptions);
    }
    return ledgerReader;
  };
  const guardLedger = <T>(store: LedgerReader, read: () => T): T => {
    try {
      const value = read();
      if (readerIsClosed(store)) recycleLedger(store);
      return value;
    } catch (error) {
      if (readerIsClosed(store) || isPoisonedReaderError(error)) recycleLedger(store);
      throw error;
    }
  };
  // A long-lived reader is reused so entity-fold caches hit. A poisoned worker is closed and
  // opened again on the next read; an open failure is not cached.
  reader = openProjectionReader();
  const lazyLedgerStore = new Proxy({} as LedgerReader, {
      get: (_target, property) => {
        const store = ensureLedger(),
          value: unknown = Reflect.get(store, property, store);
        if (typeof value !== "function") return value;
        const call = value.bind(store);
        return (...args: readonly unknown[]) => guardLedger(store, () => call(...args));
      },
    }),
    readSession = (runtimeSessionId: string) =>
      withProjection((projection) => projection.readRuntimeSession(runtimeSessionId)),
    query = <T>(read: (projection: TaskProjectionQueries) => T): T => withProjection(read);
  let writerStatus: RepoCellStatus | undefined;
  let taskAuthAncestryCache: TaskAuthorizationAncestryCutCache | undefined;
  const latched = () => "Query-only reader cannot start writer work.";
  const edgeConfig = input.edgeConfig ?? (() => null);
  /**
   * An edge-replica read on an edge is answered from the materialized replica of the center cut, under the
   * replica owner's authorization, and reports where the answer came from (dec_FB7DE6338E7D3D94ED2A4C05A2).
   */
  const edgeViews = new WeakMap<TaskProjectionQueries, FleetMirrorView>();
  const edgeReplicaRead = <T>(
    binding: RepoCellBinding | undefined,
    read: (projection: TaskProjectionQueries, frame: RepositoryReadFrame, view: FleetMirrorView) => T,
    options?: { readonly includeEntries?: boolean },
  ): T => {
    if (closed) throw cellCodedError("repo_unavailable", "RepoCell is closed.");
    const config = edgeConfig();
    if (!config) throw cellCodedError("replica_unavailable", "This edge has no Fleet replica configuration.");
    return withEdgeReadModel(
      {
        viewRoot: config.viewRoot,
        repoId: input.repoId,
        nodeId: config.nodeId,
        principalId: binding?.actor.principal.personId,
        includeEntries: options?.includeEntries ?? false,
        ...(config.maxAgeMs === undefined ? {} : { maxAgeMs: config.maxAgeMs }),
        ...(config.maxLagRevisions === undefined ? {} : { maxLagRevisions: config.maxLagRevisions }),
      },
      (projection, frame, view) => {
        edgeViews.set(projection, view);
        const health = readReplicaHealth(view.viewDir),
          failure = health.modelFailure ?? health.syncFailure,
          framed =
            failure === null
              ? frame
              : {
                  ...frame,
                  warning: [frame.warning, `${failure.code}: ${failure.message}`].filter(Boolean).join(" · "),
                };
        return read(projection, framed, view);
      },
    );
  };
  const edgeReplicaRun = (action: RepoTaskAction, binding: RepoCellBinding) => {
    if (action.kind === "kb-read" && typeof action.mode === "string" && action.mode.trim() === "image") {
      const prepared = edgeReplicaRead(binding, (projection, frame) => {
        const verified = bindVerifiedExecutorClaim({
          action,
          binding,
          projection,
          now: readRuntime(projection).actionContext.now(),
        });
        const stamp = (receipt: WriteReceiptDraft): WriteReceiptDraft => ({
          ...receipt,
          cut: { repoId: input.repoId, ...frame.cut, opId: receipt.opId },
          freshness: frame.freshness,
          ...(frame.warning === null ? {} : { warnings: [...(receipt.warnings ?? []), frame.warning] }),
        });
        return prepareKbReadImageAction(
          readRuntime(projection).actionContext,
          verified.action,
          verified.binding,
          stamp,
        );
      });
      return (prepared.kind === "receipt" ? prepared.receipt : completeKbReadImageAction(prepared)) as Awaited<
        ReturnType<RepoCell["run"]>
      >;
    }
    return edgeReplicaRead(
      binding,
      (projection, frame, view) => {
        const verified = bindVerifiedExecutorClaim({
          action,
          binding,
          projection,
          now: readRuntime(projection).actionContext.now(),
        });
        const stamp = (receipt: WriteReceiptDraft): WriteReceiptDraft => ({
          ...receipt,
          cut: { repoId: input.repoId, ...frame.cut, opId: receipt.opId },
          freshness: frame.freshness,
          ...(frame.warning === null ? {} : { warnings: [...(receipt.warnings ?? []), frame.warning] }),
        });
        if (verified.action.kind === "doc-status" || verified.action.kind === "doc-dry-run")
          return readRuntime(projection).actionContext.withHumanSummary(
            stamp(readEdgeDocWorkspace(input.rootDir, view, projection, verified.action)),
          ) as Awaited<ReturnType<RepoCell["run"]>>;
        return executeReadAtCut(projection, verified.action, verified.binding, stamp);
      },
      { includeEntries: action.kind === "doc-status" || action.kind === "doc-dry-run" },
    );
  };
  type ReadRuntime = NonNullable<typeof cachedRuntime>;
  const readRuntime = (projection: TaskProjectionQueries): ReadRuntime => {
    if (cachedRuntime?.projection === projection) return cachedRuntime;
    const writableProjection = projection as TaskProjection,
      edgeView = edgeViews.get(projection),
      readStore = edgeView
        ? new Proxy({} as ReturnType<typeof makeTaskEventReader>, {
            get: (_target, property) => {
              if (property === "currentCut")
                return () => ({ repoId: input.repoId, revision: edgeView.revision, headDigest: edgeView.headDigest });
              if (property === "readContentBlob") return (sha256: string) => readEdgeViewBlob(edgeView, sha256);
              if (property === "readContentBlobRange")
                return (sha256: string, offset: number, length: number) =>
                  readEdgeViewBlobRange(edgeView, sha256, offset, length);
              throw cellCodedError(
                "replica_unavailable",
                `Replica query requires unmaterialized canonical store operation ${String(property)}.`,
              );
            },
          })
        : lazyLedgerStore,
      unsupportedWrite = (): never => {
        throw cellCodedError("repo_unavailable", "A query-only RepoCell reader cannot start writer work.");
      };
    let actionRuntimes: EntityActionCatalogRuntimes = Object.freeze({});
    const runtimeReads = repositoryRuntimeReads(writableProjection, readStore, input.now, input.rootDir),
      now = input.now ?? (() => new Date().toISOString());
    const runtimeSpawner: RepoCellRuntimeContext["runtimeSpawner"] = {
        prepareWorktree: unsupportedWrite,
        prepareProgress: unsupportedWrite,
        prepareCausalGitHistory: unsupportedWrite,
        spawn: unsupportedWrite,
        spawnTask: unsupportedWrite,
        spawnHandoff: unsupportedWrite,
        spawnCoordinated: unsupportedWrite,
        spawnScheduled: unsupportedWrite,
        spawnScheduledCoordinated: unsupportedWrite,
        adopt: unsupportedWrite,
        cancel: unsupportedWrite,
        steer: unsupportedWrite,
        activeRuntimeSessionIds: () => [],
        activeRuntimeCount: () => 0,
        isRuntimeActive: () => false,
        runtimeHandleActivity: () => null,
        activeDispatchId: () => null,
        activeRuntimeForSelector: () => null,
        flushPendingSteerReceipts: unsupportedWrite,
        shouldPreserveLeaseForThreadWaiting: () => false,
        reconcileTaskThreads: unsupportedWrite,
        inspectTaskThread: () => null,
        isIdle: unsupportedWrite,
        close: unsupportedWrite,
      },
      actionContext = createRepoCellActionContext({
        input: {
          repoId: input.repoId,
          ...(input.userRoot ? { userRoot: input.userRoot } : {}),
          edgeConfig,
          get nodeTaskMaterializationPolicy() {
            return input.storage?.nodeTaskMaterializationPolicy;
          },
          ...(input.runtimeInstances ? { runtimeInstances: input.runtimeInstances } : {}),
          ...(input.fleetRuntimeInstances ? { fleetRuntimeInstances: input.fleetRuntimeInstances } : {}),
        },
        rootDir: input.rootDir,
        now,
        publicPublication,
        getProjection: () => writableProjection,
        getStore: () => readStore,
        getEntityActionExecutor: () => entityActionExecutor,
        getEntityActionRuntimes: () => actionRuntimes,
        getService: unsupportedWrite,
        getSettings: () => settings.read(),
        getRecovery: () => ({
          status: writerStatus?.state === "unavailable" ? "indeterminate" : "none",
          elapsedMs: writerStatus?.recoveryMs ?? 0,
        }),
        getRecoveryUncertain: () => writerStatus?.state === "unavailable",
        setRecoveryUncertain: unsupportedWrite,
      }),
      runtimeContext = Object.assign(actionContext, {
        mode: input.mode ?? "local",
        runtimeSpawner,
      }),
      settings = makeRepoCellSettingsState(actionContext),
      entityActionExecutor = makeEntityActionCatalogExecutor({
        rootDir: input.rootDir,
        repositoryId: input.repoId,
        store: readStore,
        projection: writableProjection,
        now,
        sessionIdentity: unsupportedWrite,
        readSettings: () => settings.readRepository(),
        resolveDecisionReviewAction: (action) => resolveDecisionReviewAction(input.rootDir, action),
        relationDirections: () => relationDirectionRegistry(writableProjection, input.repoId),
        readWorkspaceText: (value, field) => workspaceText(input.rootDir, value, field),
        get nodeTaskMaterializationPolicy() {
          return input.storage?.nodeTaskMaterializationPolicy;
        },
      }),
      operationalContext = Object.defineProperty(runtimeContext, "settings", {
        value: settings,
        writable: true,
        enumerable: true,
        configurable: true,
      }) as RepoCellOperationalContext;
    actionRuntimes = Object.freeze({
      entity: Object.freeze({
        agent: makeAgentActionRuntime(runtimeContext, input.userRoot),
        schedule: makeScheduleActionRuntime(runtimeContext, () => settings.read().worktree),
        person: makePersonActionRuntime(runtimeContext),
        squad: makeSquadActionRuntime(runtimeContext),
      }),
    });
    const context = {
        extracted: operationalContext,
        mode: input.mode ?? "local",
        input: {
          repoId: input.repoId,
          ...(input.userRoot ? { userRoot: input.userRoot } : {}),
          edgeConfig,
          ...(input.fleetCursorSecret ? { fleetCursorSecret: input.fleetCursorSecret } : {}),
          ...(input.runtimeInstances ? { runtimeInstances: input.runtimeInstances } : {}),
          ...(input.fleetRuntimeInstances ? { fleetRuntimeInstances: input.fleetRuntimeInstances } : {}),
        },
        state: "attached",
        rootDir: input.rootDir,
        store: readStore,
        projection: writableProjection,
        now,
        settings,
        ...(edgeView ? {} : { withReadSession: query }),
        runtimeReads,
        dispatchRead,
        requiredCellText,
        cellCodedError,
        latched,
      } as unknown as RepoCellApiContext,
      api = createRepoCellApi(context);
    return (cachedRuntime = { projection, api, actionContext: operationalContext });
  };
  const readAtCut = <M extends Parameters<RepoCell["read"]>[0]>(
    projection: TaskProjectionQueries,
    method: M,
    payload: Readonly<Record<string, unknown>>,
    binding?: RepoCellBinding,
  ): Awaited<ReturnType<RepoCell["read"]>> => {
    // The store, action runtimes, coordinator, and API are worker-owned long-lived readers.
    // The query-only SQLite session still scopes each synchronous read to one completed cut.
    return readRuntime(projection).api[repoCellSynchronousRead](method, payload, binding) as Awaited<
      ReturnType<RepoCell["read"]>
    >;
  };
  const executeReadAtCut = (
    projection: TaskProjectionQueries,
    action: RepoTaskAction,
    binding: RepoCellBinding,
    frame: (receipt: WriteReceiptDraft) => WriteReceiptDraft = (receipt) => receipt,
  ): Awaited<ReturnType<RepoCell["run"]>> => {
    const context = readRuntime(projection).actionContext,
      receipt = executeRepoReadAction(context, action, binding);
    if (receipt instanceof Promise)
      throw new Error(`Query-only action ${action.kind} must complete inside its synchronous read session.`);
    const followers = writerStatus?.receiptFollowers,
      receiptStore = followers
        ? new Proxy(context.store, {
            get: (store, property, receiver) =>
              property === "followerStatus" ? () => followers : Reflect.get(store, property, receiver),
          })
        : context.store,
      settled =
        action.kind === "receipt-show"
          ? attachWriteReceiptAcceptance({ store: receiptStore, projection: context.projection }, action, receipt)
          : receipt;
    return context.withHumanSummary(frame(settled)) as Awaited<ReturnType<RepoCell["run"]>>;
  };
  const runReadAtCut = (projection: TaskProjectionQueries, action: RepoTaskAction, binding: RepoCellBinding) => {
    const verified = bindVerifiedExecutorClaim({
      action,
      binding,
      projection,
      now: readRuntime(projection).actionContext.now(),
    });
    return executeReadAtCut(projection, verified.action, verified.binding);
  };
  const run = (action: RepoTaskAction, binding: RepoCellBinding, status?: RepoCellStatus) => {
    writerStatus = status;
    if (
      input.mode === "remote-edge" &&
      commandDescriptorForAction(action.kind).admission["remote-edge"] === "edge-replica"
    )
      return edgeReplicaRun(action, binding);
    if (action.kind === "kb-read" && typeof action.mode === "string" && action.mode.trim() === "image") {
      const prepared = query((projection) => {
        const verified = bindVerifiedExecutorClaim({
          action,
          binding,
          projection,
          now: readRuntime(projection).actionContext.now(),
        });
        return prepareKbReadImageAction(readRuntime(projection).actionContext, verified.action, verified.binding);
      });
      return (prepared.kind === "receipt" ? prepared.receipt : completeKbReadImageAction(prepared)) as Awaited<
        ReturnType<RepoCell["run"]>
      >;
    }
    return query((projection) => runReadAtCut(projection, action, binding));
  };
  return {
    run,
    readSession,
    readSettlementSession: (runtimeSessionId: string) =>
      withProjection((projection) => projection.readDispatchLifecycle({ by: "session", runtimeSessionId })),
    canAttach: (session: NonNullable<ReturnType<typeof readSession>>) =>
      query((projection) => readRuntimeCanAttach(projection, session)),
    explainBasis: (payload: Readonly<Record<string, unknown>>, binding?: RepoCellBinding) => {
      const read = (projection: TaskProjectionQueries) => ({
        revision: projection.readCut().sourceRevision,
        binding: bindVerifiedExecutorClaim({
          action: { kind: "entity-action-explain", executor: payload.executor },
          binding: binding ?? explainAuthenticationRequired(),
          projection,
          now: readRuntime(projection).actionContext.now(),
        }).binding,
      });
      return input.mode === "remote-edge" ? edgeReplicaRead(binding, read) : query(read);
    },
    read: <M extends Parameters<RepoCell["read"]>[0]>(
      method: M,
      payload: Readonly<Record<string, unknown>> = {},
      binding?: RepoCellBinding,
      revision?: number,
    ): Awaited<ReturnType<RepoCell["read"]>> => {
      if (method === "repo.events.read") {
        const generation =
            typeof lazyLedgerStore.ledgerMetadata === "function" ? lazyLedgerStore.ledgerMetadata().generation : 0,
          page = readCanonicalEventPage(lazyLedgerStore, input.repoId, payload as unknown as CanonicalEventReadRequest);
        return {
          ...page,
          cursor: {
            repoId: input.repoId,
            generation,
            workspaceRevision: page.nextAfterRevision,
            eventSequence: page.nextAfterRevision,
          },
          snapshotHighWatermark: page.headRevision,
        } as never;
      }
      if (method === "repo.entity.locator.read")
        return readEntityLocator({
          rootDir: input.rootDir,
          locatorKind: requiredCellText(payload.locatorKind, "locatorKind"),
          locatorValue: requiredCellText(payload.locatorValue, "locatorValue"),
        }) as never;
      const checkRevision = (projection: TaskProjectionQueries) => {
        if (revision !== undefined && projection.readCut().sourceRevision !== revision)
          throw cellCodedError(
            "projection_pending",
            "Repository cut changed while resolving live action permissions; retry the explanation.",
          );
      };
      if (method === "repo.tasks.deliveryDiff.read") {
        const readBasis = (projection: TaskProjectionQueries) => {
          checkRevision(projection);
          return readTaskDeliveryDiffBasis(input.rootDir, projection, requiredCellText(payload.taskId, "taskId"));
        };
        return (
          input.mode === "remote-edge"
            ? edgeReplicaRead(binding, (projection, frame) => ({ ...readBasis(projection), ...frame }))
            : query(readBasis)
        ) as never;
      }
      if (input.mode === "remote-edge" && method !== "repo.agent.skills.list")
        return edgeReplicaRead(binding, (projection, frame) => {
          checkRevision(projection);
          return { ...readAtCut(projection, method, payload, binding), ...frame };
        }) as never;
      if (
        method === "repo.tasks.list" &&
        payload.attestationOnly !== true &&
        payload.scopePersonId === undefined &&
        payload.filterPersonId === undefined &&
        payload.filterNodeId === undefined
      )
        return query((projection) =>
          makeTaskQueryReadModel({
            rootDir: input.rootDir,
            projection: projection as TaskProjection,
            readPinnedEntities: projection.listPinnedEntities,
            judgments: repoCellTaskQueryJudgmentsFor(projection),
          }).guiTasks(taskListQueryFromPayload(payload, cellCodedError)),
        ) as never;
      if (method === "repo.tasks.document.read") {
        // This handler owns its sessions: live bytes need a fresh lease cut after IO, which a
        // nested session would pin to the old snapshot (and PostgreSQL forbids nesting).
        const api = query((projection) => {
          checkRevision(projection);
          return readRuntime(projection).api;
        });
        return api[repoCellSynchronousRead](method, payload, binding) as never;
      }
      return query((projection) => {
        checkRevision(projection);
        return readAtCut(projection, method, payload, binding);
      }) as never;
    },
    readDispatchLifecycle: (inputQuery: import("@harness-anything/kernel").DispatchLifecycleQuery) =>
      query((projection) => projection.readDispatchLifecycle(inputQuery)),
    readEventWitness: (revision: number) => query((projection) => projection.readEventWitness(revision)),
    readPeerRequest: (requestId: string, binding?: RepoCellBinding) => {
      const readOne = (projection: TaskProjectionQueries) => {
        const result = projection.readPeerRequests({ by: "id", requestId });
        return result.status === "ready" ? (result.requests[0] ?? null) : null;
      };
      return input.mode === "remote-edge"
        ? edgeReplicaRead(binding, (projection) => readOne(projection))
        : query(readOne);
    },
    taskIdForDocumentPath: (logicalPath: string) =>
      query((projection) => projection.taskIdForDocumentPath(logicalPath)),
    readTaskAuthorizationMetadata: (taskIds: readonly string[]) =>
      taskIds.length === 0
        ? []
        : query((projection) =>
            projection
              .readTaskIndex({ taskIds })
              .rows.map(({ taskId, parentTaskId, taskClass }) => ({ taskId, parentTaskId, taskClass })),
          ),
    readTaskAuthorizationAncestry: (taskIds: readonly string[]) =>
      taskIds.length === 0
        ? []
        : query((projection) => {
            const collected = collectTaskAuthorizationAncestry(projection, taskIds, taskAuthAncestryCache);
            taskAuthAncestryCache = collected.cache;
            return collected.rows;
          }),
    readNodeAutoClaimAssignments: (binding?: RepoCellBinding) => {
      const readAssignments = (projection: TaskProjectionQueries) => {
        const graph = readAtCut(
          projection,
          "repo.triadic.relationGraph",
          {
            facet: "edges",
            relationType: "assigned-to",
            state: "active",
            limit: storageReadPolicy.defaultValue.pageSizes.standard,
          },
          binding,
        ) as { readonly edges: readonly import("./repo-cell-types.ts").RepoCellAutoClaimRelation[] };
        return graph.edges.map((relation) => ({
          relation,
          assignedByPersonId:
            relation.workspaceRevision === null
              ? null
              : (projection.readEventWitness(relation.workspaceRevision)?.actor.principal.personId ?? null),
        }));
      };
      return input.mode === "remote-edge"
        ? edgeReplicaRead(binding, (projection) => readAssignments(projection))
        : query(readAssignments);
    },
    readNodeAutoClaimTaskBasis: (basisQuery: NodeAutoClaimTaskBasisQuery) =>
      query((projection) => readNodeAutoClaimTaskBasisFromProjection(projection, basisQuery)),
    readHomeSummary: (summaryQuery: RepoHomeSummaryQuery, binding?: RepoCellBinding) => {
      const readSummary = (projection: TaskProjectionQueries) =>
        readRepoHomeSummaryFromProjection({
          projection,
          readAgenda: (payload, readBinding) =>
            readAtCut(projection, "repo.agenda.read", payload, readBinding) as never,
          readSessionGroups: (selector) =>
            (
              readAtCut(
                projection,
                "repo.projection.read",
                { name: "runtime-session-groups", facet: "groups", ...selector },
                binding,
              ) as { readonly projection: import("./agent-runtime-contract.ts").AgentRuntimeSessionGroupsResult }
            ).projection,
          query: summaryQuery,
          binding,
        });
      return input.mode === "remote-edge"
        ? edgeReplicaRead(binding, (projection) => readSummary(projection))
        : query(readSummary);
    },
    readNodeAutoDispatchCandidates: (dispatchQuery: NodeAutoDispatchQuery) =>
      query((projection) => {
        const cell = readRuntime(projection).actionContext,
          rows: import("@harness-anything/kernel").TaskProjectionListRow[] = [];
        for (const status of dispatchQuery.kind === "center-review-fallback"
          ? (["in_review"] as const)
          : (["in_review", "active"] as const)) {
          let cursor: string | undefined;
          while (true) {
            const page = projection.list({
              status,
              activePackagesOnly: true,
              presentationStatus: false,
              decisionRelationsOnly: true,
              limit: storageReadPolicy.defaultValue.pageSizes.standard,
              ...(cursor ? { cursor } : {}),
            });
            rows.push(...page.rows);
            const next = page.page?.nextCursor;
            if (!next) break;
            cursor = next;
          }
        }
        return rows.flatMap((row) => {
          const taskId = row.taskId;
          const review =
            dispatchQuery.kind === "center-review-fallback"
              ? nodeReviewDispatchCandidate(cell, {
                  taskId,
                  centerFallback: true,
                  taskRow: row,
                })
              : nodeReviewDispatchCandidate(cell, {
                  taskId,
                  requiredNodeId: dispatchQuery.nodeId,
                  taskRow: row,
                });
          if (review) return [review];
          if (dispatchQuery.kind === "center-review-fallback") return [];
          const rework = nodeReworkDispatchCandidate(cell, {
            taskId,
            requiredNodeId: dispatchQuery.nodeId,
            taskRow: row,
          });
          return rework ? [rework] : [];
        });
      }),
    observeTail: (
      payload: Parameters<RepoCell["observeTail"]>[0],
      _daemon: Parameters<RepoCell["observeTail"]>[1],
      binding?: RepoCellBinding,
    ) => {
      if (input.mode === "remote-edge" && (payload as { kind?: string })?.kind === "events")
        return Promise.resolve(
          edgeReplicaRead(binding, (projection, frame) => ({
            ...readObserveEventTail({
              repoId: input.repoId,
              rootDir: input.rootDir,
              mode: "remote-edge",
              projection: projection as TaskProjection,
              payload,
            }),
            ...frame,
          })),
        );
      return Promise.resolve(
        query((projection) =>
          readObserveEventTail({
            repoId: input.repoId,
            rootDir: input.rootDir,
            mode: input.mode ?? "local",
            projection: projection as TaskProjection,
            payload,
          }),
        ),
      );
    },
    scheduleOccurrenceSettlementOwner: (dispatchId: string | undefined) =>
      query((projection) => scheduleOccurrenceSettlementOwner(projection, dispatchId)),
    inFlightWork: (queueDepth: number) =>
      query((projection) => readRepoInFlightWork({ projection, repoId: input.repoId, queueDepth })),
    close: async () => {
      closed = true;
      taskAuthAncestryCache = undefined;
      cachedRuntime = undefined;
      const projection = reader;
      const ledger = ledgerReader;
      reader = null;
      ledgerReader = null;
      closeReaderQuietly(projection);
      await ledger?.drain();
    },
  };
}
