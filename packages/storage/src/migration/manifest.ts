import { taskProjectionSchemaVersion } from "../projection/projection-schema.ts";
import { parseCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync-canonical-events.ts";
import { recordStorageScopeSummary } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
import {
  canonicalEventContentClaims,
  canonicalLedgerCut,
} from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { canonicalJson } from "../projection/rebuildable-task-projection-sql.ts";
import { PG_PROJECTION_SCHEMA_VERSION } from "../pg/pg-projection-schema.ts";
import { createCanonicalStreamDigest, readNdjson, readVerifiedExportBlob, resolveExportPath } from "./stream-files.ts";
import {
  StorageMigrationError,
  type MigrationBlobEntry,
  type MigrationDocumentHead,
  type MigrationEvent,
  type MigrationOutcome,
  type MigrationTuple,
  type StorageMigrationManifest,
} from "./types.ts";

export const storageMigrationVersions = Object.freeze({
  eventSchema: 1 as const,
  reducer: 1 as const,
  projection: PG_PROJECTION_SCHEMA_VERSION,
  sqliteProjection: taskProjectionSchemaVersion,
});
export function sameMigrationValue(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
export function assertMigrationValue(left: unknown, right: unknown, message: string): void {
  if (!sameMigrationValue(left, right)) throw new StorageMigrationError("storage_migration_mismatch", message);
}

const SHA256_PREFIXED = /^sha256:[0-9a-f]{64}$/u;

export async function validateStorageManifest(
  manifest: StorageMigrationManifest,
  exportDirectory?: string,
): Promise<void> {
  if (manifest.schema !== "storage-migration/v2" || !sameMigrationValue(manifest.versions, storageMigrationVersions))
    throw new StorageMigrationError(
      "storage_migration_version_unsupported",
      "unsupported event schema, reducer or projection version",
    );
  if (
    !/^[a-zA-Z0-9_-]{1,80}$/u.test(manifest.runId) ||
    !manifest.repoId ||
    manifest.source === manifest.target ||
    manifest.tuples.length === 0
  )
    throw new StorageMigrationError(
      "storage_migration_invalid",
      "migration needs a run identity and distinct endpoints",
    );
  const scopes = new Set<string>();
  for (const tuple of manifest.tuples) {
    const key = `${tuple.scope.tenantId}\0${tuple.scope.projectId}`;
    if (scopes.has(key)) throw new StorageMigrationError("storage_migration_invalid", "duplicate scope tuple");
    scopes.add(key);
    await validateTuple(manifest.repoId, tuple, exportDirectory);
  }
}

async function validateTuple(repoId: string, tuple: MigrationTuple, exportDirectory?: string): Promise<void> {
  if (
    !tuple.counts ||
    !tuple.digests ||
    !tuple.scopeSummary ||
    !tuple.projection ||
    !SHA256_PREFIXED.test(tuple.projection.digest) ||
    !Number.isSafeInteger(tuple.counts.events) ||
    tuple.counts.events < 0 ||
    !Number.isSafeInteger(tuple.counts.outcomes) ||
    tuple.counts.outcomes < 0 ||
    !Number.isSafeInteger(tuple.counts.blobs) ||
    tuple.counts.blobs < 0 ||
    !Number.isSafeInteger(tuple.counts.blobBytes) ||
    tuple.counts.blobBytes < 0 ||
    !Number.isSafeInteger(tuple.counts.documentHeads) ||
    tuple.counts.documentHeads < 0 ||
    !SHA256_PREFIXED.test(tuple.digests.events) ||
    !SHA256_PREFIXED.test(tuple.digests.outcomes) ||
    !SHA256_PREFIXED.test(tuple.digests.blobs) ||
    !SHA256_PREFIXED.test(tuple.digests.documentHeads)
  )
    throw new StorageMigrationError("storage_migration_invalid", "migration tuple metadata is incomplete");
  if (tuple.cut.repoId !== repoId || tuple.cut.revision !== tuple.counts.events)
    throw new StorageMigrationError("storage_migration_mismatch", "tuple cut does not match event count");
  if (exportDirectory === undefined) return;
  if (!tuple.files)
    throw new StorageMigrationError("storage_migration_invalid", "published migration tuple is missing file paths");

  const scopeSummary = { hasReaders: false, hasNonZeroPolicyEpoch: false };
  recordStorageScopeSummary(scopeSummary, tuple.scope);
  const noteScope = (row: { readonly readers: readonly string[]; readonly policyEpoch: number }) =>
    recordStorageScopeSummary(scopeSummary, row);

  // 1. Validate blobs file and verify every raw CAS blob on disk.
  const blobSizes = new Map<string, number>(),
    blobsDigest = createCanonicalStreamDigest();
  let blobCount = 0,
    blobBytes = 0,
    previousBlobSha: string | null = null;
  for await (const blob of readNdjson<MigrationBlobEntry>(resolveExportPath(exportDirectory, tuple.files.blobs))) {
    if (blobSizes.has(blob.sha256)) throw new StorageMigrationError("storage_migration_invalid", "duplicate blob");
    if (previousBlobSha !== null && blob.sha256 <= previousBlobSha)
      throw new StorageMigrationError("storage_migration_invalid", "blobs are not in canonical sha256 order");
    previousBlobSha = blob.sha256;
    readVerifiedExportBlob(exportDirectory, tuple.files.blobDirectory, blob.sha256, blob.size);
    blobSizes.set(blob.sha256, blob.size);
    blobsDigest.push(blob);
    blobCount++;
    blobBytes += blob.size;
    noteScope(blob);
  }
  assertMigrationValue(
    { blobs: blobCount, blobBytes, digest: blobsDigest.digest() },
    { blobs: tuple.counts.blobs, blobBytes: tuple.counts.blobBytes, digest: tuple.digests.blobs },
    "exported blobs differ from manifest",
  );

  // 2. Validate events stream, content claims, cut, and digest.
  const eventOpIds: string[] = [],
    eventsDigest = createCanonicalStreamDigest();
  let lastEvent: MigrationEvent | null = null;
  for await (const row of readNdjson<MigrationEvent>(resolveExportPath(exportDirectory, tuple.files.events))) {
    const index = eventOpIds.length,
      event = parseCanonicalEvent(row.eventJson);
    if (
      row.revision !== index + 1 ||
      event.workspaceRevision !== row.revision ||
      event.opId !== row.opId ||
      event.occurredAt !== row.occurredAt ||
      row.digest !== `sha256:${sha256Text(row.eventJson)}`
    )
      throw new StorageMigrationError(
        "storage_migration_mismatch",
        `event bytes, digest or revision differ at ${index + 1}`,
      );
    for (const claim of canonicalEventContentClaims(event as never)) {
      if (blobSizes.get(claim.sha256) !== claim.size)
        throw new StorageMigrationError("storage_migration_mismatch", `missing blob ${claim.sha256}`);
    }
    eventOpIds.push(row.opId);
    eventsDigest.push(row);
    lastEvent = row;
    noteScope(row);
  }
  assertMigrationValue(
    { events: eventOpIds.length, digest: eventsDigest.digest() },
    { events: tuple.counts.events, digest: tuple.digests.events },
    "exported events differ from manifest",
  );
  assertMigrationValue(
    tuple.cut,
    canonicalLedgerCut(
      repoId,
      lastEvent ? { revision: lastEvent.revision, opId: lastEvent.opId, eventDigest: lastEvent.digest } : null,
    ),
    "headDigest does not match final event",
  );

  // 3. Validate command outcomes membership and digest.
  const covered = new Uint8Array(eventOpIds.length),
    outcomesDigest = createCanonicalStreamDigest();
  let outcomeCount = 0,
    coveredCount = 0,
    previousOpId: string | null = null;
  for await (const outcome of readNdjson<MigrationOutcome>(resolveExportPath(exportDirectory, tuple.files.outcomes))) {
    if (previousOpId !== null && outcome.opId <= previousOpId)
      throw new StorageMigrationError("storage_migration_invalid", "outcomes are not in canonical opId order");
    previousOpId = outcome.opId;
    if (outcome.firstRevision === null) {
      if (outcome.lastRevision !== null || outcome.memberOpIds.length > 0)
        throw new StorageMigrationError("storage_migration_mismatch", `command ${outcome.opId} membership differs`);
      if (outcome.status === "rejected" && !outcome.rejectionCode)
        throw new StorageMigrationError("storage_migration_invalid", "rejected outcome has events or no rejection");
    } else {
      if (outcome.status === "rejected")
        throw new StorageMigrationError("storage_migration_invalid", "rejected outcome has events or no rejection");
      if (
        outcome.lastRevision === null ||
        outcome.firstRevision < 1 ||
        outcome.lastRevision < outcome.firstRevision ||
        outcome.lastRevision > eventOpIds.length
      )
        throw new StorageMigrationError("storage_migration_mismatch", `command ${outcome.opId} membership differs`);
      const expectedMembers = eventOpIds.slice(outcome.firstRevision - 1, outcome.lastRevision);
      assertMigrationValue(outcome.memberOpIds, expectedMembers, `command ${outcome.opId} membership differs`);
      for (let revision = outcome.firstRevision; revision <= outcome.lastRevision; revision++) {
        if (covered[revision - 1])
          throw new StorageMigrationError("storage_migration_invalid", "event belongs to multiple outcomes");
        covered[revision - 1] = 1;
        coveredCount++;
      }
    }
    outcomesDigest.push(outcome);
    outcomeCount++;
    noteScope(outcome);
  }
  if (coveredCount !== eventOpIds.length)
    throw new StorageMigrationError("storage_migration_invalid", "events are missing command outcomes");
  assertMigrationValue(
    { outcomes: outcomeCount, digest: outcomesDigest.digest() },
    { outcomes: tuple.counts.outcomes, digest: tuple.digests.outcomes },
    "exported outcomes differ from manifest",
  );

  // 4. Validate document heads stream and digest.
  const documentHeadsDigest = createCanonicalStreamDigest();
  let documentHeadCount = 0,
    previousPath: string | null = null;
  for await (const head of readNdjson<MigrationDocumentHead>(
    resolveExportPath(exportDirectory, tuple.files.documentHeads),
  )) {
    if (previousPath !== null && head.path <= previousPath)
      throw new StorageMigrationError("storage_migration_invalid", "document heads are not in canonical path order");
    previousPath = head.path;
    documentHeadsDigest.push(head);
    documentHeadCount++;
    noteScope(head);
  }
  assertMigrationValue(
    { documentHeads: documentHeadCount, digest: documentHeadsDigest.digest() },
    { documentHeads: tuple.counts.documentHeads, digest: tuple.digests.documentHeads },
    "exported document heads differ from manifest",
  );
  assertMigrationValue(scopeSummary, tuple.scopeSummary, "exported scope summary differs from manifest");
}

export { assertSqliteMigrationScope } from "@harness-anything/kernel/internal/domain/storage-scope-policy.ts";
