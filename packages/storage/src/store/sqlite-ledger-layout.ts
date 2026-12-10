import path from "node:path";
import { resolveHarnessLayout, type HarnessLayoutInput } from "@harness-anything/kernel/internal/layout/index.ts";
import { localEventFileSystem } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
export const SQLITE_LEDGER_GENERATION = 3;
export const SQLITE_PROJECTION_LEGACY_FILENAME = "task.sqlite";
const SQLITE_PROJECTION_VERSIONED_PATTERN = /^task\.v([1-9][0-9]*)\.sqlite$/u;

export interface ProjectionCacheCandidate {
  readonly path: string;
  readonly fileName: string;
  readonly kind: "versioned" | "legacy";
  readonly filenameVersion: number | null;
}

export function sqliteLedgerPath(input: HarnessLayoutInput, generation = SQLITE_LEDGER_GENERATION): string {
  return path.join(resolveHarnessLayout(input).localRoot, "store", "generations", String(generation), "ledger.sqlite");
}

export function sqliteProjectionFilename(schemaVersion: number): string {
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1)
    throw new RangeError(`projection schema version must be a positive integer; received ${String(schemaVersion)}`);
  return `task.v${schemaVersion}.sqlite`;
}

export function sqliteProjectionPath(input: HarnessLayoutInput, schemaVersion: number): string {
  return path.join(resolveHarnessLayout(input).cacheRoot, sqliteProjectionFilename(schemaVersion));
}

export function legacySqliteProjectionPath(input: HarnessLayoutInput): string {
  return path.join(resolveHarnessLayout(input).cacheRoot, SQLITE_PROJECTION_LEGACY_FILENAME);
}

export function parseVersionedProjectionFilename(fileName: string): number | null {
  const match = SQLITE_PROJECTION_VERSIONED_PATTERN.exec(fileName);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

export function legacyProjectionPathFor(projectionPath: string): string | null {
  const baseName = path.basename(projectionPath);
  if (baseName === SQLITE_PROJECTION_LEGACY_FILENAME) return projectionPath;
  if (parseVersionedProjectionFilename(baseName) !== null)
    return path.join(path.dirname(projectionPath), SQLITE_PROJECTION_LEGACY_FILENAME);
  return null;
}

export function listProjectionCacheCandidates(cacheDir: string): readonly ProjectionCacheCandidate[] {
  if (!localEventFileSystem.exists(cacheDir)) return [];
  const candidates: ProjectionCacheCandidate[] = [];
  for (const fileName of localEventFileSystem.readNames(cacheDir)) {
    if (fileName === SQLITE_PROJECTION_LEGACY_FILENAME) {
      candidates.push({
        path: path.join(cacheDir, fileName),
        fileName,
        kind: "legacy",
        filenameVersion: null,
      });
      continue;
    }
    const version = parseVersionedProjectionFilename(fileName);
    if (version !== null) {
      candidates.push({
        path: path.join(cacheDir, fileName),
        fileName,
        kind: "versioned",
        filenameVersion: version,
      });
    }
  }
  candidates.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "versioned" ? -1 : 1;
    if (left.filenameVersion !== right.filenameVersion)
      return (right.filenameVersion ?? 0) - (left.filenameVersion ?? 0);
    return left.fileName.localeCompare(right.fileName);
  });
  return candidates;
}

export function listProjectionCacheSidecarPaths(cacheDir: string): readonly string[] {
  const targets = new Set<string>();
  for (const suffix of ["", "-wal", "-shm"])
    targets.add(path.join(cacheDir, `${SQLITE_PROJECTION_LEGACY_FILENAME}${suffix}`));
  for (const candidate of listProjectionCacheCandidates(cacheDir))
    for (const suffix of ["", "-wal", "-shm"]) targets.add(`${candidate.path}${suffix}`);
  return [...targets];
}

/**
 * Reserve headroom below Windows' 260-char MAX_PATH for SQLite's Win32 VFS `-wal` / `-shm` /
 * `-journal` sidecar suffixes so `node:sqlite` (`DatabaseSync` / `backup` / `VACUUM INTO`)
 * never fails with `SQLITE_CANTOPEN` (`unable to open database file`) when opening deeply nested
 * replica or worktree paths on Windows.
 */
export function sqliteDatabasePath(filePath: string, platform: NodeJS.Platform = process.platform): string {
  if (
    platform !== "win32" ||
    filePath === ":memory:" ||
    filePath.startsWith("file:") ||
    filePath.startsWith("\\\\?\\")
  ) {
    return filePath;
  }
  const resolved = path.win32.resolve(filePath);
  if (resolved.length < 240) return filePath;
  if (resolved.startsWith("\\\\")) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}
