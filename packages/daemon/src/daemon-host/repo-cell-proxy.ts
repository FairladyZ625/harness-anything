import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import {
  createPostgresPool,
  resolvePostgresEventStoreScope,
  withPgProjectionReadSession,
} from "@harness-anything/storage/pg/read-only";
import {
  canonicalEventReadRequest,
  consumeKnownError,
  type CanonicalEventPage,
  type TaskProjection,
} from "@harness-anything/kernel";
import { nodeLocalWriteCommandTopology } from "@harness-anything/preset/internal/preset-command-contract";
import { acquireRepoStorageLock, supportsPooledReadRuntimeCache } from "@harness-anything/storage";
import { readFleetBackup } from "./repo-cell-fleet-backup.ts";
import path from "node:path";
import { createAutoPollCache, type NodeAutoDispatchCandidate } from "./node-auto-dispatch.ts";
import type { makeRepoReadRuntime } from "./repo-read-runtime.ts";
import { makeCanonicalEventWait } from "./canonical-event-wait.ts";
import { makeAgentRuntimeStreamHub } from "./agent-runtime-stream.ts";
import { readFleetEdgeConfig } from "./client/fleet-edge-config.ts";
import { daemonUserRoot } from "./client/local-daemon-target.ts";
import {
  readReplicaGeneration,
  replicaQuarantinePresent,
  requireReplicaRead,
} from "../fleet-sync/fleet/replica-generation.ts";
import { readReplicaHealth, subscribeReplicaHealthChange } from "../fleet-sync/fleet/replica-health.ts";
import { commandDescriptorForAction, repoCellExecutionForAction } from "./protocol/daemon-protocol-commands.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import { acquireWorkspaceLock, causeClassOf } from "./repo-cell-lock.ts";
import type { RepoCellOpenInput } from "./repo-cell-types.ts";
import { operationId } from "./repo-cell-proof.ts";
import { failed } from "./repo-cell-settlement.ts";
import type { RepoCell, RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";
import { admitRepoMode } from "./repo-mode.ts";
import {
  REPO_READ_WORKERS,
  REPO_READ_QUEUE_LIMIT,
  openRepoReadClient,
  type RepoReadWorkerFactory,
} from "./repo-read-pool.ts";
import { readObserveTail } from "./observe-tail.ts";
import { runtimeOutcomeRecheckMs, runtimeOutcomeSettled } from "./runtime-settlement.ts";
import { preparePersonActionExplanationBinding } from "./task-action-explanation-read.ts";
import { openTerminalHost } from "./terminal-host.ts";
import {
  writeTerminalAttach,
  writeTerminalAttachEvent,
  writeTerminalControlReceipt,
  writeTerminalDetachAck,
  writeTerminalInputAck,
  writeTerminalSessionList,
} from "./gui-s3-control.ts";
import { openWriterSupervisor, type WriterRequestTimeoutOptions } from "./writer-supervisor.ts";
import { closeFleetMirrorCaches } from "./fleet-edge-mirror.ts";

const writerAttached = (cell: { readonly state: string }): boolean => cell.state === "attached";
const DEFAULT_WRITER_REQUEST_TIMEOUT_MS = 60_000;
const UNBOUNDED_LONG_WRITE_KINDS = new Set(["projection-rebuild", "entity-import", "repo-restore"]);
const STAGED_LONG_PREP_WRITE_KINDS = new Set([
  "task-start",
  "task-submit",
  "task-settle",
  "task-push",
  "task-dispatch-review",
  "task-pr-rerun-failed",
  "task-pr-update-branch",
  "task-land",
  "script-run",
]);

function timeoutOptionsForAction(
  kind: string,
  explicitTimeoutMs: number | undefined,
): WriterRequestTimeoutOptions | undefined {
  if (explicitTimeoutMs !== undefined) return undefined;
  if (UNBOUNDED_LONG_WRITE_KINDS.has(kind)) return { requestTimeoutMs: null, slotTimeoutMs: null };
  if (STAGED_LONG_PREP_WRITE_KINDS.has(kind))
    return { requestTimeoutMs: null, slotTimeoutMs: DEFAULT_WRITER_REQUEST_TIMEOUT_MS };
  return undefined;
}

/** Host-side RepoCell boundary: admission, bounded read RPC, writer proxy and live streams. */
export async function openRepoCellProxy(
  input: RepoCellOpenInput & { readonly onStatus?: (status: ReturnType<RepoCell["status"]>) => void },
  options: {
    readonly createReadWorker?: RepoReadWorkerFactory;
    readonly createWriterWorker?: NonNullable<Parameters<typeof openWriterSupervisor>[1]>["createWorker"];
    readonly requestTimeoutMs?: number;
  } = {},
): Promise<RepoCell> {
  const lock = await acquireRepoStorageLock(input.storage, () => acquireWorkspaceLock(input.rootDir));
  const eventWait = makeCanonicalEventWait();
  const dispatchCache = createAutoPollCache<readonly NodeAutoDispatchCandidate[]>((rows) => rows.length === 0);
  let relayRuntimeSignal: NonNullable<RepoCellOpenInput["onRuntimeSignal"]> = () => undefined;
  // Orchestration waiters (runtime batch, agent create, sessions.await) park on these sets; an exit
  // signal or outcome notification re-checks the domain settle predicate. Activity and heartbeat
  // signals change no settle input, and waking every parked wait for each provider frame turned the
  // host thread into a re-read loop proportional to provider output times parked waits.
  const outcomeWaiters = new Map<string, Set<() => void>>(),
    signalWaiters = new Set<() => void>(),
    pokeSignalWaiters = (): void => {
      runtimeSignalVersion++;
      const waiters = [...signalWaiters];
      signalWaiters.clear();
      for (const waiter of waiters) waiter();
    },
    pokeOutcomeWaiters = (runtimeSessionId: string | undefined): void => {
      pokeSignalWaiters();
      if (typeof runtimeSessionId !== "string") return;
      const waiters = [...(outcomeWaiters.get(runtimeSessionId) ?? [])];
      outcomeWaiters.delete(runtimeSessionId);
      for (const waiter of waiters) waiter();
    };
  // Read per use: the first `ha daemon fleet edge sync` writes fleet-edge.json after this cell opened.
  const userRoot = input.userRoot ?? input.runtimeDaemonRoute?.userRoot ?? daemonUserRoot();
  const edgeConfig = () => (input.mode === "remote-edge" ? readFleetEdgeConfig(userRoot, input.repoId) : null);
  const edgeReplicaViewDir = (): string | null => {
    const config = edgeConfig();
    if (!config) return null;
    const viewRoot = path.isAbsolute(config.viewRoot) ? config.viewRoot : path.resolve(input.rootDir, config.viewRoot);
    return path.join(viewRoot, "repos", input.repoId, "views", config.nodeId);
  };
  const requireEdgeAccess = (viewDir = edgeReplicaViewDir()): void => {
    if (viewDir !== null) requireReplicaRead(viewDir);
  };
  let runtimeSignalVersion = 0;
  const liveRuntimeStates = new Map<string, { readonly processAlive: boolean; readonly outputAtMs: number }>();
  const mapDelete = Map.prototype.delete;
  const recordLiveRuntimeState = (runtimeSessionId: string, processAlive: boolean): void => {
    liveRuntimeStates.set(runtimeSessionId, { processAlive, outputAtMs: Date.now() });
    if (liveRuntimeStates.size > 256) {
      for (const [sid, state] of liveRuntimeStates) {
        if (!state.processAlive) mapDelete.call(liveRuntimeStates, sid);
        if (liveRuntimeStates.size <= 128) break;
      }
    }
  };
  let replicaOnly = false;
  let lastPublishedReplicaStatus: ReturnType<RepoCell["status"]> | null = null;
  let refreshReplicaStatusFn: (() => ReturnType<RepoCell["status"]>) | undefined;
  let unsubscribeReplicaHealth: (() => void) | undefined;
  let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>>;
  try {
    supervisor = await openWriterSupervisor(
      {
        ...input,
        userRoot,
        onRuntimeOutcome: (event) => {
          if (typeof event.payload.runtimeSessionId === "string")
            recordLiveRuntimeState(event.payload.runtimeSessionId, false);
          pokeOutcomeWaiters(event.payload.runtimeSessionId);
          input.onRuntimeOutcome?.(event);
        },
        onRuntimeSignal: (runtimeSessionId, signal) => {
          recordLiveRuntimeState(runtimeSessionId, signal.type !== "exit");
          relayRuntimeSignal(runtimeSessionId, signal);
          if (signal.type === "exit") pokeOutcomeWaiters(runtimeSessionId);
          input.onRuntimeSignal?.(runtimeSessionId, signal);
        },
        onAttemptTerminal: (terminal) => {
          if (typeof terminal.runtimeSessionId === "string") recordLiveRuntimeState(terminal.runtimeSessionId, false);
          input.onAttemptTerminal?.(terminal);
        },
      },
      {
        createWorker: options.createWriterWorker,
        requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_WRITER_REQUEST_TIMEOUT_MS,
        ...(options.requestTimeoutMs !== undefined ? { slotTimeoutMs: options.requestTimeoutMs } : {}),
        onAttachStatus: input.onStatus,
        onPublishedStatus: (status) => {
          eventWait.observeCommit(status.ledgerRevision);
          input.onStatus?.(status);
        },
        ...(input.onMetricsStatus ? { onMetricsStatus: input.onMetricsStatus } : {}),
      },
    );
  } catch (error) {
    // An edge answers replica reads even when its own runtime ledger cannot attach; its writer
    // state reports that failure, and every write rejects with it.
    const initialEdgeConfig = edgeConfig();
    if (initialEdgeConfig === null) {
      await lock.close();
      throw error;
    }
    replicaOnly = true;
    consumeKnownError(error);
    const lastError = error instanceof Error ? error.message : String(error),
      baseStatus = () => ({
        repoId: input.repoId,
        rootDir: input.rootDir,
        mode: "remote-edge" as const,
        state: "unavailable" as const,
        generation: null,
        queueDepth: null,
        recoveryMs: null,
        materialization: null,
        lastError,
        causeClass: causeClassOf(error),
      }),
      publishReplicaSnapshot = (next: ReturnType<RepoCell["status"]>): ReturnType<RepoCell["status"]> => {
        const prev = lastPublishedReplicaStatus;
        lastPublishedReplicaStatus = next;
        const changed =
          prev === null ||
          prev.state !== next.state ||
          prev.generation !== next.generation ||
          prev.projectionReadable !== next.projectionReadable ||
          prev.lastError !== next.lastError ||
          prev.causeClass !== next.causeClass;
        if (changed) {
          input.onMetricsStatus?.(next);
          if (prev === null || prev.state !== next.state) input.onStatus?.(next);
        }
        return next;
      },
      replicaStatus = () => {
        const viewDir = edgeReplicaViewDir();
        if (viewDir === null) return publishReplicaSnapshot(baseStatus());
        if (replicaQuarantinePresent(viewDir)) {
          const denial = cellCodedError("authorization_denied", "The local replica is quarantined.");
          return publishReplicaSnapshot({
            ...baseStatus(),
            lastError: denial.message,
            causeClass: causeClassOf(denial),
          });
        }
        const generation = readReplicaGeneration(viewDir),
          health = readReplicaHealth(viewDir),
          failure = health.modelFailure ?? health.syncFailure;
        // A center-token/network failure affects synchronization, not the readability of a
        // generation already installed on this edge. Keep it on replica read warnings; only a
        // model failure makes that generation unavailable to repository reads.
        if (generation !== null && health.modelFailure === null) {
          return publishReplicaSnapshot({
            ...baseStatus(),
            state: "attached" as const,
            projectionReadable: true,
            generation: generation.metadata.ledgerGeneration,
            lastError: null,
            causeClass: null,
          });
        }
        if (failure !== null) {
          return publishReplicaSnapshot({
            ...baseStatus(),
            lastError: failure.message,
            causeClass: causeClassOf(Object.assign(new Error(failure.message), { code: failure.code })),
          });
        }
        return publishReplicaSnapshot(baseStatus());
      },
      rejectWrite = async (): Promise<never> => {
        throw cellCodedError("repo_unavailable", lastError);
      };
    replicaStatus();
    supervisor = {
      status: replicaStatus,
      request: rejectWrite,
      control: rejectWrite,
      bootstrapReceipt: () => undefined,
      ledgerCut: () => null,
      close: async () => undefined,
    };
  }
  if (replicaOnly) {
    refreshReplicaStatusFn = () => {
      if (closed) {
        return {
          ...(lastPublishedReplicaStatus ?? supervisor.status()),
          state: "closed" as const,
          queueDepth: 0,
          projectionWatermark: undefined,
          ledgerRevision: undefined,
        };
      }
      return supervisor.status();
    };
    const viewDir = edgeReplicaViewDir();
    if (viewDir !== null) {
      unsubscribeReplicaHealth = subscribeReplicaHealthChange(viewDir, () => {
        if (!closed) supervisor.status();
      });
    }
  }
  let reads = openRepoReadClient(input, options.createReadWorker);
  let readerTransition: Promise<void> | null = null;
  const admitRead = (method: string, args: readonly unknown[]) => {
    if (closed) throw cellCodedError("repo_unavailable", "RepoCell is closed.");
    const viewDir = edgeReplicaViewDir();
    requireEdgeAccess(viewDir);
    const status = supervisor.status();
    const observeEvents = method === "observeTail" && (args[0] as { kind?: unknown } | null)?.kind === "events";
    const independent =
      (method === "run" && (args[0] as { kind: string }).kind === "receipt-show") ||
      (method === "read" && args[0] === "repo.entity.locator.read") ||
      (method === "observeTail" && !observeEvents);
    const replicaRead =
      input.mode === "remote-edge" &&
      ((method === "read" && args[0] !== "repo.agent.skills.list") ||
        method === "explainBasis" ||
        method === "readNodeAutoClaimAssignments" ||
        method === "readHomeSummary" ||
        method === "readFleetLeases" ||
        observeEvents ||
        (method === "run" &&
          commandDescriptorForAction((args[0] as { kind: string }).kind).admission["remote-edge"] === "edge-replica"));
    if (
      !independent &&
      !replicaRead &&
      !writerAttached(status) &&
      !(status.state === "unavailable" && status.projectionReadable === true)
    )
      throw cellCodedError("repo_unavailable", status.lastError ?? "RepoWriterCell is not ready.");
    return viewDir;
  };
  const query = async <T>(
    method: string,
    args: readonly unknown[] = [],
    binding?: RepoCellBinding,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (readerTransition) await readerTransition;
    const viewDir = admitRead(method, args);
    const result = await reads.request<T>(method, args, binding, signal);
    requireEdgeAccess(viewDir);
    return result;
  };
  // The host must resolve lease-only node owners between the two projection reads.
  // Never park a synchronous reader worker waiting for the identity service.
  const storage = input.storage;
  let fleetPool: ReturnType<typeof createPostgresPool> | undefined;
  const withFleetProjection: RepoCell["withFleetProjection"] =
    input.mode !== "remote-edge" &&
    supportsPooledReadRuntimeCache(storage) &&
    storage !== undefined &&
    "connectionString" in storage
      ? async (read, signal) => {
          signal?.throwIfAborted();
          if (readerTransition) await readerTransition;
          admitRead("readFleetLeases", []);
          const timeout = storageReadPolicy.defaultValue.deadlines.query,
            deadline = AbortSignal.timeout(timeout);
          if (!fleetPool) {
            fleetPool = createPostgresPool(storage.connectionString, {
              max: REPO_READ_WORKERS,
              statement_timeout: timeout,
              connectionTimeoutMillis: timeout,
            });
            fleetPool.on("error", consumeKnownError);
          }
          if (fleetPool.waitingCount >= REPO_READ_QUEUE_LIMIT)
            throw cellCodedError("read_overloaded", "Repository read queue is full; retry the read.");
          return withPgProjectionReadSession(
            fleetPool,
            {
              repoId: input.repoId,
              scope: resolvePostgresEventStoreScope(storage.scope),
              signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
              deadlineAt: Date.now() + timeout,
              pinCut: true,
            },
            read,
          );
        }
      : undefined;
  const readSession = (runtimeSessionId: string) =>
    query<import("@harness-anything/kernel").RuntimeSession | null>("readSession", [runtimeSessionId]);
  const runtime = makeAgentRuntimeStreamHub({
    repoId: input.repoId,
    readSession,
    canAttach: (session) => query<boolean>("canAttach", [session]),
    ...(input.now ? { now: () => new Date(input.now!()) } : {}),
  });
  const terminalHost = openTerminalHost({
    repoId: input.repoId,
    rootDir: input.rootDir,
    daemonGeneration: supervisor.status().generation ?? Date.now() * 1_000 + (process.pid % 1_000),
    ...(input.now ? { now: input.now } : {}),
    writers: {
      sessionList: writeTerminalSessionList,
      controlReceipt: writeTerminalControlReceipt,
      inputAck: writeTerminalInputAck,
      detachAck: writeTerminalDetachAck,
      attach: writeTerminalAttach,
      attachEvent: writeTerminalAttachEvent,
    },
  });
  const replica = { kick: () => undefined, close: () => undefined, ledgerCut: supervisor.ledgerCut };
  const latched = () => supervisor.status().lastError ?? "RepoCell is unavailable.";
  relayRuntimeSignal = runtime.publish;
  let closed = false;
  const requestWriter: typeof supervisor.request = async <T>(...args: Parameters<typeof supervisor.request>) => {
    requireEdgeAccess();
    return supervisor.request<T>(...args);
  };
  let latestCatalogSettings: import("@harness-anything/kernel").SettingsV1 | undefined;
  let catalogPromise: Promise<ReturnType<typeof import("./gui-catalog.ts").openGuiCatalog>> | undefined;
  const withCatalog = async <T>(
    runCatalog: (catalog: ReturnType<typeof import("./gui-catalog.ts").openGuiCatalog>) => Promise<T>,
  ): Promise<T> => {
    const read = await query<
      import("./protocol/daemon-protocol-results.ts").DaemonGuiReadResultMap["repo.settings.read"]
    >("read", ["repo.settings.read", {}]);
    latestCatalogSettings = read.settings;
    const catalog = await (catalogPromise ??= import("./gui-catalog.ts").then(({ openGuiCatalog }) =>
      openGuiCatalog({
        repoId: input.repoId,
        rootDir: input.rootDir,
        readSettings: () => latestCatalogSettings!,
        ...(input.now ? { now: input.now } : {}),
      }),
    ));
    return runCatalog(catalog);
  };
  const run: RepoCell["run"] = async (action, binding, signal) => {
    if (closed)
      return {
        outcome: "op_rejected",
        opId: operationId(action, binding, input.repoId, 0),
        code: "repo_unavailable",
      } as never;
    if (input.mode === "remote-edge" && action.kind === "receipt-show")
      return failed(
        operationId(action, binding, input.repoId, 0),
        cellCodedError(
          "replica_unavailable",
          "Canonical acceptance and follower progress belong to the center writer, not this edge runtime ledger.",
        ),
      ) as Awaited<ReturnType<RepoCell["run"]>>;
    if (
      repoCellExecutionForAction(action.kind) === "query-only" &&
      !(action.kind === "receipt-show" && action.waitFor !== undefined) &&
      !(action.kind === "runtime-collect" && action.waitEvent === true)
    ) {
      try {
        return await query("run", [action, supervisor.status()], binding, signal);
      } catch (error) {
        return failed(operationId(action, binding, input.repoId, 0), error) as Awaited<ReturnType<RepoCell["run"]>>;
      }
    }
    // Writes must yield once so a close started in the same turn wins admission.
    await Promise.resolve();
    if (closed)
      return {
        outcome: "op_rejected",
        opId: "closed",
        code: "repo_unavailable",
      } as never;
    try {
      requireEdgeAccess();
    } catch (error) {
      return failed(operationId(action, binding, input.repoId, 0), error) as Awaited<ReturnType<RepoCell["run"]>>;
    }
    if (action.kind === "projection-rebuild") return rebuildProjection(action, binding, signal);
    return requestWriter(
      "run",
      { action },
      binding,
      signal,
      timeoutOptionsForAction(action.kind, options.requestTimeoutMs),
    );
  };
  const rebuildProjection = (
    action: RepoTaskAction,
    binding: RepoCellBinding,
    signal?: AbortSignal,
  ): ReturnType<RepoCell["run"]> => {
    const previous = readerTransition,
      operation = (async () => {
        if (previous) await previous;
        const currentReads = reads;
        // Reader workers cache SQLite connections independently of the writer. They must release
        // those handles before the rebuild replaces task.sqlite, otherwise Windows refuses the
        // delete even though the writer projection owner has been closed.
        try {
          await currentReads.close();
          return (await requestWriter(
            "run",
            { action },
            binding,
            signal,
            timeoutOptionsForAction(action.kind, options.requestTimeoutMs),
          )) as Awaited<ReturnType<RepoCell["run"]>>;
        } finally {
          if (!closed) reads = openRepoReadClient(input, options.createReadWorker);
        }
      })(),
      barrier = operation.then(
        () => undefined,
        () => undefined,
      );
    readerTransition = barrier;
    return operation.finally(() => {
      if (readerTransition === barrier) readerTransition = null;
    });
  };
  const admitTerminalWrite = (binding: RepoCellBinding): void => {
    requireEdgeAccess();
    const admission = admitRepoMode(input.mode ?? "local", nodeLocalWriteCommandTopology, binding.source);
    if (!admission.ok) throw cellCodedError(admission.code, admission.nextAction);
    if (closed || supervisor.status().state !== "attached")
      throw cellCodedError("repo_unavailable", "RepoWriterCell is unavailable.");
  };
  const terminal: RepoCell["terminal"] = {
    list: terminalHost.list,
    attach: terminalHost.attach,
    detach: terminalHost.detach,
    close: terminalHost.close,
    spawn: (payload, binding) => {
      admitTerminalWrite(binding);
      return terminalHost.spawn(payload);
    },
    spawnTrusted: (launch, binding) => {
      admitTerminalWrite(binding);
      return terminalHost.spawnTrusted(launch);
    },
    input: (payload, binding) => {
      admitTerminalWrite(binding);
      return terminalHost.input(payload);
    },
    resize: (payload, binding) => {
      admitTerminalWrite(binding);
      return terminalHost.resize(payload);
    },
    terminate: (payload, binding) => {
      admitTerminalWrite(binding);
      return terminalHost.terminate(payload);
    },
  };
  return {
    scheduleOccurrenceSettlementOwner: (dispatchId) => query("scheduleOccurrenceSettlementOwner", [dispatchId]),
    hasBuiltinExecutor: (claimFence) => requestWriter("hasBuiltinExecutor", { claimFence }),
    get bootstrapReceipt() {
      return supervisor.bootstrapReceipt() as RepoCell["bootstrapReceipt"];
    },
    run,
    writeResidentCeoProfilesJson: async (serialized, binding) => {
      if (binding.actor.executor !== null)
        throw cellCodedError("authorization_denied", "Resident CEO profiles require a person principal.");
      await requestWriter("run", { action: { kind: "settings-update", residentCeoProfilesJson: serialized } }, binding);
    },
    recordReviewDispatchFailure: async (taskId, failure, binding) => {
      if (closed) throw cellCodedError("repo_unavailable", "RepoCell is closed.");
      await Promise.resolve();
      if (closed) throw cellCodedError("repo_unavailable", "RepoCell is closed.");
      return requestWriter(
        "run",
        {
          action: {
            kind: "task-amend",
            taskId,
            patches: [{ field: "reviewDispatchFailure", value: JSON.stringify(failure) }],
          },
        },
        binding,
      );
    },
    presetRun: (action, binding) => requestWriter("presetRun", { action }, binding),
    spawnRuntime: (payload, binding, _queueObservation, _onExecutionStart, signal) =>
      requestWriter(
        "spawnRuntime",
        payload,
        binding,
        signal,
        options.requestTimeoutMs === undefined
          ? { requestTimeoutMs: null, slotTimeoutMs: DEFAULT_WRITER_REQUEST_TIMEOUT_MS }
          : undefined,
      ),
    spawnCenterReview: (payload, binding, _queueObservation, _onExecutionStart, signal) =>
      requestWriter(
        "spawnCenterReview",
        payload,
        binding,
        signal,
        options.requestTimeoutMs === undefined
          ? { requestTimeoutMs: null, slotTimeoutMs: DEFAULT_WRITER_REQUEST_TIMEOUT_MS }
          : undefined,
      ),
    handoffRuntime: (payload, binding, _queueObservation, _onExecutionStart, signal) =>
      requestWriter(
        "handoffRuntime",
        payload,
        binding,
        signal,
        options.requestTimeoutMs === undefined
          ? { requestTimeoutMs: null, slotTimeoutMs: DEFAULT_WRITER_REQUEST_TIMEOUT_MS }
          : undefined,
      ),
    cancelRuntime: (payload, binding, _queueObservation, _onExecutionStart, signal) =>
      requestWriter("cancelRuntime", payload, binding, signal),
    steerRuntime: (payload, binding, _queueObservation, _onExecutionStart, signal) =>
      requestWriter("steerRuntime", payload, binding, signal),
    runtimeIngress: (action, binding, _queueObservation, _onExecutionStart, signal) =>
      requestWriter("runtimeIngress", { action }, binding, signal),
    catalog: {
      snapshot: () => withCatalog((catalog) => catalog.snapshot()),
      preset: (payload) => withCatalog((catalog) => catalog.preset(payload)),
      reread: (payload) => withCatalog((catalog) => catalog.reread(payload)),
    },
    terminal,
    read: async (method, payload = {}, binding, signal) => {
      if (method === "repo.events.read") {
        const request = canonicalEventReadRequest(payload);
        return (await eventWait.read(
          request,
          (readSignal) => query<CanonicalEventPage>("read", [method, request], binding, readSignal),
          signal,
        )) as never;
      }
      if (method === "repo.entity.actions.explain") {
        const at = await query<{ revision: number; binding: RepoCellBinding }>(
          "explainBasis",
          [payload],
          binding,
          signal,
        );
        const prepared = await preparePersonActionExplanationBinding(
          {
            revision: at.revision,
            repoId: input.repoId,
            now: () => input.now?.() ?? new Date().toISOString(),
            binding: { ...binding, ...at.binding, identityAuthorization: binding?.identityAuthorization },
          },
          payload,
        );
        return query("read", [method, payload, at.revision], prepared, signal);
      }
      return query("read", [method, payload], binding, signal);
    },
    readDispatchLifecycle: (queryValue, signal) => query("readDispatchLifecycle", [queryValue], undefined, signal),
    readEventWitness: (revision) => query("readEventWitness", [revision]),
    readPeerRequest: (requestId, binding, signal) => query("readPeerRequest", [requestId], binding, signal),
    taskIdForDocumentPath: (logicalPath, signal) => query("taskIdForDocumentPath", [logicalPath], undefined, signal),
    readTaskAuthorizationMetadata: (taskIds, signal) =>
      query("readTaskAuthorizationMetadata", [taskIds], undefined, signal),
    ...(withFleetProjection ? { withFleetProjection } : {}),
    readFleetLeases: (filter, binding, signal) => query("readFleetLeases", [filter], binding, signal),
    readTaskAuthorizationAncestry: (taskIds, signal) =>
      query("readTaskAuthorizationAncestry", [taskIds], undefined, signal),
    readNodeAutoClaimAssignments: (binding, signal) => query("readNodeAutoClaimAssignments", [], binding, signal),
    readNodeAutoClaimTaskBasis: (basisQuery, signal) =>
      query("readNodeAutoClaimTaskBasis", [basisQuery], undefined, signal),
    readHomeSummary: (summaryQuery, binding, signal) => query("readHomeSummary", [summaryQuery], binding, signal),
    liveRuntimeActivity: (runtimeSessionId) => liveRuntimeStates.get(runtimeSessionId) ?? null,
    liveRuntimeSessions: () =>
      [...liveRuntimeStates.entries()].map(([runtimeSessionId, state]) => ({
        runtimeSessionId,
        processAlive: state.processAlive,
        outputAtMs: state.outputAtMs,
      })),
    readNodeAutoDispatchCandidates: async (dispatchQuery, signal) => {
      const scope =
        dispatchQuery.kind === "node"
          ? JSON.stringify([dispatchQuery.nodeId, dispatchQuery.principalScope])
          : dispatchQuery.kind;
      const entry = dispatchCache(supervisor.status, scope, input.now ? Date.parse(input.now()) : Date.now());
      if (entry.hit && !closed && !readerTransition && !signal?.aborted) return entry.hit;
      const page = await query<ReturnType<ReturnType<typeof makeRepoReadRuntime>["readNodeAutoDispatchCandidates"]>>(
        "readNodeAutoDispatchCandidates",
        [dispatchQuery],
        undefined,
        signal,
      );
      entry.store(page.candidates, page.expiresAtMs, page.revision);
      return page.candidates;
    },
    workspaceSummary: () => query("read", ["repo.workspace.summary.read", {}]),
    workspaceScope: (payload) => query("read", ["repo.workspace.scope.read", payload]),
    // File tails already use async I/O with a fixed byte/page budget. Only the ledger
    // event tail needs a query worker; a cold worker adds no isolation to bounded file I/O.
    observeTail: async (payload, daemon, binding, signal) => {
      if (closed) return Promise.reject(cellCodedError("repo_unavailable", "RepoCell is closed."));
      if ((payload as { kind?: unknown })?.kind === "events")
        return query("observeTail", [payload, daemon], binding, signal);
      const viewDir = edgeReplicaViewDir();
      requireEdgeAccess(viewDir);
      const result = await readObserveTail({
        repoId: input.repoId,
        rootDir: input.rootDir,
        mode: input.mode ?? "local",
        projection: {} as TaskProjection,
        ...daemon,
        payload,
      });
      requireEdgeAccess(viewDir);
      return result;
    },
    replica,
    verifyReadiness: async () => {
      const status = supervisor.status();
      if (!writerAttached(status)) throw cellCodedError("repo_unavailable", latched());
      // Attach already verifies the projection in its writer. Readiness consumes that published
      // cut; waiting for a cold read worker would put runtime recovery ahead of ledger readiness.
      if (
        status.projectionReadable !== true ||
        status.projectionWatermark === undefined ||
        status.projectionWatermark !== status.ledgerRevision
      )
        throw cellCodedError("repo_unavailable", "RepoCell L2 projection is not ready.");
      return { cellState: "attached", l2State: "ready" } as const;
    },
    attach: async (runtimeSessionId, afterCursor, signal) => {
      const status = supervisor.status();
      if (!writerAttached(status)) throw cellCodedError("repo_unavailable", latched());
      return runtime.attach(runtimeSessionId, afterCursor, signal);
    },
    awaitRuntimeOutcome: async (runtimeSessionId) => {
      for (;;) {
        const observedVersion = runtimeSignalVersion;
        const lifecycle = await query<import("@harness-anything/kernel").DispatchLifecycleRead>(
          "readSettlementSession",
          [runtimeSessionId],
        );
        if (runtimeOutcomeSettled(lifecycle)) return;
        // A notification during the async snapshot invalidates that snapshot; never park on it.
        if (observedVersion !== runtimeSignalVersion) continue;
        const waiters = outcomeWaiters.get(runtimeSessionId) ?? new Set<() => void>();
        outcomeWaiters.set(runtimeSessionId, waiters);
        await parkRuntimeWait(waiters);
      }
    },
    runtimeSignalVersion: () => runtimeSignalVersion,
    awaitRuntimeSignal: (observedVersion) =>
      observedVersion !== undefined && observedVersion !== runtimeSignalVersion
        ? Promise.resolve()
        : parkRuntimeWait(signalWaiters),
    runtime,
    status: () => {
      const status = supervisor.status();
      if (!closed && status.state === "attached") return status;
      const { projectionWatermark: _watermark, ledgerRevision: _revision, ...unreadable } = status;
      return unreadable;
    },
    publishedStatus: () => {
      const status =
        replicaOnly && lastPublishedReplicaStatus !== null ? lastPublishedReplicaStatus : supervisor.status();
      if (!closed && status.state === "attached") return status;
      const { projectionWatermark: _watermark, ledgerRevision: _revision, ...unreadable } = status;
      return unreadable;
    },
    ...(refreshReplicaStatusFn ? { refreshReplicaStatus: refreshReplicaStatusFn } : {}),
    statusCuts: () => {
      // A remote edge can serve its installed replica while its local writer/projection is
      // unavailable. Do not make host status depend on querying that unrelated local projection.
      if (closed || replicaOnly || supervisor.status().state !== "attached") return null;
      const status = supervisor.status();
      return { projectionWatermark: status.projectionWatermark, ledgerRevision: status.ledgerRevision };
    },
    inFlightWork: () => query("inFlightWork", [supervisor.status().queueDepth ?? 0]),
    settlePendingMaterialization: (context) => requestWriter("settlePendingMaterialization", context),
    backup: (request) =>
      requestWriter(
        "backup",
        request,
        undefined,
        undefined,
        options.requestTimeoutMs === undefined ? { requestTimeoutMs: null, slotTimeoutMs: null } : undefined,
      ),
    pruneReplicationLog: (beforeSequence) => requestWriter("pruneReplicationLog", beforeSequence),
    fleetBackup: async (request, signal) => {
      if (closed || !writerAttached(supervisor.status())) throw cellCodedError("repo_unavailable", latched());
      return readFleetBackup(input, request, signal);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      closeFleetMirrorCaches();
      eventWait.close();
      unsubscribeReplicaHealth?.();
      unsubscribeReplicaHealth = undefined;
      const closedStatus = {
        ...(replicaOnly && lastPublishedReplicaStatus !== null ? lastPublishedReplicaStatus : supervisor.status()),
        state: "closed" as const,
        queueDepth: 0,
        projectionWatermark: undefined,
        ledgerRevision: undefined,
      };
      if (replicaOnly) lastPublishedReplicaStatus = closedStatus;
      input.onStatus?.(closedStatus);
      input.onMetricsStatus?.(closedStatus);
      await runtime.close();
      await terminal.close();
      try {
        await supervisor.close();
      } finally {
        replica.close();
        await Promise.all([reads.close(), fleetPool?.end()]);
        await lock.close();
      }
    },
  };
}

function parkRuntimeWait(waiters: Set<() => void>): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = () => {
      waiters.delete(finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, runtimeOutcomeRecheckMs);
    timer.unref?.();
    waiters.add(finish);
  });
}
