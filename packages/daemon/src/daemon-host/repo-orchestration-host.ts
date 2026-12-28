import { createAuthorizationProvider, centerCredentialFor } from "./authorization-provider.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Worker } from "node:worker_threads";
import { canonicalCommitClient } from "./canonical-commit-client.ts";
import {
  consumeKnownError,
  type AuthorizationProvider,
  type RuntimeExecutionPrincipal,
} from "@harness-anything/kernel";
import { writerLifecyclePolicy } from "@harness-anything/kernel/internal/domain/writer-lifecycle-policy.ts";
import { fleetBaseBackupTrace, withProjectionSqlHeartbeat, withStorageWriteRequest } from "@harness-anything/storage";
import type { RepoCellOpenInput } from "./repo-cell-types.ts";
import { openRepoWriterCell } from "./repo-cell-open.ts";
import { withRepoCellWriteSlot } from "./repo-cell.ts";
import type {
  RepoCellAttachProgress,
  RepoCellBinding,
  RepoCellQueueObservation,
  RepoCellStatus,
  RepoCellWriteQueueHead,
} from "./repo-cell-types.ts";
import {
  REPO_WRITER_PROTOCOL_VERSION,
  deserializeWriterError,
  serializableRepoCellBinding,
  serializeWriterError,
  writerLedgerCut,
  type RepoWriterBootstrapV1,
  type RepoWriterCanonicalStoreCall,
  type SerializedWriterErrorV1,
  type RepoWriterCancelV1,
  type RepoWriterCapabilityCallV1,
  type RepoWriterCapabilityResultV1,
  type RepoWriterControlV1,
  type RepoWriterReceiptV1,
  type RepoWriterRequestV1,
  type RepoWriterStatusV1,
  type RepoWriterFleetBaseBackupTraceV1,
  type RuntimeProcessEventV1,
  type RuntimeWriteTurnTiming,
  type SerializableRepoCellBindingV1,
  type SerializableIdentityAuthorization,
} from "./repo-writer-protocol.ts";
import type { LiveDescendantProbeResult, RuntimeProcess } from "./runtime-spawn.ts";
import {
  assertWriterEpochFenceDescriptor,
  closeWriterEpochFenceDescriptor,
  withWriterEpochFenceDescriptor,
  configureWriterEpochStorage,
} from "@harness-anything/storage";

const NON_LEDGER_WRITER_METHODS = new Set<RepoWriterRequestV1["method"]>([
  "settlePendingMaterialization",
  "hasBuiltinExecutor",
  "backup",
  "pruneReplicationLog",
  "fleetBackup",
]);

function writerCodedError(message: string, code: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

/** Select the authoritative post-write cut without adding keys to closed JSON receipts. */
export function pickWriterReceiptCut(
  value: unknown,
  committedCut?: RepoWriterStatusV1["ledgerCut"],
): RepoWriterStatusV1["ledgerCut"] | undefined {
  if (committedCut !== undefined) return committedCut;
  if (value !== null && typeof value === "object") {
    const symbolCut = (value as { readonly [writerLedgerCut]?: RepoWriterStatusV1["ledgerCut"] })[writerLedgerCut];
    if (symbolCut !== undefined) return symbolCut;
    const explicitCut = (value as { readonly cut?: RepoWriterStatusV1["ledgerCut"] }).cut;
    if (explicitCut !== undefined) return explicitCut;
  }
  return undefined;
}

/** Plan whether a finished request needs a post-request cell status/cut publication. */
export function postRequestCutPlan(options: {
  readonly method: RepoWriterRequestV1["method"];
  readonly value: unknown;
  readonly receiptCut: RepoWriterStatusV1["ledgerCut"] | undefined;
  readonly lastPublishedStatus?: RepoCellStatus;
}):
  | { readonly action: "skip" }
  | { readonly action: "publish"; readonly receiptCut: RepoWriterStatusV1["ledgerCut"] | undefined } {
  if (NON_LEDGER_WRITER_METHODS.has(options.method)) return { action: "skip" };
  const { receiptCut, lastPublishedStatus, value } = options;
  if (
    receiptCut === undefined &&
    lastPublishedStatus?.state === "attached" &&
    lastPublishedStatus.projectionReadable === true &&
    value !== null &&
    typeof value === "object"
  ) {
    const record = value as { readonly schema?: unknown; readonly outcome?: unknown; readonly status?: unknown };
    // Never skip `op_rejected`: a fatal/rollback rejection latches the in-worker cell to "unavailable",
    // and publishing status when latched or at an unchanged head triggers 0 replica.ledgerCut() calls.
    const nonMutating =
      record.schema === "agent-dispatch-preview/v1" ||
      record.outcome === "no_changes" ||
      (record.status === "settled_no_write" && record.outcome === "applied");
    if (nonMutating) return { action: "skip" };
  }
  return { action: "publish", receiptCut };
}

/** Resolve the post-write ledger cut from the committed/receipt cut, falling back to replica.ledgerCut() only on mismatch. */
export function resolveCompletedLedgerCut(options: {
  readonly repoId: string;
  readonly status: RepoCellStatus;
  readonly publishedHead: { generation: number | null; revision: number | undefined } | undefined;
  readonly receiptCut?: RepoWriterStatusV1["ledgerCut"];
  readonly readFallbackCut: () => RepoWriterStatusV1["ledgerCut"];
}): {
  readonly nextPublishedHead: { generation: number | null; revision: number | undefined } | undefined;
  readonly ledgerCutPatch: { readonly ledgerCut?: RepoWriterStatusV1["ledgerCut"] };
} {
  const { repoId, status, publishedHead, receiptCut, readFallbackCut } = options;
  if (status.state !== "attached" || status.projectionReadable !== true)
    return { nextPublishedHead: publishedHead, ledgerCutPatch: {} };
  if (publishedHead?.generation === status.generation && publishedHead.revision === status.ledgerRevision)
    return { nextPublishedHead: publishedHead, ledgerCutPatch: {} };
  // Successful receipts already contain the committed digest. Reuse it only at this exact head;
  // an intervening background append still requires the writer's current cut.
  const cut =
    receiptCut?.repoId === repoId && receiptCut.revision === status.ledgerRevision ? receiptCut : readFallbackCut();
  if (cut === null || cut === undefined)
    return { nextPublishedHead: publishedHead, ledgerCutPatch: { ledgerCut: null } };
  return {
    nextPublishedHead: { generation: status.generation, revision: status.ledgerRevision },
    ledgerCutPatch: { ledgerCut: { repoId: cut.repoId, revision: cut.revision, headDigest: cut.headDigest } },
  };
}

/** Host lifecycle and preparation stay in the daemon; only canonical commits cross into the Worker. */
export function connectRepoWriterHost(worker: Worker, bootstrap: RepoWriterBootstrapV1): void {
  const nativePost = worker.postMessage.bind(worker),
    commits = canonicalCommitClient(nativePost, bootstrap.commitState),
    writerEpochDescriptors = new Map<
      string,
      Pick<NonNullable<SerializableRepoCellBindingV1["writerEpochFence"]>, "stateRoot" | "repoId">
    >();
  if (bootstrap.config.defaultWriterEpochFence) trackWriterEpochDescriptor(bootstrap.config.defaultWriterEpochFence);
  let receive: ((message: unknown) => void) | undefined;
  let lastPublishedStatus: RepoCellStatus | undefined;
  const parentPort = {
    on: (_event: string, listener: (message: unknown) => void) => {
      receive = listener;
    },
    postMessage: (message: unknown) => {
      // syncCapability waits immediately after posting. Forward before that wait;
      // a queued microtask cannot run while this host thread is in Atomics.wait.
      worker.emit("message", message);
    },
  };
  worker.postMessage = (message: unknown, transferList) => {
    const schema = (message as { schema?: string } | null)?.schema;
    if (schema === "repo-orchestration-disconnected/v1") {
      commits.abandon();
      receive?.({
        schema: "harness-repo-writer-control/v1",
        protocolVersion: 1,
        requestId: "host-disconnect",
        command: "drain",
      });
    } else if (schema?.startsWith("harness-repo-writer-")) receive?.(message);
    else nativePost(message, transferList);
  };
  void startRepoWriterWorker();

  async function startRepoWriterWorker(): Promise<void> {
    let syncState: SharedArrayBuffer | null = null,
      syncBytes: SharedArrayBuffer | null = null;
    // One buffer pair serves the worker's whole life: syncCapability blocks the thread in Atomics.wait
    // until the supervisor answers, so rounds never overlap and the supervisor overwrites the shared
    // bytes in place. The state cell is re-armed before each post so the next round waits for a fresh
    // answer instead of reading the previous round's completion. Declared before the open so the hoisted
    // syncCapability can be called from open-time capabilities (killpoint, fleetRoster) without a TDZ.
    if (
      bootstrap?.schema !== "harness-repo-writer-bootstrap/v1" ||
      bootstrap.protocolVersion !== REPO_WRITER_PROTOCOL_VERSION ||
      !parentPort
    )
      throw new Error("RepoWriterCell received an incompatible bootstrap message");
    const asyncCapabilities = new Map<
        string,
        { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void }
      >(),
      runtimeProcesses = new Map<string, RuntimeProcessListeners>(),
      activeRequests = new Map<
        string,
        {
          abort: AbortController;
          runtimeWriteTurns?: RuntimeWriteTurnTiming[];
          committed?: RepoWriterReceiptV1["committed"];
          committedCut?: RepoWriterStatusV1["ledgerCut"];
        }
      >(),
      pendingRequests = new Set<Promise<void>>(),
      activePresets = new Set<string>(),
      requestContext = new AsyncLocalStorage<string>(),
      fleetBackupRequestContext = new AsyncLocalStorage<string>(),
      fleetBackupSpans = new WeakMap<object, string>();
    let draining = false;
    let cell: Awaited<ReturnType<typeof openRepoWriterCell>> | null = null;
    let publishedHead: { generation: number | null; revision: number | undefined } | undefined;
    let openingStatus = statusDuringOpen({
      phase: "opening",
      applied: null,
      total: null,
      watermark: null,
    });
    postStatus({ kind: "attach-progress", status: openingStatus });
    const heartbeat = setInterval(() => postStatus({ kind: "status", status: openingStatus }), 4_000);
    heartbeat.unref?.();
    const relayFleetBackupTrace = (phase: RepoWriterFleetBaseBackupTraceV1["phase"], message: unknown): void => {
      const span = message as { readonly repoId: string | null };
      let requestId = fleetBackupSpans.get(span);
      if (phase === "start") {
        requestId = fleetBackupRequestContext.getStore();
        if (!requestId) return;
        fleetBackupSpans.set(span, requestId);
      }
      if (!requestId) return;
      notify("fleetBaseBackupTrace", {
        requestId,
        phase,
        repoId: span.repoId,
      } satisfies RepoWriterFleetBaseBackupTraceV1);
      if (phase === "end") fleetBackupSpans.delete(span);
    };
    fleetBaseBackupTrace.start.subscribe((message) => relayFleetBackupTrace("start", message));
    fleetBaseBackupTrace.asyncStart.subscribe((message) => relayFleetBackupTrace("asyncStart", message));
    fleetBaseBackupTrace.end.subscribe((message) => relayFleetBackupTrace("end", message));

    parentPort.on("message", (message: unknown) => {
      if (isCapabilityResult(message)) {
        const pending = asyncCapabilities.get(message.callId);
        if (!pending) return;
        asyncCapabilities.delete(message.callId);
        if (message.outcome === "ok") pending.resolve(message.value);
        else pending.reject(deserializeWriterError(message.error!));
        return;
      }
      if (isWriterCancel(message)) {
        activeRequests.get(message.requestId)?.abort.abort();
        return;
      }
      if (isRuntimeProcessEvent(message)) {
        const listeners = runtimeProcesses.get(message.processId);
        if (!listeners) return;
        if (message.kind === "output") listeners.output?.(message.chunk ?? "", message.persisted);
        else if (message.kind === "error") listeners.error?.(message.chunk ?? "");
        else listeners.exit?.(message.code ?? null, message.lossReason);
        return;
      }
      if (isWriterRequest(message)) {
        const handle = () =>
          withRepoCellWriteSlot(
            runWriteTurn,
            () => requestContext.run(message.requestId, () => handleRequest(message)),
            queueWriteTurn,
          );
        const operation = message.writeRequest
          ? withStorageWriteRequest(
              {
                ...message.writeRequest,
                onOperation: (opId) => void syncCapability("writeOperation", { requestId: message.requestId, opId }),
              },
              handle,
            )
          : handle();
        // Caller cancellation can settle before preparation or a queued turn cleans up.
        pendingRequests.add(operation);
        void operation
          .finally(() => pendingRequests.delete(operation))
          .catch((error: unknown) => postReceipt(message.requestId, undefined, error));
      } else if (isWriterControl(message))
        void withRepoCellWriteSlot(runWriteTurn, () => handleControl(message), queueWriteTurn);
    });

    try {
      const config = bootstrap.config,
        input: RepoCellOpenInput = {
          ...config,
          canonicalWriter: ({ writerFence }) =>
            commits.forFence(writerFence as () => NonNullable<RepoCellBinding["writerEpochFence"]>, () => {
              const id = requestContext.getStore();
              return id ? activeRequests.get(id) : undefined;
            }),
          bootstrap: config.bootstrap
            ? {
                ...config.bootstrap,
                identityAuthorization: config.bootstrap.identityAuthorization
                  ? reviveIdentityAuthorization(
                      config.bootstrap.identityAuthorization,
                      () => asyncCapability("currentAccessToken", null) as Promise<string>,
                      (rejectedAccessToken) =>
                        reviveCenterCredential(
                          asyncCapability("authorizationCenter", rejectedAccessToken ?? null) as Promise<
                            Omit<Awaited<ReturnType<NonNullable<RepoCellOpenInput["authorizationCenter"]>>>, "provider">
                          >,
                          (token) =>
                            asyncCapability("authorizationCenter", token ?? null) as Promise<
                              Omit<
                                Awaited<ReturnType<NonNullable<RepoCellOpenInput["authorizationCenter"]>>>,
                                "provider"
                              >
                            >,
                        ),
                    )
                  : undefined,
              }
            : undefined,
          repoId: config.repoId as RepoCellOpenInput["repoId"],
          rootDir: config.rootDir as RepoCellOpenInput["rootDir"],
          ...(bootstrap.capabilities.now ? { now: () => syncCapability<string>("now", null) } : {}),
          ...(bootstrap.capabilities.channelOutbound
            ? { channelOutboundBridge: (req) => syncCapability("channelOutbound", req) }
            : {}),
          ...(bootstrap.capabilities.killpoint
            ? { killpoint: (point) => void syncCapability("killpoint", point) }
            : {}),
          ...(bootstrap.capabilities.shouldStop
            ? { shouldStop: () => syncCapability<boolean>("shouldStop", null) }
            : {}),
          ...(bootstrap.capabilities.runtimeInstances
            ? { runtimeInstances: () => syncCapability("runtimeInstances", null) }
            : {}),
          ...(bootstrap.capabilities.fleetRuntimeInstances
            ? { fleetRuntimeInstances: () => syncCapability("fleetRuntimeInstances", null) }
            : {}),
          ...(bootstrap.capabilities.runtimeInstanceScheduling
            ? {
                runtimeInstanceDispatchState: {
                  get lastDispatchedAt() {
                    return new Map(
                      syncCapability<{ recency: [string, number][] }>("runtimeInstanceScheduling", {
                        operation: "snapshot",
                      }).recency,
                    );
                  },
                  recordDispatch: (instanceId: string) => {
                    syncCapability("runtimeInstanceScheduling", { operation: "record", instanceId });
                  },
                  activate: (runtimeSessionId: string, instanceId: string) => {
                    syncCapability("runtimeInstanceScheduling", {
                      operation: "activate",
                      runtimeSessionId,
                      instanceId,
                    });
                  },
                  deactivate: (runtimeSessionId: string) => {
                    syncCapability("runtimeInstanceScheduling", { operation: "deactivate", runtimeSessionId });
                  },
                  readActiveLoads: () =>
                    new Map(
                      syncCapability<{ loads: [string, number][] }>("runtimeInstanceScheduling", {
                        operation: "snapshot",
                      }).loads,
                    ),
                },
                selectRuntimeInstance: (
                  selection: import("./runtime-spawn-mission.ts").RuntimeInstanceSelectionRequest,
                ) => syncCapability<string[]>("runtimeInstanceScheduling", { operation: "select", input: selection }),
              }
            : {}),
          ...(bootstrap.capabilities.identitySession
            ? {
                identitySession: (rootDir: string) =>
                  asyncCapability("identitySession", rootDir) as ReturnType<
                    NonNullable<RepoCellOpenInput["identitySession"]>
                  >,
              }
            : {}),
          ...(bootstrap.capabilities.authorizationCenter
            ? {
                authorizationCenter: (rejectedAccessToken) =>
                  (
                    asyncCapability("authorizationCenter", rejectedAccessToken ?? null) as ReturnType<
                      NonNullable<RepoCellOpenInput["authorizationCenter"]>
                    >
                  ).then((data) => ({
                    ...data,
                    provider: wrapHostExecutionCredentialProvider(
                      createAuthorizationProvider(
                        { ...centerCredentialFor(data), resourceServerClientId: "harness-center" },
                        undefined,
                        async (token) =>
                          ((await asyncCapability("authorizationCenter", token)) as { accessToken: string })
                            .accessToken,
                      ),
                      (payload) => asyncCapability("authorizationCenter", payload),
                    ),
                  })),
              }
            : {}),
          ...(config.cloudRuntimeTargets
            ? {
                cloudRuntime: {
                  instanceTargets: config.cloudRuntimeTargets,
                  request: (hostId, method, params) =>
                    asyncCapability("cloudRuntimeRequest", [hostId, method, params]) as Promise<
                      import("@harness-anything/application/internal/commands/runtime-execution-target.ts").CloudSandboxResponse<
                        typeof method
                      >
                    >,
                },
              }
            : {}),
          ...(bootstrap.capabilities.prepareRuntimeLaunch
            ? {
                prepareRuntimeLaunch: (instanceId, request) =>
                  asyncCapability("prepareRuntimeLaunch", { instanceId, request }) as ReturnType<
                    NonNullable<RepoCellOpenInput["prepareRuntimeLaunch"]>
                  >,
              }
            : {}),
          ...(bootstrap.capabilities.reclaimRuntimeTempDirectory
            ? {
                reclaimRuntimeTempDirectory: (instanceId, runtimeSessionId) => {
                  const error = syncCapability<SerializedWriterErrorV1 | null>("reclaimRuntimeTempDirectory", {
                    instanceId,
                    runtimeSessionId,
                  });
                  return error ? deserializeWriterError(error) : null;
                },
              }
            : {}),
          ...(bootstrap.capabilities.listRuntimeTempSessionIds
            ? {
                listRuntimeTempSessionIds: () => syncCapability<string[]>("listRuntimeTempSessionIds", null),
              }
            : {}),
          ...(bootstrap.capabilities.reclaimSettledRuntimeTempDirectories
            ? {
                reclaimSettledRuntimeTempDirectories: (ids) =>
                  syncCapability<{ instanceId: string; runtimeSessionId: string; error: SerializedWriterErrorV1 }[]>(
                    "reclaimSettledRuntimeTempDirectories",
                    ids,
                  ).map((failure) => ({ ...failure, error: deserializeWriterError(failure.error) })),
              }
            : {}),
          ...(bootstrap.capabilities.prepareDaemonGitEnvironment
            ? {
                prepareDaemonGitEnvironment: (instanceId, provider) =>
                  asyncCapability("prepareDaemonGitEnvironment", { instanceId, provider }) as ReturnType<
                    NonNullable<RepoCellOpenInput["prepareDaemonGitEnvironment"]>
                  >,
              }
            : {}),
          ...(bootstrap.capabilities.runtimeLaunch ? { runtimeLaunch: remoteRuntimeLaunch } : {}),
          ...(bootstrap.capabilities.runtimeSignal
            ? {
                onRuntimeSignal: (runtimeSessionId, signal) => notify("runtimeSignal", { runtimeSessionId, signal }),
              }
            : {}),
          onMaterializationHealthChange: (materialization) => {
            if (draining) return;
            const status = cell === null ? { ...openingStatus, materialization } : cell.status();
            openingStatus = status;
            postStatus({ kind: "status", status, ...completedLedgerCut(status) });
          },
          onQueueDepthChange: (queueDepth) => {
            if (draining) return;
            const status = cell === null ? { ...openingStatus, queueDepth } : cell.status();
            openingStatus = status;
            postStatus({ kind: "status", status, ...completedLedgerCut(status) });
          },
          onBootstrap: (receipt) => notify("bootstrap", receipt),
          onOpenProgress: (progress) => {
            if (cell !== null) return;
            openingStatus = statusDuringOpen(progress);
            postStatus({ kind: "attach-progress", status: openingStatus });
          },
          onRuntimeOutcome: (event) => notify("runtimeOutcome", event),
          onAttemptTerminal: (terminal) =>
            notify("attemptTerminal", {
              ...terminal,
              binding: serializableRepoCellBinding(terminal.binding as RepoCellBinding),
            }),
          recordLifecycle: (record) => notify("lifecycle", record),
        };
      if (config.defaultWriterEpochFence) configureWriterEpochStorage(config.defaultWriterEpochFence, config.storage);
      cell = await withProjectionSqlHeartbeat(bootstrap.readyWatchdogState, () =>
        withRepoCellWriteSlot(runBackgroundWriteTurn, () =>
          openRepoWriterCell(input, { close: async () => undefined } as never),
        ),
      );
      const readyStatus = cell.status();
      postStatus({
        kind: "ready",
        stagedWriteSlot: true,
        status: readyStatus,
        ...completedLedgerCut(readyStatus),
        ...(cell.bootstrapReceipt ? { bootstrapReceipt: cell.bootstrapReceipt } : {}),
      });
    } catch (error) {
      consumeKnownError(error);
      postStatus({ kind: "closed", error: serializeWriterError(error) });
    } finally {
      clearInterval(heartbeat);
    }

    // Recovery and close can retire the writer handles before their queue notifications finish.
    // Only an attached cell owns a completed readable cut; other states retain the last published cut.
    function completedLedgerCut(status: RepoCellStatus, receiptCut?: RepoWriterStatusV1["ledgerCut"]) {
      if (!cell) return {};
      const resolved = resolveCompletedLedgerCut({
        repoId: bootstrap.config.repoId,
        status,
        publishedHead,
        receiptCut,
        readFallbackCut: () => cell!.replica.ledgerCut(),
      });
      publishedHead = resolved.nextPublishedHead;
      return resolved.ledgerCutPatch;
    }
    function publishCellStatus(kind: "cut" | "status", receiptCut?: RepoWriterStatusV1["ledgerCut"]): void {
      const status = cell!.status();
      postStatus({ kind, status, ...completedLedgerCut(status, receiptCut) });
    }

    function statusDuringOpen(attach: RepoCellAttachProgress): RepoCellStatus {
      return {
        repoId: bootstrap.config.repoId,
        rootDir: bootstrap.config.rootDir,
        mode: bootstrap.config.mode ?? "local",
        state: "warming",
        generation: null,
        queueDepth: 0,
        lastError: null,
        causeClass: null,
        recoveryMs: null,
        materialization: null,
        attach,
      };
    }

    async function executeWriteTurn<T>(
      requestId: string | undefined,
      turn: RuntimeWriteTurnTiming | undefined,
      work: () => T | PromiseLike<T>,
    ): Promise<T> {
      try {
        const slot = (await asyncCapability("acquireWriteSlot", { requestId })) as NonNullable<
          RepoWriterRequestV1["writeRequest"]
        >;
        try {
          return await withStorageWriteRequest(
            {
              ...slot,
              onOperation: (opId) => void syncCapability("writeOperation", { requestId, slotId: slot.id, opId }),
            },
            async () => await work(),
            bootstrap.config.repoId,
          );
        } finally {
          if (turn) turn.finishedAtMs = monotonicMs();
          notify("releaseWriteSlot", { slotId: slot.id });
        }
      } finally {
        if (turn) turn.finishedAtMs ??= monotonicMs();
      }
    }

    function runBackgroundWriteTurn<T>(work: () => T | PromiseLike<T>): Promise<T> {
      return executeWriteTurn(undefined, undefined, work);
    }

    function runWriteTurn<T>(work: () => T | PromiseLike<T>): Promise<T> {
      const enclosingRequestId = requestContext.getStore(),
        request = enclosingRequestId ? activeRequests.get(enclosingRequestId) : undefined,
        requestId = request ? enclosingRequestId : undefined,
        turn = request?.runtimeWriteTurns?.at(-1);
      return executeWriteTurn(requestId, turn, work);
    }

    function queueWriteTurn(): void {
      const requestId = requestContext.getStore(),
        request = requestId ? activeRequests.get(requestId) : undefined;
      if (!request) return;
      request.runtimeWriteTurns?.push({ queuedAtMs: monotonicMs() });
      notify("writeQueued", { requestId });
    }

    async function handleRequest(request: RepoWriterRequestV1): Promise<void> {
      const abort = new AbortController(),
        startedAtMs = monotonicMs(),
        runtimeWriteTurns: RuntimeWriteTurnTiming[] | undefined =
          request.method === "spawnRuntime" ||
          request.method === "spawnCenterReview" ||
          request.method === "handoffRuntime" ||
          request.method === "cancelRuntime" ||
          request.method === "steerRuntime" ||
          request.method === "runtimeIngress"
            ? []
            : undefined;
      let executionStartedAtMs: number | undefined;
      const markExecutionStart = (): void => {
        const turn = runtimeWriteTurns?.at(-1);
        if (turn) turn.startedAtMs = monotonicMs();
        else executionStartedAtMs ??= monotonicMs();
      };
      // The single-write chain copies its live head into this object when the request appends,
      // before the request waits.
      const queueObservation = writeQueueObservationFor(request);
      activeRequests.set(request.requestId, { abort, runtimeWriteTurns });
      if (!cell || draining) {
        activeRequests.delete(request.requestId);
        return postReceipt(
          request.requestId,
          undefined,
          new Error("RepoWriterCell is unavailable"),
          startedAtMs,
          monotonicMs(),
          undefined,
          undefined,
          runtimeWriteTurns,
        );
      }
      try {
        if (!cell) throw new Error("RepoWriterCell is unavailable");
        const binding = reviveBinding(
          request.binding,
          request.writerEpoch,
          () => asyncCapability("currentAccessToken", request.requestId) as Promise<string>,
          (rejectedAccessToken) =>
            reviveCenterCredential(
              asyncCapability("authorizationCenter", rejectedAccessToken ?? null) as Promise<
                Omit<Awaited<ReturnType<NonNullable<RepoCellOpenInput["authorizationCenter"]>>>, "provider">
              >,
              (token) =>
                asyncCapability("authorizationCenter", token ?? null) as Promise<
                  Omit<Awaited<ReturnType<NonNullable<RepoCellOpenInput["authorizationCenter"]>>>, "provider">
                >,
            ),
        );
        if (binding?.identityAuthorization?.session?.currentAccessToken)
          Object.assign(binding, {
            retainAuthorization: () => {
              notify("retainCurrentAccessToken", request.requestId);
              let released = false;
              return () => {
                if (released) return;
                released = true;
                notify("releaseCurrentAccessToken", request.requestId);
              };
            },
          });
        // Reject a stale descriptor before any effect: runtime cancel terminates a process and a
        // resumed spawn launches one before their first ledger append reaches the append fence.
        if (request.method !== "canonicalStore") {
          if (request.writerEpoch) trackWriterEpochDescriptor(request.writerEpoch);
          assertWriterEpoch(request.writerEpoch);
        }
        let value: unknown;
        switch (request.method) {
          case "canonicalStore":
            if (!bootstrap.capabilities.canonicalStore)
              throw new Error("Writer canonical store capability is unavailable");
            value = await asyncCapability("canonicalStore", {
              requestId: request.requestId,
              request: request.payload as RepoWriterCanonicalStoreCall["request"],
            } satisfies RepoWriterCanonicalStoreCall);
            break;
          case "hasBuiltinExecutor":
            value = await cell.hasBuiltinExecutor((request.payload as { claimFence: string }).claimFence);
            break;
          case "run":
            value = await cell.run(
              (request.payload as { action: Parameters<typeof cell.run>[0] }).action,
              binding!,
              abort.signal,
              markExecutionStart,
              queueObservation,
            );
            break;
          case "presetRun": {
            const starting = (request.payload as { action: { kind: string } }).action.kind === "preset-run-start";
            if (starting) activePresets.add(request.requestId);
            value = await cell.presetRun(
              (request.payload as { action: Parameters<typeof cell.presetRun>[0] }).action,
              binding!,
              () => {
                activePresets.delete(request.requestId);
                notify("releaseCurrentAccessToken", request.requestId);
              },
              queueObservation,
            );
            if ((value as { outcome: string }).outcome !== "started") activePresets.delete(request.requestId);
            break;
          }
          case "spawnRuntime":
            value = await cell.spawnRuntime(request.payload as never, binding!, queueObservation, markExecutionStart);
            break;
          case "spawnCenterReview":
            value = await cell.spawnCenterReview(
              request.payload as never,
              binding!,
              queueObservation,
              markExecutionStart,
            );
            break;
          case "handoffRuntime":
            value = await cell.handoffRuntime(request.payload as never, binding!, queueObservation, markExecutionStart);
            break;
          case "cancelRuntime":
            value = await cell.cancelRuntime(request.payload as never, binding!, queueObservation, markExecutionStart);
            break;
          case "steerRuntime":
            value = await cell.steerRuntime(request.payload as never, binding!, queueObservation, markExecutionStart);
            break;
          case "runtimeIngress":
            value = await cell.runtimeIngress(
              (request.payload as { action: Parameters<typeof cell.runtimeIngress>[0] }).action,
              binding!,
              queueObservation,
              markExecutionStart,
            );
            break;
          case "settlePendingMaterialization":
            value = await cell.settlePendingMaterialization(String(request.payload));
            break;
          case "backup":
            value = await cell.backup!(
              request.payload as Parameters<NonNullable<typeof cell.backup>>[0],
              queueObservation,
            );
            break;
          case "pruneReplicationLog":
            value = await cell.pruneReplicationLog!(Number(request.payload), queueObservation);
            break;
          case "fleetBackup": {
            const fleetBackup = cell.fleetBackup!;
            value = await fleetBackupRequestContext.run(request.requestId, () =>
              fleetBackup(request.payload as Parameters<typeof fleetBackup>[0], abort.signal, queueObservation),
            );
            break;
          }
        }
        // A drain that lands while this request is in flight closes the cell and posts "closed" itself.
        // Settlement already pushes updated follower health via onMaterializationHealthChange when publication runs;
        // avoid re-polling projection/ledger cuts after idle/non-mutating requests.
        const active = activeRequests.get(request.requestId),
          cutPlan = postRequestCutPlan({
            method: request.method,
            value,
            receiptCut: pickWriterReceiptCut(value, active?.committedCut),
            lastPublishedStatus,
          });
        if (cell && cutPlan.action === "publish") publishCellStatus("cut", cutPlan.receiptCut);
        postReceipt(
          request.requestId,
          value,
          undefined,
          startedAtMs,
          monotonicMs(),
          executionStartedAtMs,
          queueObservation?.head ?? undefined,
          runtimeWriteTurns,
          active?.committed,
        );
      } catch (error) {
        consumeKnownError(error);
        activePresets.delete(request.requestId);
        if (cell) publishCellStatus("status");
        postReceipt(
          request.requestId,
          undefined,
          error,
          startedAtMs,
          monotonicMs(),
          executionStartedAtMs,
          queueObservation?.head ?? undefined,
          runtimeWriteTurns,
        );
      } finally {
        activeRequests.delete(request.requestId);
      }
    }

    async function handleControl(control: RepoWriterControlV1): Promise<void> {
      try {
        if (control.command === "crash") {
          nativePost({ schema: "canonical-writer-crash/v1" });
          return;
        }
        if (control.command === "hibernate") {
          if (activeRequests.size > 0 || activePresets.size > 0 || !cell?.hibernate)
            return postReceipt(control.requestId, false);
          draining = true;
          const hibernated = await cell.hibernate();
          if (hibernated) {
            cell = null;
            commits.close();
          } else draining = false;
          return postReceipt(control.requestId, hibernated);
        }
        if (control.command === "recover") await cell?.verifyReadiness();
        if (control.command === "drain") {
          draining = true;
          for (const request of activeRequests.values()) request.abort.abort();
          await cell?.stopPendingSpawns();
          await Promise.all(pendingRequests);
          await cell?.settlePendingMaterialization("writer shutdown");
          try {
            await cell?.close();
          } finally {
            cell = null;
            for (const descriptor of writerEpochDescriptors.values()) closeWriterEpochFenceDescriptor(descriptor);
            writerEpochDescriptors.clear();
          }
          commits.close();
        }
        postReceipt(control.requestId, null);
        if (control.command === "drain") postStatus({ kind: "closed" });
      } catch (error) {
        consumeKnownError(error);
        postReceipt(control.requestId, undefined, error);
      }
    }

    function syncCapability<T>(capability: RepoWriterCapabilityCallV1["capability"], payload: unknown): T {
      syncState ??= bootstrap.syncState ?? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3);
      syncBytes ??= new SharedArrayBuffer(1024 * 1024);
      const view = new Int32Array(syncState),
        hasHostLiveness = bootstrap.syncState !== undefined;
      if (hasHostLiveness && Atomics.load(view, 2) === 0)
        throw writerCodedError("RepoWriterCell is disconnected", "daemon_closed");
      const call: RepoWriterCapabilityCallV1 = {
        schema: "harness-repo-writer-capability-call/v1",
        callId: randomUUID(),
        capability,
        payload,
        sync: { state: syncState, bytes: syncBytes },
      };
      Atomics.store(view, 0, 0);
      Atomics.store(view, 1, 0);
      if (hasHostLiveness && Atomics.load(view, 2) === 0)
        throw writerCodedError("RepoWriterCell is disconnected", "daemon_closed");
      parentPort!.postMessage(call);
      Atomics.wait(view, 0, 0, writerLifecyclePolicy.defaultValue.idleTimeoutMs);
      const status = Atomics.load(view, 0);
      if (status === -1 || (status === 0 && hasHostLiveness && Atomics.load(view, 2) === 0))
        throw writerCodedError("RepoWriterCell is disconnected", "daemon_closed");
      if (status === 0)
        throw writerCodedError(
          `Synchronous writer capability ${capability} timed out after ${writerLifecyclePolicy.defaultValue.idleTimeoutMs}ms`,
          "writer_capability_timeout",
        );
      const length = Atomics.load(view, 1),
        decoded = JSON.parse(
          new TextDecoder().decode(new Uint8Array(syncBytes, 0, length)),
        ) as RepoWriterCapabilityResultV1;
      if (decoded.outcome === "error") throw deserializeWriterError(decoded.error!);
      return decoded.value as T;
    }

    function asyncCapability(capability: RepoWriterCapabilityCallV1["capability"], payload: unknown): Promise<unknown> {
      const callId = randomUUID();
      parentPort!.postMessage({
        schema: "harness-repo-writer-capability-call/v1",
        callId,
        capability,
        payload,
      } satisfies RepoWriterCapabilityCallV1);
      return new Promise((resolve, reject) => asyncCapabilities.set(callId, { resolve, reject }));
    }

    function notify(capability: RepoWriterCapabilityCallV1["capability"], payload: unknown): void {
      parentPort!.postMessage({
        schema: "harness-repo-writer-capability-call/v1",
        callId: randomUUID(),
        capability,
        payload,
      } satisfies RepoWriterCapabilityCallV1);
    }

    function remoteRuntimeLaunch(
      input: Parameters<NonNullable<RepoCellOpenInput["runtimeLaunch"]>>[0],
      persistence: Parameters<NonNullable<RepoCellOpenInput["runtimeLaunch"]>>[1],
    ): RuntimeProcess {
      const processId = randomUUID(),
        listeners: RuntimeProcessListeners = {};
      runtimeProcesses.set(processId, listeners);
      const launched = syncCapability<{ readonly pid: number; readonly terminateTree: boolean }>("runtimeLaunch", {
        processId,
        input,
        persistence,
      });
      return {
        pid: launched.pid,
        onOutput: (listener) => {
          listeners.output = listener;
        },
        onErrorOutput: (listener) => {
          listeners.error = listener;
        },
        onExit: (listener) => {
          listeners.exit = listener;
        },
        terminate: () => notify("runtimeTerminate", { processId }),
        ...(launched.terminateTree
          ? { terminateTree: () => asyncCapability("runtimeTerminateTree", { processId }).then(() => undefined) }
          : {}),
        liveDescendantPids: () =>
          asyncCapability("runtimeLiveDescendantPids", { processId }).then(
            (result) => result as LiveDescendantProbeResult,
          ),
        release: () => runtimeProcesses.delete(processId),
      };
    }
  }

  type RuntimeProcessListeners = {
    output?: (chunk: string, persisted?: boolean) => void;
    error?: (chunk: string) => void;
    exit?: (code: number | null, lossReason?: string) => void;
  };

  function reviveBinding(
    binding: SerializableRepoCellBindingV1 | undefined,
    descriptor: SerializableRepoCellBindingV1["writerEpochFence"] | null,
    currentAccessToken: () => Promise<string>,
    currentCenter: NonNullable<RepoCellOpenInput["authorizationCenter"]>,
  ): RepoCellBinding | undefined {
    if (!binding) return undefined;
    if (descriptor) trackWriterEpochDescriptor(descriptor);
    // Structured clone hands the worker two distinct objects for the same fence, so equality is decided
    // field by field; a stringify comparison would reserialize both descriptors on every request.
    if (!sameWriterEpochFence(descriptor ?? null, binding.writerEpochFence ?? null))
      throw new Error("writer epoch descriptor changed in transit");
    return {
      ...binding,
      identityAuthorization: binding.identityAuthorization
        ? reviveIdentityAuthorization(binding.identityAuthorization, currentAccessToken, currentCenter)
        : undefined,
      ...(descriptor
        ? { withWriterEpochFence: <T>(operation: () => T) => withWriterEpochFenceDescriptor(descriptor, operation) }
        : {}),
    };
  }

  function reviveIdentityAuthorization(
    credential: SerializableIdentityAuthorization,
    currentAccessToken: () => Promise<string>,
    currentCenter: NonNullable<RepoCellOpenInput["authorizationCenter"]>,
  ): NonNullable<RepoCellBinding["identityAuthorization"]> {
    const { session, center } = credential;
    const revivedCenter = center ? { center: currentCenter } : {};
    if (!session) return revivedCenter;
    const { currentAccessToken: required, ...data } = session;
    return {
      ...revivedCenter,
      session: {
        ...data,
        provider: createAuthorizationProvider({
          ...centerCredentialFor(data),
          resourceServerClientId: "harness-center",
        }),
        ...(required ? { currentAccessToken } : {}),
      },
    };
  }

  /** Delegate execution capability signing/verification/reads to the host's single authority. */
  function wrapHostExecutionCredentialProvider(
    provider: AuthorizationProvider,
    callHost: (payload: unknown) => Promise<unknown>,
  ): AuthorizationProvider {
    const issueExecutionCredential: AuthorizationProvider["issueExecutionCredential"] = (_accessToken, principal) =>
      callHost({ operation: "issue", principal }) as Promise<string>;
    const authenticateExecutionCredential: AuthorizationProvider["authenticateExecutionCredential"] = (
      _accessToken,
      credential,
    ) => callHost({ operation: "authenticate", credential }) as Promise<RuntimeExecutionPrincipal>;
    const readExecutionPrincipal: AuthorizationProvider["readExecutionPrincipal"] = (
      _accessToken,
      dispatchId,
      options,
    ) => callHost({ operation: "read", dispatchId, options }) as Promise<RuntimeExecutionPrincipal>;
    const revokeExecutionCredential: AuthorizationProvider["revokeExecutionCredential"] =
      provider.revokeExecutionCredential
        ? (_accessToken, dispatchId, options) => callHost({ operation: "revoke", dispatchId, options }) as Promise<void>
        : undefined;
    const withFetchPort: AuthorizationProvider["withFetchPort"] = provider.withFetchPort
      ? (fetchPort) => wrapHostExecutionCredentialProvider(provider.withFetchPort!(fetchPort), callHost)
      : undefined;
    return new Proxy(provider, {
      get(target, prop) {
        if (prop === "issueExecutionCredential") return issueExecutionCredential;
        if (prop === "authenticateExecutionCredential") return authenticateExecutionCredential;
        if (prop === "readExecutionPrincipal") return readExecutionPrincipal;
        if (prop === "revokeExecutionCredential") return revokeExecutionCredential;
        if (prop === "withFetchPort") return withFetchPort;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /** Recreate the provider after a capability crosses the worker boundary as plain data. */
  async function reviveCenterCredential(
    credential: Promise<Omit<Awaited<ReturnType<NonNullable<RepoCellOpenInput["authorizationCenter"]>>>, "provider">>,
    refresh: (
      rejectedAccessToken?: string,
    ) => Promise<Omit<Awaited<ReturnType<NonNullable<RepoCellOpenInput["authorizationCenter"]>>>, "provider">>,
  ): Promise<Awaited<ReturnType<NonNullable<RepoCellOpenInput["authorizationCenter"]>>>> {
    const data = await credential;
    return {
      ...data,
      provider: wrapHostExecutionCredentialProvider(
        createAuthorizationProvider(
          { ...centerCredentialFor(data), resourceServerClientId: "harness-center" },
          undefined,
          async (token) => (await refresh(token)).accessToken,
        ),
        (payload) => refresh(payload as never),
      ),
    };
  }

  function assertWriterEpoch(descriptor: SerializableRepoCellBindingV1["writerEpochFence"] | null): void {
    if (descriptor) assertWriterEpochFenceDescriptor(descriptor);
  }

  function trackWriterEpochDescriptor(
    descriptor: NonNullable<SerializableRepoCellBindingV1["writerEpochFence"]>,
  ): void {
    writerEpochDescriptors.set(`${descriptor.stateRoot}\0${descriptor.repoId}`, descriptor);
  }

  function sameWriterEpochFence(
    left: NonNullable<SerializableRepoCellBindingV1["writerEpochFence"]> | null,
    right: NonNullable<SerializableRepoCellBindingV1["writerEpochFence"]> | null,
  ): boolean {
    return (
      left === right ||
      (left !== null &&
        right !== null &&
        left.schema === right.schema &&
        left.stateRoot === right.stateRoot &&
        left.repoId === right.repoId &&
        left.epoch === right.epoch &&
        left.holderId === right.holderId)
    );
  }

  function postReceipt(
    requestId: string,
    value?: unknown,
    error?: unknown,
    startedAtMs?: number,
    finishedAtMs?: number,
    executionStartedAtMs?: number,
    queueHead?: RepoCellWriteQueueHead,
    runtimeWriteTurns?: readonly RuntimeWriteTurnTiming[],
    committed?: RepoWriterReceiptV1["committed"],
  ): void {
    parentPort!.postMessage({
      schema: "harness-repo-writer-receipt/v1",
      protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
      requestId,
      outcome: error === undefined ? "ok" : "error",
      ...(error === undefined ? { value } : { error: serializeWriterError(error) }),
      ...(startedAtMs === undefined ? {} : { startedAtMs }),
      ...(executionStartedAtMs === undefined ? {} : { executionStartedAtMs }),
      ...(finishedAtMs === undefined ? {} : { finishedAtMs }),
      ...(queueHead === undefined ? {} : { queueHead }),
      ...(runtimeWriteTurns === undefined ? {} : { runtimeWriteTurns }),
      ...(committed && { committed }),
    } satisfies RepoWriterReceiptV1);
  }

  /** Every request family that can append a write turn; the queue fills the head at that append. */
  function writeQueueObservationFor(request: RepoWriterRequestV1): RepoCellQueueObservation | undefined {
    if (request.method === "backup") {
      const kind = (request.payload as { readonly kind?: unknown } | undefined)?.kind;
      return {
        label: {
          requestId: request.requestId,
          command: kind === "drill" ? "ledger-restore-drill" : "ledger-backup",
        },
      };
    }
    const fixedCommand = writeQueueCommandForMethod[request.method];
    if (fixedCommand !== undefined) return { label: { requestId: request.requestId, command: fixedCommand } };
    if (request.method !== "run" && request.method !== "presetRun") return undefined;
    const action = (request.payload as { readonly action?: { readonly kind?: unknown } } | undefined)?.action;
    return {
      label: {
        requestId: request.requestId,
        command: typeof action?.kind === "string" ? action.kind : request.method,
      },
    };
  }

  /** Writer methods whose queued turn has one stable command label rather than an action kind. */
  const writeQueueCommandForMethod: Partial<Record<RepoWriterRequestV1["method"], string>> = {
    spawnRuntime: "runtime-run",
    spawnCenterReview: "runtime-run",
    handoffRuntime: "runtime-handoff-claim",
    cancelRuntime: "runtime-cancel",
    steerRuntime: "runtime-steer",
    runtimeIngress: "runtime-run",
    pruneReplicationLog: "replication-prune",
    fleetBackup: "replication-snapshot",
  };

  function monotonicMs(): number {
    return Number(process.hrtime.bigint() / 1_000_000n);
  }

  function postStatus(status: Omit<RepoWriterStatusV1, "schema" | "protocolVersion">): void {
    if (status.kind === "closed") lastPublishedStatus = undefined;
    else if (status.status) lastPublishedStatus = status.status;
    parentPort!.postMessage({
      schema: "harness-repo-writer-status/v1",
      protocolVersion: REPO_WRITER_PROTOCOL_VERSION,
      ...status,
    } satisfies RepoWriterStatusV1);
  }

  function isWriterRequest(value: unknown): value is RepoWriterRequestV1 {
    return isWriterWorkerMessageRecord(value) && value.schema === "harness-repo-writer-request/v1";
  }
  function isWriterCancel(value: unknown): value is RepoWriterCancelV1 {
    return isWriterWorkerMessageRecord(value) && value.schema === "harness-repo-writer-cancel/v1";
  }
  function isWriterControl(value: unknown): value is RepoWriterControlV1 {
    return isWriterWorkerMessageRecord(value) && value.schema === "harness-repo-writer-control/v1";
  }
  function isCapabilityResult(value: unknown): value is RepoWriterCapabilityResultV1 {
    return isWriterWorkerMessageRecord(value) && value.schema === "harness-repo-writer-capability-result/v1";
  }
  function isRuntimeProcessEvent(value: unknown): value is RuntimeProcessEventV1 {
    return isWriterWorkerMessageRecord(value) && value.schema === "harness-repo-writer-runtime-process-event/v1";
  }
  function isWriterWorkerMessageRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }
}
