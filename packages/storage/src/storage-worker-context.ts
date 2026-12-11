import { createRequire } from "node:module";
import { extname } from "node:path";
import type { PGliteStorageBackendConfig, StorageBackendConfig } from "./storage-backend.ts";
import { requirePgliteWorkerContextHandler } from "./sql-backend-adapters.ts";

const loadAdjacent = createRequire(import.meta.url);

/** PGlite registration stays off the SQLite writer graph until an embedded owner is actually prepared. */
function ensurePgliteWorkerContext(): void {
  const reader = loadAdjacent(`./pg/sql-task-query-reader${extname(import.meta.filename)}`) as {
    ensurePgliteWorkerContext: () => void;
  };
  reader.ensurePgliteWorkerContext();
}

export type StorageWorkerContext = import("./pglite/query-owner.ts").PGliteWorkerContext;

/** Transferred physical capabilities cannot be rebound by changing a query's JSON config. */
export function requiresStorageWorkerContext(
  storage: StorageBackendConfig | undefined,
): storage is PGliteStorageBackendConfig {
  return storage?.backend === "pglite";
}

/** Network PostgreSQL query runtimes may remain cached across repository switches in one reader worker. */
export function supportsPooledReadRuntimeCache(storage: StorageBackendConfig | undefined): boolean {
  return storage?.backend === "postgres";
}

/** Physical storage capabilities cross worker boundaries separately from public JSON config. */
export function prepareStorageWorkerContext(
  storage: StorageBackendConfig | undefined,
  repoId: string,
): {
  readonly context: StorageWorkerContext | undefined;
  readonly transferList: import("node:worker_threads").MessagePort[];
  readonly close: () => void;
} {
  if (!requiresStorageWorkerContext(storage)) return { context: undefined, transferList: [], close: () => undefined };
  ensurePgliteWorkerContext();
  return requirePgliteWorkerContextHandler().prepare(repoId, storage);
}

export function installStorageWorkerContext(context: StorageWorkerContext | undefined): void {
  if (!context) return;
  ensurePgliteWorkerContext();
  requirePgliteWorkerContextHandler().install(context);
}
