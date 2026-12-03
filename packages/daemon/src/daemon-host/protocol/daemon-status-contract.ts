import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
import { materializationStateWords } from "./daemon-protocol-vocabulary.ts";

export interface DaemonRepoAttachProgress {
  readonly phase: OperationalStatus.RepoAttachPhase;
  readonly applied: number | null;
  readonly total: number | null;
  readonly watermark: number | null;
}

export interface DaemonStatusResult {
  readonly ok: true;
  readonly daemonId: string;
  readonly pid: number;
  readonly startedAt: string;
  readonly entry: "source" | "dist";
  readonly build: {
    readonly version: string;
    readonly commit: string | null;
    readonly loadedBuildId: string | null;
    readonly diskBuildId: string | null;
    readonly drifted: boolean;
  };
  readonly connections: readonly {
    readonly id: string;
    readonly kind: "local" | "remote-endpoint" | "fleet-center";
    readonly displayName: string;
    readonly state: OperationalStatus.RepoRegistrationState;
    readonly endpoint?: string;
  }[];
  readonly repos: readonly {
    readonly repoId: string;
    readonly rootDir: string;
    readonly mode: "local" | "remote-proxy" | "remote-center" | "remote-edge" | null;
    readonly state: OperationalStatus.RepoCellAttachmentState;
    readonly generation: number | null;
    readonly queueDepth: number | null;
    readonly projectionWatermark?: number;
    readonly ledgerRevision?: number;
    readonly lastError: string | null;
    readonly causeClass: "data-shape" | "infrastructure" | "projection" | null;
    readonly recoveryMs: number | null;
    readonly materialization: {
      readonly state: (typeof materializationStateWords)[number];
      readonly lastCheckpointRevision: number;
      readonly lastCheckpointAt: string | null;
      readonly pendingWalEvents: number;
      readonly retryElapsedMs?: number;
      readonly reason?: "git_diverged" | "deterministic_failure" | "retry_budget_exhausted";
      readonly lastError?: string;
    } | null;
    readonly attach?: DaemonRepoAttachProgress;
    readonly registrationState?: OperationalStatus.RepoRegistrationState;
    readonly nextAction?: string;
  }[];
  readonly fleetVersionWarnings?: readonly string[];
  readonly edgeAutoUpgrade?: {
    readonly enabled: boolean;
    readonly configuration: string;
    readonly decision: OperationalStatus.EdgeAutoUpgradePhase;
    readonly targetCommit: string | null;
    readonly reason: string;
    readonly lockHeld: boolean;
    readonly blockedCommitCount: number;
    readonly activeRuntimeCount: number;
    readonly activeDispatchStreamCount: number;
  };
  readonly summary: string;
}
