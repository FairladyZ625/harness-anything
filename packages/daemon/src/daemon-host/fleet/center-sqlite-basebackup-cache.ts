import { sha256Bytes } from "@harness-anything/kernel";
import path from "node:path";

export function centerSqliteBaseBackupCacheDirectory(stateRoot: string, repoId: string): string {
  const resolvedStateRoot = path.resolve(stateRoot);
  return path.join(
    path.dirname(resolvedStateRoot),
    ".harness-replication-sqlite-base",
    sha256Bytes(new TextEncoder().encode(resolvedStateRoot)),
    encodeURIComponent(repoId),
  );
}
