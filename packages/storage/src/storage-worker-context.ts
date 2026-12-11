import type { StorageBackendConfig } from "./storage-backend.ts";

/** Network PostgreSQL query runtimes may remain cached across repository switches in one reader worker. */
export function supportsPooledReadRuntimeCache(storage: StorageBackendConfig | undefined): boolean {
  return storage?.backend === "postgres";
}
