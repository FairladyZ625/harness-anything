import path from "node:path";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createPostgresPool, resolveConfirmedRepoCut, withPostgresTransaction } from "./transaction.ts";
import { resolvePostgresEventStoreScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import { linkFileDurablyReplacing, removeFileDurably, writeFileDurably } from "../durable-file.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "../fleet-basebackup-layout.ts";
import { createHotSetTracker, type HotSetTracker, type HotSetTrackerSnapshot } from "../fleet-basebackup-hotset.ts";
import { taskProjectionSchemaVersion } from "../projection/projection-schema.ts";
import type { BaseBackupMetadata, BaseBackupObjectEntry, PostgresBaseBackupInput } from "../fleet-basebackup.ts";
import type { Pool } from "pg";
import type { ContentBlobStore } from "./content-blob-store.ts";
import { resolvePgContentBlobRow } from "./pg-blob-read.ts";
import { createContentBlobStore } from "./s3-content-blob-store.ts";
import {
  discardStagedSqliteBaseBackup,
  HOTSET_STATE_FILENAME,
  isPreparedPriorCompatible,
  materializeSqliteBaseBackup,
  preparePriorSqliteBaseBackup,
} from "./pg-basebackup-sqlite.ts";

const PG_BLOB_QUERY_BATCH_SIZE = 4096;

/** Build a portable edge payload. Daily PostgreSQL writes stay SQLite-free; SQLite exists only in this payload. */
export async function preparePgBaseBackup(
  input: PostgresBaseBackupInput,
  pinned: (metadata: BaseBackupMetadata) => void,
) {
  if (input.storage.backend !== "postgres") throw new TypeError("Embedded backup must use its physical owner");
  const pool = createPostgresPool(input.storage.connectionString, { max: 1 });
  try {
    return await prepareSqlBaseBackup(input, pinned, pool);
  } finally {
    await pool.end();
  }
}

export async function prepareSqlBaseBackup(
  input: PostgresBaseBackupInput,
  pinned: (metadata: BaseBackupMetadata) => void,
  pool: Pool,
  blobStoreOverride?: ContentBlobStore,
) {
  const scope = resolvePostgresEventStoreScope(input.storage.scope),
    format = input.format ?? "v3",
    payload = path.join(input.directory, "payload"),
    store = path.join(payload, BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3"),
    blobStoreConfig = input.storage.backend === "postgres" ? input.storage.blobStore : undefined,
    ownedBlobStore = !blobStoreOverride && blobStoreConfig ? createContentBlobStore(blobStoreConfig) : undefined,
    blobStore = blobStoreOverride ?? ownedBlobStore;
  await /* @gate-identity state-store/task.backup-postgres */ mkdir(store, { recursive: true });
  try {
    const priorSqliteBaseBackupDirectory =
      input.priorSqliteBaseBackupDirectory ??
      (input.sqliteBaseBackupCacheDirectory
        ? readPriorSqliteBaseBackupCache(input.sqliteBaseBackupCacheDirectory)
        : undefined);
    const preparedPrior = priorSqliteBaseBackupDirectory
      ? await preparePriorSqliteBaseBackup({
          repoId: input.repoId,
          payloadRoot: payload,
          priorSqliteBaseBackupDirectory,
          hotSetThresholdBytes: input.hotSetThresholdBytes,
        })
      : null;
    const { metadata, tracker } = await withPostgresTransaction(
      pool,
      async (client) => {
        const cut = await resolveConfirmedRepoCut(client, scope, input.repoId);
        if (!cut) throw new TaskEventStoreError("invalid_store", "repository has no canonical PG head");
        const position = { history: cut.history, sequence: cut.confirmedSequence, revision: cut.confirmedRevision },
          metadata: BaseBackupMetadata = {
            schema: format === "v4" ? "fleet-basebackup/v4" : "fleet-basebackup/v3",
            repoId: input.repoId,
            readerProfile: input.readerProfile ?? null,
            position,
            ledgerGeneration: 3,
            projectionSchema: taskProjectionSchemaVersion,
          };
        pinned(metadata);
        const writerRow = (
          await client.query<{ writer_holder_id: string; writer_epoch: string }>(
            "SELECT writer_holder_id,writer_epoch FROM ha_repo_heads WHERE tenant_id=$1 AND project_id=$2 AND repo_id=$3",
            [scope.tenantId, scope.projectId, input.repoId],
          )
        ).rows[0]!;
        const writer = {
          repoId: input.repoId,
          holder: writerRow.writer_holder_id,
          epoch: Number(writerRow.writer_epoch),
        };
        if (!writer.holder || !Number.isSafeInteger(writer.epoch) || writer.epoch < 1) {
          throw new TaskEventStoreError("invalid_store", "PostgreSQL writer fence cannot seed a generation ledger");
        }

        const priorCompatible = preparedPrior !== null && isPreparedPriorCompatible(preparedPrior, position);
        const tracker = priorCompatible
          ? preparedPrior.tracker
          : createHotSetTracker({ coldThresholdBytes: input.hotSetThresholdBytes });
        if (preparedPrior !== null && !priorCompatible) {
          discardStagedSqliteBaseBackup(payload);
        }
        await materializeSqliteBaseBackup({
          client,
          scope,
          repoId: input.repoId,
          payloadRoot: payload,
          position,
          writer,
          tracker,
          preparedPrior: priorCompatible ? preparedPrior : null,
          blobStore,
        });

        // Only objects claimed by this repository's events belong to its archive.
        const claimed = tracker.claimedSha256s();
        if (input.mode === "split") {
          const sizeByHash = new Map<string, number>();
          for (let offset = 0; offset < claimed.length; offset += PG_BLOB_QUERY_BATCH_SIZE) {
            const slice = claimed.slice(offset, offset + PG_BLOB_QUERY_BATCH_SIZE);
            const rows = (
              await client.query<{ sha256: string; size: string | number }>(
                "SELECT sha256,size::bigint AS size FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=ANY($3::text[])",
                [scope.tenantId, scope.projectId, slice],
              )
            ).rows;
            for (const row of rows) sizeByHash.set(row.sha256, Number(row.size));
          }
          const objects: readonly BaseBackupObjectEntry[] =
            format === "v4"
              ? tracker.finalize((sha256) => sizeByHash.get(sha256) ?? 0).entries
              : claimed
                  .filter((sha256) => sizeByHash.has(sha256))
                  .map((sha256) => ({ sha256, size: sizeByHash.get(sha256)! }));
          writeFileDurably(path.join(payload, "objects.json"), JSON.stringify(objects));
        } else {
          for (let offset = 0; offset < claimed.length; offset += PG_BLOB_QUERY_BATCH_SIZE) {
            const slice = claimed.slice(offset, offset + PG_BLOB_QUERY_BATCH_SIZE);
            const objects = (
              await client.query<{
                sha256: string;
                size: string | number;
                body: Buffer | null;
                storage_backend: string | null;
              }>(
                "SELECT sha256,body,size,storage_backend FROM ha_content_blobs WHERE tenant_id=$1 AND project_id=$2 AND sha256=ANY($3::text[])",
                [scope.tenantId, scope.projectId, slice],
              )
            ).rows;
            for (const object of objects) {
              const body = await resolvePgContentBlobRow(object, scope, blobStore);
              writeFileDurably(
                path.join(store, "objects", "sha256", object.sha256.slice(0, 2), object.sha256.slice(2)),
                body,
              );
            }
          }
        }
        return { metadata, tracker };
      },
      scope,
      { isolationLevel: "repeatable read" },
    );
    if (input.sqliteBaseBackupCacheDirectory) {
      writeHotSetTrackerCheckpoint(payload, metadata.position, tracker);
      if (!input.deferSqliteBaseBackupCachePublish) {
        publishSqliteBaseBackupCache(input.sqliteBaseBackupCacheDirectory, payload, metadata.position);
      }
    }
    return metadata;
  } finally {
    await ownedBlobStore?.close?.();
  }
}

interface SqliteBaseBackupCacheManifest {
  readonly schema: "sqlite-basebackup-cache/v1";
  readonly history: string;
  readonly sequence: number;
  readonly revision: number;
}

function readPriorSqliteBaseBackupCache(cacheDirectory: string): string | undefined {
  const manifestPath = path.join(cacheDirectory, "current.json");
  if (!existsSync(manifestPath)) return undefined;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<SqliteBaseBackupCacheManifest>;
  if (manifest.schema !== "sqlite-basebackup-cache/v1") return undefined;
  return cacheDirectory;
}

function writeHotSetTrackerCheckpoint(
  payloadRoot: string,
  position: BaseBackupMetadata["position"],
  tracker: HotSetTracker,
): void {
  const checkpoint: HotSetTrackerSnapshot & BaseBackupMetadata["position"] = {
    ...tracker.exportSnapshot(),
    history: position.history,
    sequence: position.sequence,
    revision: position.revision,
  };
  writeFileDurably(path.join(payloadRoot, HOTSET_STATE_FILENAME), JSON.stringify(checkpoint));
}

export function publishSqliteBaseBackupCache(
  cacheDirectory: string,
  payloadRoot: string,
  position: BaseBackupMetadata["position"],
): void {
  const files = [
    path.join(BASE_BACKUP_ARCHIVE_ROOT, "store", "generations", "3", "ledger.sqlite"),
    path.join(BASE_BACKUP_ARCHIVE_ROOT, "cache", "task.sqlite"),
  ];
  for (const relativePath of files) {
    const destination = path.join(cacheDirectory, relativePath);
    /* @gate-identity state-store/task.backup-postgres */ mkdirSync(path.dirname(destination), { recursive: true });
    linkFileDurablyReplacing(path.join(payloadRoot, relativePath), destination);
  }
  const sourceHotSetState = path.join(payloadRoot, HOTSET_STATE_FILENAME);
  const destinationHotSetState = path.join(cacheDirectory, HOTSET_STATE_FILENAME);
  if (existsSync(sourceHotSetState)) {
    linkFileDurablyReplacing(sourceHotSetState, destinationHotSetState);
  } else if (existsSync(destinationHotSetState)) {
    removeFileDurably(destinationHotSetState);
  }
  const manifest: SqliteBaseBackupCacheManifest = { schema: "sqlite-basebackup-cache/v1", ...position };
  writeFileDurably(path.join(cacheDirectory, "current.json"), `${JSON.stringify(manifest)}\n`);
}
