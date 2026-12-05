import { normalizeRelativeDocumentPath } from "../layout/portable-path.ts";
import { hasOnlyFields, isRecord } from "./contract-validation.ts";

export interface FleetBackupObject {
  readonly sha256: string;
  readonly size: number;
}

export interface FleetBackupFile extends FleetBackupObject {
  readonly path: string;
}

export interface FleetBackupCut {
  readonly schema: "fleet-backup-cut/v1";
  readonly repoId: string;
  readonly revision: number;
  readonly headDigest: string;
  readonly completedAt: string;
  readonly files: readonly FleetBackupFile[];
}

export const fleetBackupDigestPattern = /^[0-9a-f]{64}$/u;

export function decodeFleetBackupObject(value: unknown): FleetBackupObject {
  if (
    !isRecord(value) ||
    !hasOnlyFields(value, ["sha256", "size"]) ||
    typeof value.sha256 !== "string" ||
    !fleetBackupDigestPattern.test(value.sha256) ||
    typeof value.size !== "number" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0
  )
    throw new Error("Invalid Fleet backup object descriptor.");
  return { sha256: value.sha256, size: value.size };
}

export function decodeFleetBackupCut(value: unknown, repoId: string): FleetBackupCut {
  if (
    !isRecord(value) ||
    !hasOnlyFields(value, ["schema", "repoId", "revision", "headDigest", "completedAt", "files"]) ||
    value.schema !== "fleet-backup-cut/v1" ||
    value.repoId !== repoId ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    typeof value.headDigest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(value.headDigest) ||
    typeof value.completedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value.completedAt) ||
    !Number.isFinite(Date.parse(value.completedAt)) ||
    new Date(value.completedAt).toISOString() !== value.completedAt ||
    !Array.isArray(value.files)
  )
    throw new Error("Invalid Fleet backup cut.");
  const paths = new Set<string>();
  const sizes = new Map<string, number>();
  let pg = false,
    rbac = false;
  const files = value.files.map((entry: unknown): FleetBackupFile => {
    if (!isRecord(entry) || !hasOnlyFields(entry, ["path", "sha256", "size"]) || typeof entry.path !== "string")
      throw new Error("Invalid Fleet backup file.");
    const object = decodeFleetBackupObject({ sha256: entry.sha256, size: entry.size }),
      logical = normalizeRelativeDocumentPath(entry.path),
      folded = logical.toLowerCase(),
      namespace = logical.split("/", 1)[0],
      previousSize = sizes.get(object.sha256);
    if (
      logical !== entry.path ||
      !logical.includes("/") ||
      paths.has(folded) ||
      (previousSize !== undefined && previousSize !== object.size) ||
      (namespace !== "pg" && namespace !== "rbac" && logical !== `silo/${object.sha256}`)
    )
      throw new Error("Fleet backup files have conflicting paths or content identities.");
    paths.add(folded);
    sizes.set(object.sha256, object.size);
    pg ||= namespace === "pg";
    rbac ||= namespace === "rbac";
    return { path: logical, ...object };
  });
  for (const file of files) {
    const parts = file.path.toLowerCase().split("/");
    while (parts.length > 1) {
      parts.pop();
      if (paths.has(parts.join("/"))) throw new Error("A Fleet backup file shadows a directory.");
    }
  }
  if (!pg || !rbac) throw new Error("A Fleet backup cut requires both PostgreSQL and RBAC files.");
  return {
    schema: value.schema,
    repoId,
    revision: value.revision,
    headDigest: value.headDigest,
    completedAt: value.completedAt,
    files,
  };
}
