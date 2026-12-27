import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import type { PostgresTaskEventStoreRequest, PostgresTaskEventStoreResult } from "@harness-anything/storage";
import type { DaemonRepoMode, EventPublicationKillpoint, ReceiptDiagnostic } from "@harness-anything/kernel";
import type { AgentRuntimeInstanceView } from "./agent-entities.ts";
import type { PreparedRuntimeLaunch, RuntimeInstanceSummary } from "./agent-runtime-instances.ts";
import type { AgentRuntimeNativeSignal } from "./agent-runtime-stream.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import { diagnosticForError } from "./receipt-guidance.ts";
import type { RepoBootstrapInput } from "./repo-bootstrap.ts";
import type {
  RepoCellBinding,
  RepoCellStatus,
  RepoCellWriteQueueHead,
  RepoTaskAction,
  RuntimeIngressAction,
} from "./repo-cell-types.ts";
import type { RuntimeAttemptTerminal, RuntimeDaemonRoute } from "./runtime-spawn.ts";

export const REPO_WRITER_PROTOCOL_VERSION = 1 as const;

export interface RepoWriterBootstrapV1 {
  /** Host-owned liveness signal; a dead commit Worker must wake a synchronous DB caller. */
  readonly commitState?: SharedArrayBuffer;
  /** Host-owned liveness signal for synchronous capability calls; writer exit wakes Atomics.wait. */
  readonly syncState?: SharedArrayBuffer;
  /** Monotonic Worker progress, readable even while the Worker event loop is blocked. */
  readonly readyWatchdogState?: SharedArrayBuffer;
  readonly role?: "reader";
  readonly schema: "harness-repo-writer-bootstrap/v1";
  readonly protocolVersion: typeof REPO_WRITER_PROTOCOL_VERSION;
  readonly config: {
    readonly storage?: import("@harness-anything/storage").DaemonStorageConfig;
    readonly repoId: string;
    readonly rootDir: string;
    readonly userRoot?: string;
    readonly ownerId: string;
    readonly writerGeneration?: number;
    readonly mode?: DaemonRepoMode;
    readonly ledgerMode?: DaemonRepoMode;
    readonly authoredBranch?: string;
    readonly runtimeDaemonRoute?: RuntimeDaemonRoute;
    readonly runtimeInstanceCapacities?: Readonly<Record<string, number>>;
    readonly cloudRuntimeTargets?: NonNullable<RepoWriterInputPorts["cloudRuntime"]>["instanceTargets"];
    readonly bootstrap?: Omit<RepoBootstrapInput, "identityAuthorization"> & {
      readonly identityAuthorization?: SerializableIdentityAuthorization;
    };
    readonly defaultWriterEpochFence?: NonNullable<RepoCellBinding["writerEpochFence"]>;
  };
  readonly capabilities: {
    readonly runtimeInstanceScheduling?: boolean;
    readonly channelOutbound?: boolean;
    /** Only an injected (test) clock crosses threads; a production writer reads its own clock. */
    readonly canonicalStore?: boolean;
    readonly now: boolean;
    readonly killpoint: boolean;
    readonly shouldStop: boolean;
    readonly runtimeInstances: boolean;
    readonly fleetRuntimeInstances?: boolean;
    readonly authorizationCenter: boolean;
    readonly identitySession: boolean;
    readonly prepareRuntimeLaunch: boolean;
    readonly reclaimRuntimeTempDirectory: boolean;
    readonly listRuntimeTempSessionIds: boolean;
    readonly reclaimSettledRuntimeTempDirectories: boolean;
    readonly prepareDaemonGitEnvironment: boolean;
    readonly runtimeLaunch: boolean;
    readonly runtimeSignal: boolean;
  };
}

export interface RepoWriterRequestV1 {
  readonly schema: "harness-repo-writer-request/v1";
  readonly protocolVersion: typeof REPO_WRITER_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly method:
    | "read"
    | "canonicalStore"
    | "hasBuiltinExecutor"
    | "run"
    | "presetRun"
    | "spawnRuntime"
    | "spawnCenterReview"
    | "cancelRuntime"
    | "steerRuntime"
    | "handoffRuntime"
    | "runtimeIngress"
    | "settlePendingMaterialization"
    | "backup"
    | "pruneReplicationLog"
    | "fleetBackup";
  readonly writeRequest?: { readonly state: Int32Array; readonly id: number };
  readonly payload: unknown;
  readonly binding?: SerializableRepoCellBindingV1;
  readonly writerEpoch: SerializableRepoCellBindingV1["writerEpochFence"] | null;
}

export interface RuntimeWriteTurnTiming {
  readonly queuedAtMs: number;
  startedAtMs?: number;
  finishedAtMs?: number;
}

// Keep the PG position on the internal IPC envelope. A symbol survives daemon
// object spreads without adding a field to the closed JSON WriteReceipt schema.
export const writerReplicationSequence = Symbol("writerReplicationSequence");
export const writerLedgerCut = Symbol("writerLedgerCut");

export interface RepoWriterReceiptV1 {
  readonly committed?: { readonly opId: string; readonly revision: number; readonly sequence: number };
  readonly schema: "harness-repo-writer-receipt/v1";
  readonly protocolVersion: typeof REPO_WRITER_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly outcome: OperationalStatus.DaemonOperationOutcome;
  readonly value?: unknown;
  readonly error?: SerializedWriterErrorV1;
  /** Process-monotonic milliseconds when the worker began this request, for queue-vs-execution split. */
  readonly startedAtMs?: number;
  /** Actual dequeue point inside the cell's single-write chain; defaults to `startedAtMs` when absent. */
  readonly executionStartedAtMs?: number;
  /** Measured per turn for runtime methods, including requests that never entered the queue. */
  readonly runtimeWriteTurns?: readonly RuntimeWriteTurnTiming[];
  /** Process-monotonic milliseconds when the worker finished it; same clock as the daemon. */
  readonly finishedAtMs?: number;
  /** The write that held the queue when this request was appended; absent when it did not wait. */
  readonly queueHead?: RepoCellWriteQueueHead;
}

/** Only the command that returned this exact append may advertise its position. */
export function writerReceiptValue({ committed, value }: RepoWriterReceiptV1): unknown {
  if (
    committed &&
    value &&
    typeof value === "object" &&
    "opId" in value &&
    value.opId === committed.opId &&
    "revision" in value &&
    value.revision === committed.revision
  )
    return { ...value, [writerReplicationSequence]: committed.sequence };
  return value;
}

export interface RepoWriterCancelV1 {
  readonly schema: "harness-repo-writer-cancel/v1";
  readonly protocolVersion: typeof REPO_WRITER_PROTOCOL_VERSION;
  readonly requestId: string;
}

export interface RepoWriterStatusV1 {
  readonly schema: "harness-repo-writer-status/v1";
  readonly protocolVersion: typeof REPO_WRITER_PROTOCOL_VERSION;
  readonly kind: "ready" | "cut" | "status" | "attach-progress" | "closed";
  readonly status?: RepoCellStatus;
  /** This worker acquires the host slot at the exclusive RepoCell write seam. */
  readonly stagedWriteSlot?: boolean;
  readonly bootstrapReceipt?: unknown;
  readonly ledgerCut?: ReturnType<import("./repo-cell-types.ts").ReplicaCutSource["ledgerCut"]>;
  readonly error?: SerializedWriterErrorV1;
}

export interface RepoWriterControlV1 {
  readonly schema: "harness-repo-writer-control/v1";
  readonly protocolVersion: typeof REPO_WRITER_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly command: "recover" | "drain" | "crash" | "hibernate";
}

export type RepoWriterMessageV1 =
  | RepoWriterBootstrapV1
  | RepoWriterRequestV1
  | RepoWriterReceiptV1
  | RepoWriterCancelV1
  | RepoWriterStatusV1
  | RepoWriterControlV1;

type IdentityAuthorization = NonNullable<RepoCellBinding["identityAuthorization"]>;
export type SerializableIdentityAuthorization = Omit<IdentityAuthorization, "session" | "center"> & {
  readonly session?: Omit<NonNullable<IdentityAuthorization["session"]>, "currentAccessToken" | "provider"> & {
    readonly currentAccessToken?: true;
  };
  readonly center?: true;
};
export type SerializableRepoCellBindingV1 = Omit<
  RepoCellBinding,
  "withWriterEpochFence" | "identityAuthorization" | "retainAuthorization"
> & {
  readonly identityAuthorization?: SerializableIdentityAuthorization;
};

export function serializableIdentityAuthorization(
  credential: IdentityAuthorization,
): SerializableIdentityAuthorization {
  const { session, center } = credential;
  const marker = center ? { center: true as const } : {};
  if (!session) return marker;
  const { currentAccessToken, provider: _provider, ...data } = session;
  return { ...marker, session: { ...data, ...(currentAccessToken ? { currentAccessToken: true as const } : {}) } };
}

export function serializableRepoCellBinding(binding: RepoCellBinding): SerializableRepoCellBindingV1 {
  const {
    withWriterEpochFence: _fence,
    retainAuthorization: _retain,
    preparedRuntimeSettlement: _preparedRuntimeSettlement,
    identityAuthorization,
    ...serializable
  } = binding;
  return {
    ...serializable,
    ...(identityAuthorization
      ? { identityAuthorization: serializableIdentityAuthorization(identityAuthorization) }
      : {}),
  };
}

export interface SerializedWriterErrorV1 {
  readonly name: string;
  readonly message: string;
  readonly stack: string | null;
  readonly code: string | null;
  readonly status?: number | null;
  readonly executionRejectionReason?: string | null;
  readonly executionRejectionRole?: string | null;
  readonly data: JsonObject | null;
  readonly diagnostic: ReceiptDiagnostic | null;
}

export type RepoWriterCapabilityName =
  | "canonicalStore"
  | "now"
  | "killpoint"
  | "shouldStop"
  | "runtimeInstances"
  | "fleetRuntimeInstances"
  | "runtimeInstanceScheduling"
  | "channelOutbound"
  | "authorizationCenter"
  | "identitySession"
  | "currentAccessToken"
  | "retainCurrentAccessToken"
  | "releaseCurrentAccessToken"
  | "prepareRuntimeLaunch"
  | "cloudRuntimeRequest"
  | "reclaimRuntimeTempDirectory"
  | "listRuntimeTempSessionIds"
  | "reclaimSettledRuntimeTempDirectories"
  | "prepareDaemonGitEnvironment"
  | "runtimeLaunch"
  | "runtimeTerminate"
  | "runtimeTerminateTree"
  | "runtimeLiveDescendantPids"
  | "bootstrap"
  | "runtimeOutcome"
  | "runtimeSignal"
  | "attemptTerminal"
  | "lifecycle"
  | "fleetBaseBackupTrace"
  | "writeOperation"
  | "writeQueued"
  | "acquireWriteSlot"
  | "releaseWriteSlot";

export type RuntimeInstanceSchedulingCall =
  | { readonly operation: "snapshot" }
  | { readonly operation: "record"; readonly instanceId: string }
  | { readonly operation: "activate"; readonly runtimeSessionId: string; readonly instanceId: string }
  | { readonly operation: "deactivate"; readonly runtimeSessionId: string }
  | {
      readonly operation: "select";
      readonly input: import("./runtime-spawn-mission.ts").RuntimeInstanceSelectionRequest;
    };

export interface RepoWriterFleetBaseBackupTraceV1 {
  readonly requestId: string;
  readonly phase: RepoWriterFleetBaseBackupTraceKind;
  readonly repoId: string | null;
}

/** Diagnostics channel lifecycle markers, not a persisted domain status vocabulary. */
export type RepoWriterFleetBaseBackupTraceKind = "start" | "asyncStart" | "end";

export interface RepoWriterCapabilityCallV1 {
  readonly schema: "harness-repo-writer-capability-call/v1";
  readonly callId: string;
  readonly capability: RepoWriterCapabilityName;
  readonly payload: unknown;
  readonly sync?: { readonly state: SharedArrayBuffer; readonly bytes: SharedArrayBuffer };
}

export interface RepoWriterCapabilityResultV1 {
  readonly schema: "harness-repo-writer-capability-result/v1";
  readonly callId: string;
  readonly outcome: OperationalStatus.DaemonOperationOutcome;
  readonly value?: unknown;
  readonly error?: SerializedWriterErrorV1;
}

export interface RuntimeProcessEventV1 {
  readonly schema: "harness-repo-writer-runtime-process-event/v1";
  readonly processId: string;
  readonly kind: "output" | "error" | "exit";
  readonly lossReason?: string;
  readonly chunk?: string;
  readonly persisted?: boolean;
  readonly code?: number | null;
}

export type RepoWriterRunPayload = {
  readonly action: RepoTaskAction;
};
export type RepoWriterRuntimeIngressPayload = { readonly action: RuntimeIngressAction };
export type RepoWriterPrepareLaunchPayload = {
  readonly instanceId: string;
  readonly request: Parameters<NonNullable<RepoWriterInputPorts["prepareRuntimeLaunch"]>>[1];
};
export interface RepoWriterInputPorts {
  readonly cloudRuntime?: import("./runtime-spawn-types.ts").RuntimeSpawnerInput["cloudRuntime"];
  readonly runtimeInstances?: () => readonly RuntimeInstanceSummary[];
  readonly fleetRuntimeInstances?: () => readonly AgentRuntimeInstanceView[];
  readonly prepareRuntimeLaunch?: (
    instanceId: string,
    request: {
      readonly cwd: string;
      readonly repoRoot?: string;
      readonly prompt: string;
      readonly model?: string;
      readonly effort?: string;
      readonly providerSessionId?: string;
      readonly permissionMode?: string;
    },
  ) => Promise<PreparedRuntimeLaunch>;
  readonly prepareDaemonGitEnvironment?: (
    instanceId: string,
    provider: "github" | "gitlab",
    repoId: string,
  ) => Promise<NodeJS.ProcessEnv | null>;
  readonly now?: () => string;
  readonly killpoint?: (point: EventPublicationKillpoint) => void;
  readonly shouldStop?: () => boolean;
  readonly onRuntimeOutcome?: (event: unknown) => void;
  readonly onRuntimeSignal?: (runtimeSessionId: string, signal: AgentRuntimeNativeSignal) => void;
  readonly onAttemptTerminal?: (terminal: RuntimeAttemptTerminal) => void;
}

export function serializeWriterError(error: unknown): SerializedWriterErrorV1 {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  return {
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? (error.stack ?? null) : null,
    code: typeof record?.code === "string" ? record.code : null,
    ...(typeof record?.status === "number" ? { status: record.status } : {}),
    ...(typeof record?.executionRejectionReason === "string"
      ? { executionRejectionReason: record.executionRejectionReason }
      : {}),
    ...(typeof record?.executionRejectionRole === "string"
      ? { executionRejectionRole: record.executionRejectionRole }
      : {}),
    data: isWriterJsonRecord(record?.data) ? (record.data as JsonObject) : null,
    diagnostic: diagnosticForError(error) ?? null,
  };
}

export function deserializeWriterError(error: SerializedWriterErrorV1): Error {
  return Object.assign(new Error(error.message), {
    name: error.name,
    ...(error.stack ? { stack: error.stack } : {}),
    ...(error.code ? { code: error.code } : {}),
    ...(typeof error.status === "number" ? { status: error.status } : {}),
    ...(typeof error.executionRejectionReason === "string"
      ? { executionRejectionReason: error.executionRejectionReason }
      : {}),
    ...(typeof error.executionRejectionRole === "string"
      ? { executionRejectionRole: error.executionRejectionRole }
      : {}),
    ...(error.data ? { data: error.data } : {}),
    ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
  });
}

function isWriterJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One complete database operation; no SQL/client handles or per-row calls cross the writer protocol. */
export interface RepoWriterCanonicalStoreCall {
  readonly requestId: string;
  readonly request: PostgresTaskEventStoreRequest;
}
export type RepoWriterCanonicalStoreCapability = (
  request: PostgresTaskEventStoreRequest,
  signal?: AbortSignal,
) => Promise<PostgresTaskEventStoreResult>;

/** Reader workers use the existing writer RPC envelope and serialization contracts. */
export interface RepoReadPayload {
  /** Client lifetime identity: identical repository configuration still requires a handle handoff. */
  readonly readerId?: string;
  readonly config: Pick<
    import("./repo-cell-types.ts").RepoCellOpenInput,
    "repoId" | "rootDir" | "userRoot" | "storage" | "mode" | "ledgerMode" | "authoredBranch"
  >;
  readonly method: string;
  readonly args: readonly unknown[];
  readonly edge?: {
    readonly config: import("./client/fleet-edge-config.ts").FleetEdgeConfig | null;
    readonly pin?: import("../fleet-sync/fleet/replica-generation.ts").BorrowedReplicaGeneration;
  };
  readonly now?: string;
  readonly cursorSecret?: string | Uint8Array;
  readonly runtimeInstances?: readonly RuntimeInstanceSummary[];
  readonly fleetRuntimeInstances?: readonly AgentRuntimeInstanceView[];
}
