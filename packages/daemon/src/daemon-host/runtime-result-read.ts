import { locateFleetMirrorView, type FleetMirrorView } from "./fleet-edge-mirror.ts";
import { replicaObjectRoots, withReplicaGeneration } from "../fleet-sync/fleet/replica-generation.ts";
import { readContentObjectRange } from "@harness-anything/storage/sqlite";
import { readCanonicalRuntimeResult } from "@harness-anything/application/internal/queries/runtime-result-read.ts";
import {
  readReplicaObject,
  BlobNotFetchedOfflineError,
  EdgeBlobError,
  readEdgeViewBlobLazy,
} from "./fleet/blob-fetch.ts";

export { readCanonicalRuntimeResult, readEdgeViewBlobLazy, BlobNotFetchedOfflineError };

/** The edge mirrors the center's ledger, so it answers exactly as the center does at its applied position. */
export function readEdgeRuntimeResult(viewRoot: string, repoId: string, nodeId: string, ref: string): string {
  const view = locateFleetMirrorView(viewRoot, repoId, nodeId, { includeEntries: false });
  if (!view) throw Object.assign(new Error("Replica generation is unavailable."), { code: "replica_unavailable" });
  return readCanonicalRuntimeResult({ readContentBlob: (sha256) => edgeObject(view, sha256) }, ref);
}

/**
 * Reads a content object from the edge's local replica ledger.
 * Strict L3 fail-closed: on `fleet-basebackup/v4` replicas where cold blobs are deferred until
 * fetched, an un-fetched blob throws explicit `blob_not_fetched_offline` instead of returning empty
 * bytes or silently degrading.
 */
export function readEdgeViewBlob(view: FleetMirrorView, sha256: string): Uint8Array {
  const result = edgeObjectWithSchema(view, sha256);
  if (result.bytes !== null) return result.bytes;
  if (result.schema === "fleet-basebackup/v4") {
    throw new BlobNotFetchedOfflineError(sha256);
  }
  throw Object.assign(new Error("Content is not present in the replica."), {
    code: "replica_unavailable",
  });
}

/** Read one bounded slice; the caller verifies the complete content identity across slices. */
export function readEdgeViewBlobRange(
  view: FleetMirrorView,
  sha256: string,
  offset: number,
  length: number,
): Uint8Array | null {
  if (!/^[a-f0-9]{64}$/u.test(sha256)) return null;
  return withReplicaGeneration(view.viewDir, (generation) => {
    if (!generation)
      throw Object.assign(new Error("Replica generation is unavailable."), { code: "replica_unavailable" });
    for (const root of replicaObjectRoots(generation)) {
      const range = readContentObjectRange(root, sha256, offset, length);
      if (range !== null) return range;
    }
    if (generation.metadata.schema === "fleet-basebackup/v4") throw new BlobNotFetchedOfflineError(sha256);
    return null;
  });
}

function edgeObject(view: FleetMirrorView, sha256: string): Uint8Array | null {
  const result = edgeObjectWithSchema(view, sha256);
  if (result.bytes === null && result.schema === "fleet-basebackup/v4") {
    throw new BlobNotFetchedOfflineError(sha256);
  }
  return result.bytes;
}

function edgeObjectWithSchema(
  view: FleetMirrorView,
  sha256: string,
): { readonly bytes: Uint8Array | null; readonly schema: string | null } {
  if (!/^[a-f0-9]{64}$/u.test(sha256)) return { bytes: null, schema: null };
  return withReplicaGeneration(view.viewDir, (generation) => {
    if (!generation) throw new EdgeBlobError("replica_unavailable", "Replica generation is unavailable.");
    return { bytes: readReplicaObject(generation, sha256), schema: generation.metadata.schema };
  });
}
