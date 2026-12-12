import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import path from "node:path";

export function centerSqliteBaseBackupCacheDirectory(stateRoot: string, repoId: string): string {
  const resolvedStateRoot = path.resolve(stateRoot);
  return path.join(
    path.dirname(resolvedStateRoot),
    ".harness-replication-sqlite-base",
    nonCryptoHex(resolvedStateRoot, 64),
    encodeURIComponent(repoId),
  );
}
