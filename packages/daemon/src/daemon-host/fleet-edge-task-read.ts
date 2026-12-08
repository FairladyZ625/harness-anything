import path from "node:path";
import { statSync, watch } from "node:fs";
import { makeTaskProjectionReader } from "@harness-anything/storage";
import { type EdgeReadFreshness, type TaskProjectionQueries } from "@harness-anything/kernel";
import { locateFleetMirrorView, fleetMirrorViewAtProjection, type FleetMirrorView } from "./fleet-edge-mirror.ts";
import {
  replicaObjectRoots,
  withReplicaGeneration,
  type ReplicaGeneration,
} from "../fleet-sync/fleet/replica-generation.ts";
import {
  activeReplicaSyncProgress,
  formatReplicaSyncProgressHint,
  readReplicaHealth,
} from "../fleet-sync/fleet/replica-health.ts";
import type { RepositoryReadFrame } from "./protocol/repository-read-frame.ts";

export const DEFAULT_EDGE_READ_MAX_AGE_MS = 60_000;
export const DEFAULT_EDGE_READ_MAX_LAG_REVISIONS = 32;
export const DEFAULT_WRITE_READ_WAIT_MS = 5_000;
export interface EdgeReadCut {
  readonly revision: number;
  readonly headDigest: string;
}
export interface EdgeTaskReadInput {
  readonly viewRoot: string;
  readonly repoId: string;
  readonly nodeId: string;
  readonly writeReadWaitMs?: number;
  readonly minCut?: EdgeReadCut;
  readonly action: Readonly<Record<string, unknown>>;
}
export function withEdgeReadModel<T>(
  input: {
    readonly viewRoot: string;
    readonly repoId: string;
    readonly nodeId: string;
    readonly principalId: string | undefined;
    readonly includeEntries?: boolean;
    readonly maxAgeMs?: number;
    readonly maxLagRevisions?: number;
  },
  read: (
    projection: TaskProjectionQueries,
    frame: RepositoryReadFrame,
    view: FleetMirrorView,
    generation: ReplicaGeneration,
  ) => T,
  now: () => number = Date.now,
): T {
  const viewDir = path.join(input.viewRoot, "repos", input.repoId, "views", input.nodeId);
  // A generation pin protects files; its admission-time position is not the query's snapshot.
  return withReplicaGeneration(viewDir, (generation) => {
    if (!generation) {
      const activeSync = activeReplicaSyncProgress(readReplicaHealth(viewDir), now());
      if (activeSync !== null) {
        throw new EdgeReadError("replica_syncing", formatReplicaSyncProgressHint(activeSync), {
          syncProgress: activeSync,
        });
      }
      throw new EdgeReadError("replica_unavailable", "The edge replica generation is unavailable.");
    }
    const owner = generation.metadata.readerProfile;
    if (!owner?.personId || owner.personId !== input.principalId || owner.nodeId !== input.nodeId)
      throw new EdgeReadError("authorization_denied", "Only the admitted node owner may read this replica.");
    const reader = makeTaskProjectionReader({
      rootDir: generation.rootDir,
      projectionPath: generation.projectionPath,
      contentObjectRoots: replicaObjectRoots(generation),
    });
    try {
      return reader.withSession((projection) => {
        const view = fleetMirrorViewAtProjection(viewDir, input.repoId, generation, projection, {
            includeEntries: input.includeEntries ?? false,
          }),
          fresh = edgeFreshness(view, generation.metadata.position.revision, input, now);
        return read(
          projection,
          {
            cut: { revision: view.revision, headDigest: view.headDigest },
            freshness: fresh.freshness,
            warning: fresh.warning,
          },
          view,
          generation,
        );
      });
    } finally {
      reader.close();
    }
  });
}
class EdgeReadError extends Error {
  readonly code: string;
  readonly data?: Readonly<Record<string, unknown>>;
  constructor(code: string, message: string, data?: Readonly<Record<string, unknown>>) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}
export function edgeFreshness(
  view: FleetMirrorView,
  sourceRevision: number,
  input: { readonly maxAgeMs?: number; readonly maxLagRevisions?: number },
  now: () => number,
): { readonly freshness: EdgeReadFreshness; readonly warning: string | null } {
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_EDGE_READ_MAX_AGE_MS,
    maxLagRevisions = input.maxLagRevisions ?? DEFAULT_EDGE_READ_MAX_LAG_REVISIONS;
  // mtimeMs carries sub-millisecond precision; the frame contract is whole milliseconds.
  const ageMs = Math.max(0, Math.floor(now() - statSync(`${view.viewDir}/current.json`).mtimeMs));
  const lagRevisions = Math.max(0, sourceRevision - view.revision);
  const stale = ageMs > maxAgeMs || lagRevisions > maxLagRevisions;
  return {
    freshness: {
      state: stale ? "stale" : "fresh",
      ageMs,
      lagRevisions,
      maxAgeMs,
      maxLagRevisions,
      confirmedAt: new Date(now()).toISOString(),
    },
    warning: !stale
      ? null
      : ageMs > maxAgeMs
        ? `可能过期，已 ${Math.max(1, Math.floor(ageMs / 60_000))} 分钟未收到中心更新。`
        : `可能过期：本地落后中心 ${lagRevisions} 个版本。`,
  };
}
export async function readEdgeRepository(
  input: EdgeTaskReadInput,
  pull: () => Promise<unknown>,
  readLocal: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  if (!locateFleetMirrorView(input.viewRoot, input.repoId, input.nodeId, { includeEntries: false })) {
    await pull();
    return readLocal();
  }
  if (!(await waitForMinimumCut(input))) return { outcome: "pending", code: "write_committed_read_pending", ok: false };
  return readLocal();
}
export function edgeReadModelPresent(input: EdgeTaskReadInput): boolean {
  return locateFleetMirrorView(input.viewRoot, input.repoId, input.nodeId, { includeEntries: false }) !== null;
}
export function waitForMinimumCut(input: EdgeTaskReadInput): Promise<boolean> {
  if (!input.minCut) return Promise.resolve(true);
  const view = locateFleetMirrorView(input.viewRoot, input.repoId, input.nodeId, { includeEntries: false });
  if (view && view.revision >= input.minCut.revision) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      watcher.close();
      resolve(false);
    }, input.writeReadWaitMs ?? DEFAULT_WRITE_READ_WAIT_MS);
    const watcher = view
      ? watch(view.viewDir, () => {
          const current = locateFleetMirrorView(input.viewRoot, input.repoId, input.nodeId, { includeEntries: false });
          if (current && current.revision >= input.minCut!.revision) {
            clearTimeout(timer);
            watcher.close();
            resolve(true);
          }
        })
      : { close: () => undefined };
  });
}
