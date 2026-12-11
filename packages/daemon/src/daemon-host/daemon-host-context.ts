import type { DaemonHomeOverviewResult } from "./home/home-overview-types.ts";
import type { CommandTopology } from "@harness-anything/preset/internal/preset-command-contract";
import type { DaemonRepoMode, InvalidDaemonRegistryRepo } from "@harness-anything/kernel";
import type { registerDaemonRepo } from "@harness-anything/storage";
import type { AgentRuntimeInstanceView } from "./agent-entities.ts";
import type { RuntimeInstanceSummary, openRuntimeInstanceStore } from "./agent-runtime-instances.ts";
import type { DaemonBuildObserver } from "./build-identity.ts";
import type { DaemonHostOpenInput } from "./daemon-host-types.ts";
import type { DaemonHost } from "./daemon-host-types.ts";
import type { RuntimeForwardingRequest } from "./fleet/forwarding-port.ts";
import type { FleetVersionWarning } from "./fleet/peer.ts";
import type { FleetTlsCenter } from "./fleet/center.ts";
import type { DaemonControlReceipt } from "./gui-s3-control.ts";
import type { JsonObject } from "./protocol/json-rpc-types.ts";
import type { makeRecoveryProbe } from "./recovery-state.ts";
import type { RepoCell, RepoCellStatus } from "./repo-cell-types.ts";
import type { RepoModeAdmission } from "./repo-mode.ts";
import type { RuntimeDaemonRoute } from "./runtime-spawn.ts";
import type { makeScheduleScheduler } from "./schedule-scheduler.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";
import type { makeWarmingSettlement } from "./daemon-host-errors.ts";
import type { RuntimeProviderHealthStore } from "../runtime-engine/runtime-provider-health.ts";
import type { RemoteProxyManager } from "./remote-proxy.ts";
import type { WriterEpochFenceDescriptor, WriterEpochLease } from "@harness-anything/storage";
import type { openDecisionProviderService } from "./decision-provider.ts";
import type { openDecisionPointExecutor } from "./decision-point-executor.ts";
import type { RepoWatermarkReadCache } from "./watermark-read-cache.ts";

export interface DaemonPoint extends JsonObject {
  readonly daemonId: string;
  readonly pid: number;
  readonly startedAt: string;
}

export interface DaemonRuntimePorts {
  readonly cloudRuntime?: DaemonHostOpenInput["cloudRuntime"];
  readonly runtimeInstanceDispatchState?: import("@harness-anything/kernel/internal/domain/runtime-instance-scheduling.ts").RuntimeInstanceDispatchState;
  readonly runtimeInstances: () => readonly RuntimeInstanceSummary[];
  readonly fleetRuntimeInstances?: () => readonly AgentRuntimeInstanceView[];
  readonly runtimeProviderHealth: RuntimeProviderHealthStore;
  readonly prepareRuntimeLaunch: ReturnType<typeof openRuntimeInstanceStore>["prepareLaunch"];
  readonly prepareCloudRelay: ReturnType<typeof openRuntimeInstanceStore>["prepareCloudRelay"];
  readonly reclaimRuntimeTempDirectory: ReturnType<typeof openRuntimeInstanceStore>["reclaimRuntimeTempDirectory"];
  readonly listRuntimeTempSessionIds: ReturnType<typeof openRuntimeInstanceStore>["listRuntimeTempSessionIds"];
  readonly reclaimSettledRuntimeTempDirectories: ReturnType<
    typeof openRuntimeInstanceStore
  >["reclaimSettledRuntimeTempDirectories"];
  readonly prepareDaemonGitEnvironment: ReturnType<typeof openRuntimeInstanceStore>["prepareDaemonGitEnvironment"];
}

export interface RegisteredRepoInput {
  readonly repoId: string;
  readonly canonicalRoot: string;
  readonly authoredBranch: string | null;
  readonly mode: DaemonRepoMode;
}

export interface AttachProgress {
  readonly attachIndex: number;
  readonly attachTotal: number;
}

interface HostMaps {
  readonly cells: Map<string, RepoCell>;
  readonly warming: Map<string, RepoCellStatus>;
  readonly unavailable: Map<string, RepoCellStatus>;
}

export interface DaemonHostAdmissionContext {
  readonly input: DaemonHostOpenInput;
  readonly unavailable: Map<string, RepoCellStatus>;
  readonly admitHostMode: (
    repoId: string,
    command: CommandTopology,
    auth: DaemonAuthenticationContext,
  ) => RepoModeAdmission;
  readonly hostCodedError: (code: string, message: string, data?: JsonObject) => Error;
  readonly point: () => DaemonPoint;
  readonly code: (error: unknown) => string;
  readonly daemonErrorMessage: (error: unknown) => string;
  readonly diagnosticForError: typeof import("./daemon-host-errors.ts").diagnosticForError;
  readonly controls: Map<string, DaemonControlReceipt>;
  latestControl: DaemonControlReceipt | null;
  /** Daemon-close lifetime; aborts parked waits and in-flight edge forwarding/retry. */
  readonly closeSignal: AbortSignal;
}

export interface DaemonHostRegistryContext extends HostMaps, DaemonHostAdmissionContext {
  readonly input: DaemonHostOpenInput;
  readonly settleWarming: (repoId: string) => void;
  readonly openings: Map<string, Promise<void>>;
  readonly performOpenRegistered: (repo: RegisteredRepoInput, progress?: AttachProgress) => Promise<void>;
  readonly raceAttachBudget: (
    opening: Promise<void>,
    repoId: string,
    rootDir: string,
    progress?: AttachProgress,
  ) => Promise<void>;
  readonly attachTimeoutMs: number;
  readonly attachBudgetError: (repoId: string, timeoutMs: number) => Error;
  readonly openCell: NonNullable<DaemonHostOpenInput["openCell"]>;
  readonly writerEpochFence: (repoId: string, rootDir?: string) => WriterEpochFenceDescriptor;
  readonly runtimePorts: DaemonRuntimePorts;
  readonly decisionPointExecutorFor: (repoId: string, rootDir: string) => ReturnType<typeof openDecisionPointExecutor>;
  readonly runtimeDaemonRoute: RuntimeDaemonRoute;
  readonly fleetCursorSecret?: () => string | Buffer | Uint8Array | undefined;
  readonly sessionCenter?: import("@harness-anything/kernel").IdentitySessionPort["center"];
  readonly authorizationCenter: import("./transport/auth-context.ts").IdentityCenterAuthority;
  readonly identitySession: NonNullable<import("./repo-cell-types.ts").RepoCellOpenInput["identitySession"]>;
  readonly scheduleScheduler: ReturnType<typeof makeScheduleScheduler>;
  readonly onAutoClaimTrigger: (
    reason: string,
    releasedTask?: { readonly repoId: string; readonly taskId: string },
  ) => void;
  readonly forwardRuntime: (input: RuntimeForwardingRequest) => Promise<JsonObject | null>;
  readonly invalidRepoId: (repo: InvalidDaemonRegistryRepo) => string;
  readonly closeCell: (repoId: string) => Promise<void>;
  readonly watermarkReadCache?: RepoWatermarkReadCache;
  readonly unavailableProbes: Map<string, ReturnType<typeof makeRecoveryProbe>>;
  readonly latchUnavailable: (repoId: string, status: RepoCellStatus) => void;
  readonly invalidRegistryStatus: (repo: InvalidDaemonRegistryRepo) => RepoCellStatus;
  readonly pruneMissingRoot: (repo: {
    readonly repoId: string;
    readonly canonicalRoot: string;
    readonly registeredAt: string;
  }) => boolean;
  readonly markWarming: (repoId: string, status: RepoCellStatus) => void;
  readonly warmingStatus: (repo: {
    readonly repoId: string;
    readonly canonicalRoot: string;
    readonly mode: DaemonRepoMode;
  }) => RepoCellStatus;
  readonly publishRepoStatus?: (repoId: string, status: RepoCellStatus) => void;
  readonly openRegistered: (repo: RegisteredRepoInput, progress?: AttachProgress) => Promise<void>;
  readonly unavailableStatus: (repoId: string, rootDir: string, mode: DaemonRepoMode, error: unknown) => RepoCellStatus;
  readonly waitForWarming: (repoId: string) => Promise<void>;
  readonly now: () => string;
  readonly warmingSettlements: Map<string, ReturnType<typeof makeWarmingSettlement>>;
  readonly startInitialAttachments: () => Promise<void>;
  initialAttachPriority: string | null;
  prioritizeInitialAttachment: (repoId: string) => void;
  initialAttachments: Promise<void> | null;
  readonly attachInitial: () => Promise<void>;
  readonly repos: readonly (RegisteredRepoInput & { readonly registeredAt: string })[];
  closing: boolean;
}

export interface DaemonHostApiContext extends HostMaps, DaemonHostAdmissionContext {
  readonly remoteProxy: RemoteProxyManager;
  readonly runtimePorts: DaemonRuntimePorts;
  readonly decisionPointExecutorFor: DaemonHostRegistryContext["decisionPointExecutorFor"];
  readonly markWarming: DaemonHostRegistryContext["markWarming"];
  readonly warmingStatus: DaemonHostRegistryContext["warmingStatus"];
  readonly latchUnavailable: DaemonHostRegistryContext["latchUnavailable"];
  readonly unavailableStatus: DaemonHostRegistryContext["unavailableStatus"];
  readonly openCell: DaemonHostRegistryContext["openCell"];
  readonly failedConfigureVerify: typeof import("./daemon-host-errors.ts").failedConfigureVerify;
  readonly hostCodedError: typeof import("./daemon-host-errors.ts").hostCodedError;
  readonly binding: (
    rootDir: string,
    auth: DaemonAuthenticationContext,
    executor?: import("./repo-cell-types.ts").RepoCellBinding["actor"]["executor"],
    writerRepoId?: string,
    replicaRead?: boolean,
  ) => Promise<import("./repo-cell-types.ts").RepoCellBinding>;
  readonly writerEpochFence: (repoId: string, rootDir?: string) => WriterEpochFenceDescriptor;
  readonly writerEpochLease: (repoId: string, rootDir?: string) => WriterEpochLease;
  readonly writerEpochHighWatermark: (repoId: string) => number;
  readonly retireWriterEpoch: (repoId: string) => void;
  readonly resetWriterEpochHandle: (repoId: string) => void;
  readonly closeDaemonWriterEpoch: () => void;
  readonly attach: (
    rootDir: string,
    repoId: string,
    mode?: DaemonRepoMode,
  ) => Promise<ReturnType<typeof registerDaemonRepo>>;
  /** The login listener's certificate pair for TLS surfaces without their own explicit certificate. */
  readonly loginListenerCertificate: () => {
    readonly certificateFile: string;
    readonly certificateKeyFile: string;
  } | null;
  readonly authorizationCenter: import("./transport/auth-context.ts").IdentityCenterAuthority;
  readonly identitySession: NonNullable<import("./repo-cell-types.ts").RepoCellOpenInput["identitySession"]>;
  readonly sessionCenter?: import("@harness-anything/kernel").IdentitySessionPort["center"];
  readonly oidc: import("@harness-anything/kernel").IdentitySessionPort;
  readonly ensureRbacResumed?: () => Promise<void>;
  readonly accessAdmin: import("./access-admin-service.ts").AccessAdminService;
  readonly localOnly: typeof import("./daemon-host-status.ts").localOnly;
  readonly settleWarming: (repoId: string) => void;
  readonly closeCell: (repoId: string) => Promise<void>;
  readonly watermarkReadCache?: RepoWatermarkReadCache;
  readonly publicRegistryRepo: typeof import("./daemon-host-status.ts").publicRegistryRepo;
  readonly rejectHostAction: typeof import("./daemon-host-errors.ts").rejectHostAction;
  readonly attemptHostRecovery: (repoId: string) => Promise<void>;
  readonly warmingMessage: (repoId: string) => string;
  readonly requiredCell: typeof import("./daemon-host-status.ts").requiredCell;
  readonly rejectPresetRun: typeof import("./daemon-host-errors.ts").rejectPresetRun;
  readonly recoverableRunId: typeof import("./daemon-host-errors.ts").recoverableRunId;
  readonly requireHostMode: (repoId: string, command: CommandTopology, auth: DaemonAuthenticationContext) => void;
  fleetCenter: FleetTlsCenter | null;
  readonly triggerCenterReviewFallback?: (reason: string) => void;
  readonly edgeRuntimeOwners: Map<string, ReturnType<typeof import("./fleet-edge-runtime.ts").openFleetEdgeRuntime>>;
  readonly runtimeDaemonRoute: RuntimeDaemonRoute;
  readonly scheduleScheduler: ReturnType<typeof makeScheduleScheduler>;
  readonly onAutoClaimTrigger: DaemonHostRegistryContext["onAutoClaimTrigger"];
  readonly forwardRuntime: DaemonHostRegistryContext["forwardRuntime"];
  readonly migrateEdgeWorkspace: (repoId: string, oldRoot: string, newRoot: string) => Promise<void>;
  readonly instances: ReturnType<typeof openRuntimeInstanceStore>;
  readonly decisionProviders: ReturnType<typeof openDecisionProviderService>;
  readonly requiredText: typeof import("./daemon-host-status.ts").requiredText;
  readonly refreshRegistry: () => Promise<void>;
  /** Raw repository opens remain owned until their underlying Cell settles, even after the attach budget. */
  readonly openings: Map<string, Promise<void>>;
  /** Every replica task stays owned until its abort path and confirmation tail have settled. */
  readonly replicaSyncTasks: Set<Promise<void>>;
  readonly replicaSyncControllers: Map<
    string,
    { readonly controller: AbortController; readonly config: string; task: Promise<void> }
  >;
  /** Starts, restarts (changed fleet-edge.json) or stops each remote-edge replica stream. */
  readonly startReplicaSyncs: () => void;
  readonly startReplicaSyncsFor: (repoId: string) => void;
  readonly withReplicaSyncFence: <T>(
    repoId: string,
    operation: () => Promise<T>,
    options?: { readonly handoffReplicaSync?: () => void; readonly preemptBackground?: boolean },
  ) => Promise<T>;
  readonly repointStreamHooks: (repoId: string) => import("./fleet-center-admission.ts").FleetEdgeRepointStreamHooks;
  readonly edgeSyncConfigFence: import("./fleet-center-admission.ts").FleetEdgeSyncConfigFence;
  readonly fleetVersionWarnings: Map<string, FleetVersionWarning>;
  readonly edgeAutoUpgradeStatus?: () => import("./edge-auto-upgrade.ts").EdgeAutoUpgradeStatusSnapshot;
  /** This node's runtimes whose recovery keeps failing; the edge agenda shows them to the owner. */
  readonly runtimeRecoveryWatch: import("./runtime-recovery-watch.ts").RuntimeRecoveryWatch;
  readonly settleControl: (pending: DaemonControlReceipt, ok: boolean, error?: unknown) => void;
  readonly buildObserver: DaemonBuildObserver;
  readonly startInitialAttachments: () => Promise<void>;
  readonly initialAttachmentsSettled?: () => boolean;
  readonly fleetCenterRestoreFailed?: () => boolean;
  readonly sortedRepoIds?: () => readonly string[];
  readonly publishRepoStatus?: (repoId: string, status: RepoCellStatus) => void;
  readonly identityReadiness?: () =>
    | "ready"
    | "identity_not_configured"
    | "identity_verifying"
    | "identity_authority_sync_pending"
    | "identity_unavailable";
  readonly waitForWarming: (repoId: string) => Promise<void>;
  closing: boolean;
  initialAttachments: Promise<void> | null;
  readonly host: DaemonHost;
  readonly system: (auth: DaemonAuthenticationContext) => JsonObject;
  readonly home: (auth: DaemonAuthenticationContext) => Promise<DaemonHomeOverviewResult>;
  readonly now: () => string;
  readonly startedAt: string;
}
