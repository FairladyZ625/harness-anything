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

/** Default spacing between consecutive repository snapshot builds in one warm sweep. */
export const DEFAULT_SNAPSHOT_WARM_INTER_REPO_DELAY_MS = 2_000;

export type SnapshotWarmAction = "skip" | "build_cold" | "build_rolling";

interface SnapshotWarmRepoCandidate {
  readonly repoId: string;
  readonly state: string;
  readonly mode?: string | null;
}

/**
 * Selects attached repositories eligible for background snapshot warming:
 * - `"remote-center"` repositories always serve remote edges and pre-warm even before the first edge joins.
 * - `"local"` (or omitted mode) repositories are warmed only once at least one durable replication slot exists
 *   unless `includeUnslottedLocal` is explicitly set (explicit full-repository warming), keeping default
 *   startup warm cost O(K) in edge-served repositories rather than O(N) in local repositories.
 * - Non-attached, `"remote-edge"`, `"remote-proxy"`, and excluded (relocated/migrating) repositories are skipped.
 */
export function selectSnapshotWarmRepoIds(input: {
  readonly repos: readonly SnapshotWarmRepoCandidate[];
  readonly replicationSlots: readonly { readonly repoId: string }[];
  readonly includeUnslottedLocal?: boolean;
  readonly isExcluded?: (repoId: string) => boolean;
}): readonly string[] {
  const includeUnslottedLocal = input.includeUnslottedLocal === true;
  const slottedRepoIds = includeUnslottedLocal ? null : new Set(input.replicationSlots.map((slot) => slot.repoId));
  const eligible: string[] = [];
  for (const repo of input.repos) {
    if (repo.state !== "attached") continue;
    const isRemoteCenter = repo.mode === "remote-center";
    const isLocal = repo.mode === undefined || repo.mode === "local";
    if (!isRemoteCenter && !isLocal) continue;
    if (!isRemoteCenter && !includeUnslottedLocal && !slottedRepoIds!.has(repo.repoId)) continue;
    if (input.isExcluded?.(repo.repoId)) continue;
    eligible.push(repo.repoId);
  }
  return eligible;
}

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
  readonly interRepoDelayMs?: number;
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
  const rawInterRepoDelayMs = options.interRepoDelayMs ?? DEFAULT_SNAPSHOT_WARM_INTER_REPO_DELAY_MS;
  const interRepoDelayMs = Number.isFinite(rawInterRepoDelayMs) ? Math.max(0, Math.floor(rawInterRepoDelayMs)) : 0;
  let activeRepoId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let finishInterRepoDelay: (() => void) | null = null;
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

  const clearInterRepoDelay = (): void => {
    const finish = finishInterRepoDelay;
    finishInterRepoDelay = null;
    finish?.();
  };

  const waitInterRepoDelay = (delayMs: number): Promise<void> => {
    if (delayMs <= 0 || stopped || options.signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(delayTimer);
        options.signal.removeEventListener("abort", done);
        if (finishInterRepoDelay === done) finishInterRepoDelay = null;
        resolve();
      };
      const delayTimer = setTimeout(done, delayMs);
      delayTimer.unref?.();
      finishInterRepoDelay = done;
      options.signal.addEventListener("abort", done, { once: true });
    });
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearScheduledTimer();
    clearInterRepoDelay();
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

  const planWarm = (repoId: string) => {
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
    return { currentHead, segmentRevision, cacheKey, cached, action };
  };

  const warmRepo = async (
    repoId: string,
    shouldDelayBeforeBuild: boolean,
    markBuildAttempted: () => void,
  ): Promise<void> => {
    if (stopped || options.signal.aborted || options.isDraining() || activeRepoId === repoId) return;
    let plan = planWarm(repoId);
    if (plan.action === "skip") return;
    if (shouldDelayBeforeBuild && interRepoDelayMs > 0) {
      await waitInterRepoDelay(interRepoDelayMs);
      if (stopped || options.signal.aborted || options.isDraining() || activeRepoId === repoId) return;
      plan = planWarm(repoId);
      if (plan.action === "skip") return;
    }
    activeRepoId = repoId;
    markBuildAttempted();
    try {
      const built = options.startWarmBuild({
        repoId,
        mode: WARM_MODE,
        format: WARM_FORMAT,
        segmentRevision: plan.segmentRevision,
        cacheKey: plan.cacheKey,
        history: plan.currentHead.history,
        publishImmediately: plan.action === "build_cold",
        ...(plan.action === "build_rolling" && plan.cached && !plan.cached.retired ? { superseding: plan.cached } : {}),
      });
      await built.archive;
    } finally {
      activeRepoId = null;
    }
  };

  const runSweep = async (): Promise<void> => {
    if (stopped || options.signal.aborted || options.isDraining()) return;
    const repoIds = options.listEligibleRepoIds();
    let builtInSweep = false;
    for (const repoId of repoIds) {
      if (stopped || options.signal.aborted || options.isDraining()) break;
      await warmRepo(repoId, builtInSweep, () => {
        builtInSweep = true;
      }).catch((error: unknown) => {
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
