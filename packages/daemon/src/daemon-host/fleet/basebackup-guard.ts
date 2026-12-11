import { statfs as readStatfs } from "node:fs";
import type { NodeTaskMaterializationPolicy } from "@harness-anything/kernel";

/** Refuse a snapshot when free space is below this multiple of the advertised archive size. */
export const BASEBACKUP_FREE_SPACE_FACTOR = 2;
/** Center-wide cap on simultaneous base-backup builds. */
export const SNAPSHOT_SLOT_COUNT = 2;

export interface SnapshotAdmission {
  readonly admit: boolean;
  readonly reason: string;
}

/**
 * Disk precheck for an edge that is about to receive a base backup.
 * `availableBytes === null` means statfs could not be read; the transfer is not refused.
 */
export function assessSnapshotAdmission(input: {
  readonly snapshotBytes: number;
  readonly availableBytes: number | null;
}): SnapshotAdmission {
  if (input.availableBytes === null || !Number.isFinite(input.availableBytes)) return { admit: true, reason: "" };
  const needed = input.snapshotBytes * BASEBACKUP_FREE_SPACE_FACTOR;
  if (input.availableBytes < needed)
    return {
      admit: false,
      reason: "base backup refused: free space is below twice the snapshot size",
    };
  return { admit: true, reason: "" };
}

/** `null` when statfs is unavailable. Callers then admit the snapshot instead of refusing. */
export function snapshotFreeBytes(directory: string): Promise<number | null> {
  return new Promise((resolve) => {
    readStatfs(directory, (error, stats) => {
      if (error) {
        resolve(null);
        return;
      }
      const available = Number(stats.bavail) * Number(stats.bsize);
      resolve(Number.isFinite(available) ? available : null);
    });
  });
}

/** How a trimmed replica treats blobs. This plan does not skip object-pack bytes by itself. */
export function trimmedReplicaPlan(materialization: NodeTaskMaterializationPolicy): {
  readonly blobs: "trim" | "lazy-cold" | "complete";
} {
  if (materialization === "none") return { blobs: "trim" };
  if (materialization === "in_flight") return { blobs: "lazy-cold" };
  return { blobs: "complete" };
}
