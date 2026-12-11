import { sha256Text, stableStringify } from "@harness-anything/kernel";
import { storageReadPolicy } from "@harness-anything/kernel/internal/domain/storage-read-policy.ts";
import { attachPreSerializedResultJson } from "./protocol/json-rpc-encoding.ts";
import type { DaemonGuiReadResultMap, DaemonGuiRpcReadMethod } from "./protocol/daemon-protocol.contract.ts";
import type { RepoCell, RepoCellBinding, RepoCellStatus } from "./repo-cell-types.ts";
import type { DaemonAuthenticationContext } from "./transport/auth-context.ts";

/**
 * Single-point cross-cutting watermark read-cache port (dec_66CE6F92 / dec_25C40712521008951E7EBDF56B/CH1).
 *
 * Proven pure-projection deterministic repository read methods eligible for watermark caching:
 * - `repo.entity.kinds.read` (~850 KB catalog derived purely from canonical vertical declaration + decisions)
 * - `repo.vertical.declaration.read` (derived purely from canonical vertical declaration document)
 * - `repo.workspace.summary.read` (derived purely from projection.readWorkspaceSummary())
 *
 * Explicitly excluded:
 * - `repo.settings.read`: merges machine-local `settings.local.json` outside projection watermark.
 * - `repo.tasks.list`: even with `statusSource: "raw"`, `guiTasks()` runs live Git closeout probes
 *   and live FS `isLinkedWorktree()` checks.
 * - `repo.fleet.overview.read`, `repo.gui.catalog.snapshot`, `repo.agentRuntime.tokenUsage`,
 *   `daemon.gui.home.read`: depend on live transport, local FS, runtime, or wall-clock state.
 */
export const PURE_PROJECTION_WATERMARK_CACHED_METHODS: ReadonlySet<DaemonGuiRpcReadMethod> =
  new Set<DaemonGuiRpcReadMethod>([
    "repo.entity.kinds.read",
    "repo.vertical.declaration.read",
    "repo.workspace.summary.read",
  ]);

export function isWatermarkCachedReadMethod(method: DaemonGuiRpcReadMethod): boolean {
  return PURE_PROJECTION_WATERMARK_CACHED_METHODS.has(method);
}

export interface RepoWatermarkReadCacheOptions {
  readonly maxBytes?: number;
  readonly maxEntries?: number;
  readonly maxEntryBytes?: number;
}

export interface WatermarkReadCacheKey {
  readonly repoId: string;
  readonly generation: number;
  readonly watermark: number;
  readonly method: string;
  readonly principalScopeKey: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface WatermarkReadCacheEntry<T> {
  readonly result: T;
  readonly serializedJson: string;
  readonly byteLength: number;
}

export interface WatermarkReadCacheLoadOptions<T> {
  readonly shouldCache?: (result: T) => boolean;
}

export interface WatermarkReadCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly singleFlightCoalesced: number;
  readonly evictions: number;
  readonly entries: number;
  readonly bytes: number;
}

export interface RepoWatermarkReadCache {
  readonly getOrLoad: <T>(
    key: WatermarkReadCacheKey,
    loader: () => Promise<T>,
    options?: WatermarkReadCacheLoadOptions<T>,
  ) => Promise<WatermarkReadCacheEntry<T>>;
  readonly invalidateRepo: (repoId: string) => number;
  readonly clear: () => void;
  readonly stats: () => WatermarkReadCacheStats;
}

interface StoredWatermarkCacheEntry {
  readonly repoId: string;
  readonly entry: WatermarkReadCacheEntry<unknown>;
}

interface InFlightWatermarkLoad {
  readonly repoId: string;
  invalidated: boolean;
  readonly promise: Promise<WatermarkReadCacheEntry<unknown>>;
}

const mapDelete = Map.prototype.delete;
const setDelete = Set.prototype.delete;

function normalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalizeJsonValue);
  const record = value as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) normalized[key] = normalizeJsonValue(entry);
  }
  return normalized;
}

function canonicalParamsHash(params: Readonly<Record<string, unknown>> | undefined): string {
  if (params === undefined) return "empty";
  const normalized = normalizeJsonValue(params) as Record<string, unknown>;
  if (Object.keys(normalized).length === 0) return "empty";
  return sha256Text(stableStringify(normalized));
}

function buildCompositeKey(key: WatermarkReadCacheKey): string {
  return JSON.stringify([
    key.repoId,
    key.generation,
    key.watermark,
    key.method,
    key.principalScopeKey,
    canonicalParamsHash(key.params),
  ]);
}

function cacheableWatermarkResult(key: WatermarkReadCacheKey, result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as Record<string, unknown>).ok !== false &&
    (!Object.hasOwn(result, "status") || (result as Record<string, unknown>).status === "ready") &&
    (typeof (result as Record<string, unknown>).watermark !== "number" ||
      (result as Record<string, unknown>).watermark === key.watermark)
  );
}

export function createRepoWatermarkReadCache(options: RepoWatermarkReadCacheOptions = {}): RepoWatermarkReadCache {
  const defaults = storageReadPolicy.defaultValue.watermarkReadCache;
  const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? defaults.maxBytes));
  const maxEntries = Math.max(0, Math.floor(options.maxEntries ?? defaults.maxEntries));
  const maxEntryBytes = Math.max(0, Math.floor(options.maxEntryBytes ?? defaults.maxEntryBytes));

  const entries = new Map<string, StoredWatermarkCacheEntry>();
  const keysByRepo = new Map<string, Set<string>>();
  const inFlight = new Map<string, InFlightWatermarkLoad>();
  const repoEpochs = new Map<string, number>();

  let clearEpoch = 0;
  let totalBytes = 0;
  let hits = 0;
  let misses = 0;
  let singleFlightCoalesced = 0;
  let evictions = 0;

  const removeKeyFromRepoIndex = (repoId: string, compositeKey: string): void => {
    const repoKeys = keysByRepo.get(repoId);
    if (!repoKeys) return;
    setDelete.call(repoKeys, compositeKey);
    if (repoKeys.size === 0) mapDelete.call(keysByRepo, repoId);
  };

  const put = (compositeKey: string, repoId: string, entry: WatermarkReadCacheEntry<unknown>): void => {
    if (maxEntries <= 0 || maxBytes <= 0 || entry.byteLength > maxEntryBytes || entry.byteLength > maxBytes) return;
    const existing = entries.get(compositeKey);
    if (existing !== undefined) {
      mapDelete.call(entries, compositeKey);
      totalBytes -= existing.entry.byteLength;
      removeKeyFromRepoIndex(existing.repoId, compositeKey);
    }
    while (entries.size >= maxEntries || totalBytes + entry.byteLength > maxBytes) {
      const oldest = entries.entries().next();
      if (oldest.done) break;
      const [oldestKey, oldestValue] = oldest.value;
      mapDelete.call(entries, oldestKey);
      totalBytes -= oldestValue.entry.byteLength;
      removeKeyFromRepoIndex(oldestValue.repoId, oldestKey);
      evictions += 1;
    }
    if (entries.size >= maxEntries || totalBytes + entry.byteLength > maxBytes) return;
    entries.set(compositeKey, { repoId, entry });
    totalBytes += entry.byteLength;
    let repoKeys = keysByRepo.get(repoId);
    if (!repoKeys) {
      repoKeys = new Set<string>();
      keysByRepo.set(repoId, repoKeys);
    }
    repoKeys.add(compositeKey);
  };

  const invalidateRepo = (repoId: string): number => {
    repoEpochs.set(repoId, (repoEpochs.get(repoId) ?? 0) + 1);
    for (const [flightKey, flight] of [...inFlight.entries()]) {
      if (flight.repoId === repoId) {
        flight.invalidated = true;
        mapDelete.call(inFlight, flightKey);
      }
    }
    const repoKeys = keysByRepo.get(repoId);
    if (!repoKeys || repoKeys.size === 0) return 0;
    let removed = 0;
    for (const key of [...repoKeys]) {
      const stored = entries.get(key);
      if (stored !== undefined) {
        mapDelete.call(entries, key);
        totalBytes -= stored.entry.byteLength;
        removed += 1;
      }
    }
    mapDelete.call(keysByRepo, repoId);
    return removed;
  };

  const clear = (): void => {
    clearEpoch += 1;
    for (const flight of inFlight.values()) flight.invalidated = true;
    inFlight.clear();
    entries.clear();
    keysByRepo.clear();
    totalBytes = 0;
  };

  return {
    getOrLoad<T>(
      key: WatermarkReadCacheKey,
      loader: () => Promise<T>,
      loadOptions?: WatermarkReadCacheLoadOptions<T>,
    ): Promise<WatermarkReadCacheEntry<T>> {
      const compositeKey = buildCompositeKey(key);
      const cached = entries.get(compositeKey);
      if (cached !== undefined) {
        mapDelete.call(entries, compositeKey);
        entries.set(compositeKey, cached);
        hits += 1;
        return Promise.resolve(cached.entry as WatermarkReadCacheEntry<T>);
      }
      const existingFlight = inFlight.get(compositeKey);
      if (existingFlight !== undefined) {
        singleFlightCoalesced += 1;
        return existingFlight.promise as Promise<WatermarkReadCacheEntry<T>>;
      }
      misses += 1;
      const startRepoEpoch = repoEpochs.get(key.repoId) ?? 0;
      const startClearEpoch = clearEpoch;
      const flight: {
        readonly repoId: string;
        invalidated: boolean;
        promise?: Promise<WatermarkReadCacheEntry<unknown>>;
      } = {
        repoId: key.repoId,
        invalidated: false,
      };
      const promise = (async () => {
        try {
          const result = await loader();
          const serializedJson = JSON.stringify(result);
          const byteLength = Buffer.byteLength(serializedJson, "utf8");
          if (typeof result === "object" && result !== null) attachPreSerializedResultJson(result, serializedJson);
          const entry: WatermarkReadCacheEntry<T> = { result, serializedJson, byteLength };
          if (
            !flight.invalidated &&
            (repoEpochs.get(key.repoId) ?? 0) === startRepoEpoch &&
            clearEpoch === startClearEpoch &&
            cacheableWatermarkResult(key, result) &&
            (loadOptions?.shouldCache === undefined || loadOptions.shouldCache(result))
          ) {
            put(compositeKey, key.repoId, entry);
          }
          return entry;
        } finally {
          if (inFlight.get(compositeKey) === flight) mapDelete.call(inFlight, compositeKey);
        }
      })();
      flight.promise = promise;
      inFlight.set(compositeKey, flight as InFlightWatermarkLoad);
      return promise;
    },

    invalidateRepo,
    clear,

    stats(): WatermarkReadCacheStats {
      return {
        hits,
        misses,
        singleFlightCoalesced,
        evictions,
        entries: entries.size,
        bytes: totalBytes,
      };
    },
  };
}

export function deriveWatermarkPrincipalScopeKey(
  auth: DaemonAuthenticationContext,
  binding?: Pick<
    RepoCellBinding,
    "actor" | "personalReadScope" | "taskClaimant" | "executionPrincipal" | "fleetReplicaPrincipal"
  >,
): string {
  const exec = auth.executionPrincipal ?? binding?.executionPrincipal;
  const fleetReplica = auth.fleetReplicaPrincipal ?? binding?.fleetReplicaPrincipal;
  return JSON.stringify({
    transport: auth.transportKind,
    actor: binding?.actor.principal.personId ?? null,
    executor: binding?.actor.executor ? `${binding.actor.executor.kind}:${binding.actor.executor.id}` : null,
    oidc: auth.oidcPrincipal
      ? {
          personId: auth.oidcPrincipal.personId,
          subject: auth.oidcPrincipal.subject,
          azp: auth.oidcPrincipal.azp ?? null,
          scopes: auth.oidcPrincipal.scopes ? [...auth.oidcPrincipal.scopes].sort() : null,
        }
      : null,
    execution: exec
      ? {
          personId: exec.personId,
          role: exec.role,
          repoId: exec.repoId,
          taskId: exec.taskId,
          tenantId: exec.tenantId ?? null,
          projectId: exec.projectId ?? null,
          actionScopes: exec.actionScopes ? [...exec.actionScopes].sort() : null,
        }
      : null,
    node: auth.nodePrincipal ? `${auth.nodePrincipal.nodeId}:${auth.nodePrincipal.personId}` : null,
    replica: auth.replicaReadPrincipal?.personId ?? null,
    fleetReplica: fleetReplica ? `${fleetReplica.nodeId}:${fleetReplica.personId}` : null,
    ownerUid: auth.unixSocketOwnerBoundary?.ownerUid ?? null,
    personalReadScope: binding?.personalReadScope
      ? {
          personId: binding.personalReadScope.personId,
          teamIds: [...binding.personalReadScope.teamIds].sort(),
        }
      : null,
    taskClaimant: binding?.taskClaimant
      ? {
          personId: binding.taskClaimant.personId,
          nodeId: binding.taskClaimant.nodeId,
          teamIds: binding.taskClaimant.teamIds ? [...binding.taskClaimant.teamIds].sort() : null,
        }
      : null,
  });
}

export function watermarkCutForStatus(
  status: RepoCellStatus | undefined,
): { readonly generation: number; readonly watermark: number } | null {
  if (
    !status ||
    status.mode === "remote-edge" ||
    status.state !== "attached" ||
    status.projectionReadable !== true ||
    typeof status.generation !== "number" ||
    !Number.isSafeInteger(status.generation) ||
    typeof status.projectionWatermark !== "number" ||
    !Number.isSafeInteger(status.projectionWatermark) ||
    status.projectionWatermark < 0
  ) {
    return null;
  }
  if (typeof status.ledgerRevision === "number" && status.projectionWatermark < status.ledgerRevision) return null;
  return { generation: status.generation, watermark: status.projectionWatermark };
}

export async function readThroughWatermarkCache<M extends DaemonGuiRpcReadMethod>(input: {
  readonly cache: RepoWatermarkReadCache;
  readonly repoId: string;
  readonly method: M;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly auth: DaemonAuthenticationContext;
  readonly binding: RepoCellBinding;
  readonly cell: Pick<RepoCell, "status">;
  readonly load: () => Promise<DaemonGuiReadResultMap[M]>;
}): Promise<DaemonGuiReadResultMap[M]> {
  input.auth.connectionSignal?.throwIfAborted();
  const cutBefore = watermarkCutForStatus(input.cell.status());
  if (cutBefore === null) return input.load();
  const principalScopeKey = deriveWatermarkPrincipalScopeKey(input.auth, input.binding);
  const entry = await input.cache.getOrLoad(
    {
      repoId: input.repoId,
      generation: cutBefore.generation,
      watermark: cutBefore.watermark,
      method: input.method,
      principalScopeKey,
      params: input.payload,
    },
    input.load,
    {
      shouldCache: () => {
        const cutAfter = watermarkCutForStatus(input.cell.status());
        return (
          cutAfter !== null &&
          cutAfter.generation === cutBefore.generation &&
          cutAfter.watermark === cutBefore.watermark
        );
      },
    },
  );
  return entry.result;
}

/**
 * Tracks published RepoCell status transitions for one repo and evicts cached entries immediately
 * when the repo detaches, becomes unreadable, switches generation, or moves to a new watermark.
 */
export function observeRepoStatusForWatermarkCache(
  cache: RepoWatermarkReadCache | undefined,
  repoId: string,
): (status: RepoCellStatus) => void {
  let lastGeneration: number | null | undefined;
  let lastWatermark: number | undefined;
  return (status: RepoCellStatus): void => {
    if (!cache) return;
    if (status.state !== "attached" || status.projectionReadable === false) {
      cache.invalidateRepo(repoId);
      lastGeneration = status.generation;
      lastWatermark = status.projectionWatermark;
      return;
    }
    const generationChanged = lastGeneration !== undefined && status.generation !== lastGeneration;
    const watermarkChanged = lastWatermark !== undefined && status.projectionWatermark !== lastWatermark;
    if (generationChanged || watermarkChanged) cache.invalidateRepo(repoId);
    lastGeneration = status.generation;
    lastWatermark = status.projectionWatermark;
  };
}
