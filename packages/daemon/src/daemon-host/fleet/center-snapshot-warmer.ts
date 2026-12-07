import type { BaseBackupFormat, BaseBackupMode, ReplicationPosition } from "@harness-anything/storage";
import {
  reusableImmutableSegment,
  segmentBoundaryForRevision,
  snapshotCacheKey,
  type CachedBackupEntry,
} from "./snapshot-segments.ts";

/** Default startup grace delay before the center checks whether attached repos need a warm v4 snapshot. */
export const DEFAULT_SNAPSHOT_WARM_INITIAL_DELAY_MS = 30_000;

/** Default cadence for background warm-snapshot freshness checks on center. */
export const DEFAULT_SNAPSHOT_WARM_INTERVAL_MS = 10 * 60 * 1000;

/** Default revision lag past the latest warm snapshot that triggers a background rolling refresh. */
export const DEFAULT_SNAPSHOT_WARM_LAG_REVISIONS = 10_000;

export type SnapshotWarmAction = "skip" | "build_cold" | "build_rolling";

/**
 * Pure decision rule for whether a repository's v4 basebackup cache needs a background warm build:
 * - `"skip"` when a build is already in flight or the cached segment is valid and within the lag budget.
 * - `"build_cold"` when no reusable cached segment exists (publish immediately for single-flight coalescing).
 * - `"build_rolling"` when a valid cached segment exists but has lagged behind the repository head
 *   by at least `warmLagRevisions` (build in the background without disrupting edges serving the current pin).
 */
export function snapshotWarmAction(input: {
  readonly cached: CachedBackupEntry | undefined;
  readonly currentHead: ReplicationPosition;
  readonly walAvailable: boolean;
  readonly boundaryRevisions: number;
  readonly retentionWindowCommits: number;
  readonly warmLagRevisions: number;
  readonly nowMs: number;
}): SnapshotWarmAction {
  const { cached, currentHead, walAvailable, boundaryRevisions, retentionWindowCommits, warmLagRevisions, nowMs } =
    input;
  if (cached?.building) return "skip";
  const reusable =
    cached !== undefined &&
    walAvailable &&
    reusableImmutableSegment({
      candidate: cached,
      currentHead,
      boundaryRevisions,
      retentionWindowCommits,
      nowMs,
    });
  if (!reusable) return "build_cold";
  if (warmLagRevisions <= 0) return "skip";
  const revisionLag =
    cached.positionRevision === null ? Number.POSITIVE_INFINITY : currentHead.revision - cached.positionRevision;
  return revisionLag >= warmLagRevisions ? "build_rolling" : "skip";
}

export interface CenterSnapshotWarmer {
  readonly start: () => void;
  readonly stop: () => void;
  readonly close: () => Promise<void>;
}

export interface CenterSnapshotWarmerOptions {
  readonly enabled: boolean;
  readonly initialDelayMs: number;
  readonly intervalMs: number;
  readonly warmLagRevisions: number;
  readonly boundaryRevisions: number;
  readonly retentionWindowCommits: number;
  readonly snapshotPinTtlMs: number;
  readonly snapshotMaxPins: number;
  readonly snapshotMaxBytes: number;
  readonly signal: AbortSignal;
  readonly isDraining: () => boolean;
  readonly listEligibleRepoIds: () => readonly string[];
  readonly readReplicationHead: (repoId: string) => ReplicationPosition;
  readonly getCachedBackup: (cacheKey: string) => CachedBackupEntry | undefined;
  readonly isWalAvailable: (cached: CachedBackupEntry) => boolean;
  readonly retireBackup: (cached: CachedBackupEntry) => void;
  readonly evictSnapshotsIfNeeded: () => void;
  readonly startWarmBuild: (input: {
    readonly repoId: string;
    readonly mode: BaseBackupMode;
    readonly format: BaseBackupFormat;
    readonly segmentRevision: number;
    readonly cacheKey: string;
    readonly history: string;
    readonly publishImmediately: boolean;
    readonly superseding?: CachedBackupEntry;
  }) => CachedBackupEntry;
  readonly nowMs?: () => number;
  readonly onError?: (repoId: string | null, error: unknown) => void;
}

const WARM_FORMAT: BaseBackupFormat = "v4";
const WARM_MODE: BaseBackupMode = "split";

/**
 * Bounded, non-blocking background maintenance loop that proactively pre-warms and rolls
 * `fleet-basebackup/v4` split snapshots for attached center repositories.
 */
export function createCenterSnapshotWarmer(options: CenterSnapshotWarmerOptions): CenterSnapshotWarmer {
  const nowMs = options.nowMs ?? (() => Date.now());
  let activeRepoId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlightSweep: Promise<void> | null = null;
  let started = false;
  let stopped = false;

  const canWarm = (): boolean =>
    options.enabled &&
    options.intervalMs > 0 &&
    options.snapshotPinTtlMs > 0 &&
    options.snapshotMaxPins > 0 &&
    options.snapshotMaxBytes > 0;

  const clearScheduledTimer = (): void => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearScheduledTimer();
    options.signal.removeEventListener("abort", stop);
  };

  const scheduleNext = (delayMs: number): void => {
    if (stopped || options.signal.aborted || !canWarm()) return;
    clearScheduledTimer();
    const effectiveDelay = Math.max(0, Math.floor(delayMs));
    timer = setTimeout(() => {
      timer = null;
      if (stopped || options.signal.aborted) return;
      inFlightSweep = runSweep()
        .catch((error: unknown) => {
          reportError(null, error);
        })
        .finally(() => {
          inFlightSweep = null;
          if (!stopped && !options.signal.aborted) scheduleNext(options.intervalMs);
        });
    }, effectiveDelay);
    timer.unref?.();
  };

  const reportError = (repoId: string | null, error: unknown): void => {
    if (stopped || options.signal.aborted) return;
    options.onError?.(repoId, error);
  };

  const warmRepo = async (repoId: string): Promise<void> => {
    if (stopped || options.signal.aborted || options.isDraining() || activeRepoId === repoId) return;
    const currentHead = options.readReplicationHead(repoId);
    const segmentRevision = segmentBoundaryForRevision(currentHead.revision, options.boundaryRevisions);
    const cacheKey = snapshotCacheKey(repoId, WARM_FORMAT, WARM_MODE, segmentRevision);
    options.evictSnapshotsIfNeeded();
    const cached = options.getCachedBackup(cacheKey);
    const walAvailable = cached && !cached.building ? options.isWalAvailable(cached) : true;
    if (cached && !cached.building && !walAvailable && cached.users === 0) {
      options.retireBackup(cached);
    }
    const action = snapshotWarmAction({
      cached: cached?.retired ? undefined : cached,
      currentHead,
      walAvailable,
      boundaryRevisions: options.boundaryRevisions,
      retentionWindowCommits: options.retentionWindowCommits,
      warmLagRevisions: options.warmLagRevisions,
      nowMs: nowMs(),
    });
    if (action === "skip") return;
    activeRepoId = repoId;
    try {
      const built = options.startWarmBuild({
        repoId,
        mode: WARM_MODE,
        format: WARM_FORMAT,
        segmentRevision,
        cacheKey,
        history: currentHead.history,
        publishImmediately: action === "build_cold",
        ...(action === "build_rolling" && cached && !cached.retired ? { superseding: cached } : {}),
      });
      await built.archive;
    } finally {
      activeRepoId = null;
    }
  };

  const runSweep = async (): Promise<void> => {
    if (stopped || options.signal.aborted || options.isDraining()) return;
    const repoIds = options.listEligibleRepoIds();
    for (const repoId of repoIds) {
      if (stopped || options.signal.aborted || options.isDraining()) break;
      await warmRepo(repoId).catch((error: unknown) => {
        reportError(repoId, error);
      });
    }
  };

  return {
    start: () => {
      if (started || stopped || options.signal.aborted || !canWarm()) return;
      started = true;
      options.signal.addEventListener("abort", stop, { once: true });
      scheduleNext(options.initialDelayMs);
    },
    stop,
    close: async () => {
      stop();
      if (inFlightSweep !== null) await inFlightSweep.catch(() => undefined);
    },
  };
}
