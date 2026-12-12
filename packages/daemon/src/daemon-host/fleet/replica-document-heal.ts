import { inspectReplica } from "./replication-reader.ts";
import { existsSync } from "node:fs";
import { openSqliteEventStore } from "@harness-anything/storage";
import { withReplicaGeneration, type ReplicaGeneration } from "../../fleet-sync/fleet/replica-generation.ts";
import { fetchFleetBlobWithSession, replicaObjectFilePath, replicaObjectRoot } from "./blob-fetch.ts";
import { openPeer, type FleetPeerOptions } from "./peer.ts";

export interface MissingReplicaDocumentHeadBlobs {
  readonly totalDocumentObjects: number;
  readonly missingSha256s: readonly string[];
  readonly objectRoot: string;
}

export interface HealReplicaDocumentHeadBlobsResult {
  readonly totalDocumentObjects: number;
  readonly missingCount: number;
  readonly fetchedCount: number;
  readonly fetchedBytes: number;
}

/**
 * Inspects live `document_head` rows in an Edge replica generation and returns distinct SHA-256
 * digests whose content objects are currently absent from local CAS.
 */
export function inspectMissingReplicaDocumentHeadBlobs(generation: ReplicaGeneration): MissingReplicaDocumentHeadBlobs {
  const objectRoot = replicaObjectRoot(generation);
  const store = openSqliteEventStore({
    databasePath: generation.ledgerPath,
    repoId: generation.metadata.repoId,
    generation: generation.metadata.ledgerGeneration,
    readOnly: true,
  });
  try {
    const distinctSha256s = new Set<string>();
    for (const head of store.documentHeads()) {
      if (head.sha256 !== null) distinctSha256s.add(head.sha256);
    }
    const missingSha256s: string[] = [];
    for (const sha256 of distinctSha256s) {
      if (!existsSync(replicaObjectFilePath(objectRoot, sha256)) && store.readContentObjectSize(sha256) === null) {
        missingSha256s.push(sha256);
      }
    }
    return {
      totalDocumentObjects: distinctSha256s.size,
      missingSha256s,
      objectRoot,
    };
  } finally {
    store.close();
  }
}

/**
 * Self-heals an existing Edge replica during `edge sync` by fetching any live `document_head`
 * content objects missing from local CAS over a single authenticated TLS `fleet.blob.get/v1`
 * session. Fails closed on missing center objects or digest mismatches; never swallows errors.
 */
export async function healMissingReplicaDocumentHeadBlobs(input: {
  readonly viewDir: string;
  readonly peer: FleetPeerOptions;
  readonly chunkBytes?: number;
}): Promise<HealReplicaDocumentHeadBlobsResult> {
  const inventory = await withReplicaGeneration(input.viewDir, async (generation) =>
    generation ? inspectReplica({ kind: "documents", generation }) : null,
  );
  if (!inventory || inventory.missingSha256s.length === 0) {
    return {
      totalDocumentObjects: inventory?.totalDocumentObjects ?? 0,
      missingCount: 0,
      fetchedCount: 0,
      fetchedBytes: 0,
    };
  }
  let fetchedCount = 0;
  let fetchedBytes = 0;
  const session = await openPeer(input.peer);
  try {
    for (const sha256 of inventory.missingSha256s) {
      const fetched = await fetchFleetBlobWithSession({
        session,
        repoId: input.peer.repoId,
        sha256,
        objectRoot: inventory.objectRoot,
        chunkBytes: input.chunkBytes,
        timeoutMs: input.peer.timeoutMs,
      });
      fetchedCount += 1;
      fetchedBytes += fetched.size;
    }
  } finally {
    session.close();
  }
  return {
    totalDocumentObjects: inventory.totalDocumentObjects,
    missingCount: inventory.missingSha256s.length,
    fetchedCount,
    fetchedBytes,
  };
}
