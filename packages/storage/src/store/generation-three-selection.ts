import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { consumeKnownError } from "@harness-anything/kernel/internal/error-consumption";
import { resolveHarnessLayout, type HarnessLayoutInput } from "@harness-anything/kernel/internal/layout/index.ts";
import { localRuntimeStateFileSystem as files } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import {
  closeQueryOnlyProjectionConnection,
  ProjectionEventStreamIncompleteError,
  ProjectionSchemaMismatchError,
  projectionSchemaVersion,
  readProjectionCoverage,
  withQueryOnlyDatabaseSession,
} from "../projection/rebuildable-task-projection-database.ts";
import { taskProjectionSchemaVersion } from "../projection/projection-schema.ts";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { TaskEventStoreError } from "@harness-anything/kernel/internal/ports/task-event-store.ts";
import {
  legacyProjectionPathFor,
  legacySqliteProjectionPath,
  listProjectionCacheCandidates,
  parseVersionedProjectionFilename,
  sqliteDatabasePath,
  sqliteLedgerPath,
  sqliteProjectionFilename,
  type ProjectionCacheCandidate,
} from "./sqlite-ledger-layout.ts";
import { configureLedgerConnection } from "./sqlite-ledger-connections.ts";
import type { GenerationThreeActivation } from "./generation-three-activation.ts";

type SelectionInput = { readonly rootInput: HarnessLayoutInput; readonly repoId?: string };

export function readGenerationThreeActivation(input: SelectionInput): GenerationThreeActivation | null {
  return readGenerationThreeActivationAtPath(sqliteLedgerPath(input.rootInput, 3), input.repoId);
}

export function readGenerationThreeActivationAtPath(
  database: string,
  repoId?: string,
  projectionPath?: string,
): GenerationThreeActivation | null {
  const certificatePath = `${database}.activation.json`;
  if (!files.exists(certificatePath)) return null;
  const certificate = JSON.parse(files.readText(certificatePath)) as GenerationThreeActivation;
  const cut = certificate.acceptedCut,
    source = certificate.sourceCut;
  if (
    certificate.schema !== "generation-activation/v3" ||
    certificate.generation !== 3 ||
    typeof certificate.repoId !== "string" ||
    !certificate.repoId ||
    (repoId !== undefined && certificate.repoId !== repoId) ||
    !Number.isSafeInteger(certificate.importedPrefixRevision) ||
    certificate.importedPrefixRevision < 0 ||
    !cut ||
    cut.repoId !== certificate.repoId ||
    !Number.isSafeInteger(cut.revision) ||
    cut.revision < certificate.importedPrefixRevision ||
    !/^sha256:[0-9a-f]{64}$/u.test(cut.headDigest) ||
    (source === null
      ? certificate.importedPrefixRevision !== 0
      : !source ||
        source.repoId !== certificate.repoId ||
        (source.generation !== 1 && source.generation !== 2) ||
        source.revision !== certificate.importedPrefixRevision ||
        !/^sha256:[0-9a-f]{64}$/u.test(source.headDigest))
  )
    throw new TaskEventStoreError("invalid_store", "generation 3 activation certificate differs");
  assertGenerationThreeActivationLedger(database, certificate, projectionPath);
  return certificate;
}

function assertGenerationThreeActivationLedger(
  database: string,
  certificate: GenerationThreeActivation,
  projectionPath?: string,
): void {
  const databaseSize = files.fileSize(database);
  if (databaseSize === null)
    throw new TaskEventStoreError("invalid_store", "generation 3 activation names a missing ledger");
  // SQLite may discard a still-useful WAL when it opens a zero-byte main file.
  if (databaseSize === 0)
    throw new TaskEventStoreError("invalid_store", "generation 3 activation names an empty ledger");
  let ledger: DatabaseSync;
  try {
    ledger = new DatabaseSync(sqliteDatabasePath(database), { readOnly: true });
  } catch (error) {
    throw new TaskEventStoreError(
      "invalid_store",
      `generation 3 activation ledger cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    configureLedgerConnection((sql) => ledger.exec(sql), true);
    const hasMetadata = ledger.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ledger_meta'").get(),
      metadata = hasMetadata
        ? ledger.prepare("SELECT repo_id, generation, revision FROM ledger_meta WHERE singleton=1").get()
        : undefined;
    if (!metadata) throw new TaskEventStoreError("invalid_store", "generation 3 activation ledger has no metadata");
    if (metadata.repo_id !== certificate.repoId || Number(metadata.generation) !== 3)
      throw new TaskEventStoreError("invalid_store", "generation 3 activation metadata differs from its ledger");
    const revision = Number(metadata.revision),
      acceptedHeadRow =
        certificate.acceptedCut.revision === 0
          ? undefined
          : ledger
              .prepare("SELECT revision, op_id, digest FROM event WHERE revision=?")
              .get(certificate.acceptedCut.revision),
      acceptedHead = acceptedHeadRow
        ? {
            revision: Number(acceptedHeadRow.revision),
            opId: String(acceptedHeadRow.op_id),
            eventDigest: String(acceptedHeadRow.digest) as `sha256:${string}`,
          }
        : null,
      actualCut = canonicalLedgerCut(certificate.repoId, acceptedHead);
    if (
      revision < certificate.acceptedCut.revision ||
      actualCut.revision !== certificate.acceptedCut.revision ||
      actualCut.headDigest !== certificate.acceptedCut.headDigest
    )
      throw new TaskEventStoreError("invalid_store", "generation 3 activation cut is absent from its ledger");
    if (projectionPath) assertGenerationThreeProjectionDoesNotExceedLedger(projectionPath, revision);
  } finally {
    ledger.close();
  }
}

/**
 * The writable attach preflight borrows the projection module's own verdicts instead of keeping a
 * second hand-rolled projection_meta reader. Versioned caches (`task.v<N>.sqlite`) coexist across
 * schema generations so rolling back to an older daemon build mounts its own `vN` cache without
 * throwing `ProjectionSchemaMismatchError` over a sibling `task.v(N+1).sqlite`, while still
 * checking every readable sibling's `projection_meta` coverage against `ledgerRevision` so no
 * truncated ledger can silently drop accepted history.
 * A same-revision cache whose head digest differs is deliberately left to the projection module,
 * which heals that shape itself (makeTaskProjection consumes the mismatch and a rebuild discards
 * the cache): refusing it before the cell exists would cut the repair path that the mismatch
 * message itself names.
 */
function assertGenerationThreeProjectionDoesNotExceedLedger(projectionPath: string, ledgerRevision: number): void {
  const candidates = collectProjectionPreflightCandidates(projectionPath);
  if (candidates.length === 0) return;
  const cacheDir = path.dirname(projectionPath),
    currentVersionedPath = path.join(cacheDir, sqliteProjectionFilename(taskProjectionSchemaVersion)),
    currentVersionedSize = files.fileSize(currentVersionedPath),
    hasCurrentVersionedCache = currentVersionedSize !== null && currentVersionedSize > 0;
  for (const candidate of candidates) {
    const candidateSize = files.fileSize(candidate.path);
    if (candidateSize === null || candidateSize === 0) continue;
    if (candidate.filenameVersion !== null && candidate.filenameVersion > taskProjectionSchemaVersion) {
      assertFutureVersionedSiblingDoesNotExceedLedger(candidate.path, ledgerRevision);
      continue;
    }
    assertReadableProjectionDoesNotExceedLedger(candidate, ledgerRevision, hasCurrentVersionedCache);
  }
}

function collectProjectionPreflightCandidates(projectionPath: string): readonly ProjectionCacheCandidate[] {
  if (legacyProjectionPathFor(projectionPath) !== null) {
    const discovered = listProjectionCacheCandidates(path.dirname(projectionPath));
    const resolvedTarget = path.resolve(projectionPath);
    if (discovered.some((entry) => path.resolve(entry.path) === resolvedTarget)) return discovered;
    const baseName = path.basename(projectionPath),
      filenameVersion = parseVersionedProjectionFilename(baseName);
    return [
      {
        path: projectionPath,
        fileName: baseName,
        kind: filenameVersion === null ? "legacy" : "versioned",
        filenameVersion,
      },
      ...discovered,
    ];
  }
  const baseName = path.basename(projectionPath);
  return [
    {
      path: projectionPath,
      fileName: baseName,
      kind: "legacy",
      filenameVersion: null,
    },
  ];
}

function assertFutureVersionedSiblingDoesNotExceedLedger(projectionPath: string, ledgerRevision: number): void {
  let projection: DatabaseSync | null = null;
  try {
    projection = new DatabaseSync(sqliteDatabasePath(projectionPath), { readOnly: true });
    const hasMetadata = projection
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projection_meta'")
      .get();
    if (!hasMetadata) return;
    const row = projection
      .prepare("SELECT watermark, scanned_revision FROM projection_meta WHERE singleton=1")
      .get() as { readonly watermark?: number; readonly scanned_revision?: number } | undefined;
    if (!row) return;
    const watermark = Number(row.watermark ?? 0),
      scannedRevision = Number(row.scanned_revision ?? 0),
      coverageRevision = Math.max(watermark, scannedRevision);
    if (coverageRevision > ledgerRevision)
      throw new ProjectionEventStreamIncompleteError(watermark, scannedRevision, ledgerRevision, {
        from: ledgerRevision + 1,
        to: coverageRevision,
      });
  } catch (error) {
    if (error instanceof ProjectionEventStreamIncompleteError) throw error;
    // A newer binary may evolve projection_meta layout or SQLite features; do not lock out
    // rollback mounting of the current version's own projection file.
    consumeKnownError(error);
  } finally {
    projection?.close();
  }
}

function assertReadableProjectionDoesNotExceedLedger(
  candidate: ProjectionCacheCandidate,
  ledgerRevision: number,
  hasCurrentVersionedCache: boolean,
): void {
  // The verdicts below compare revisions only, so the query-only session never reads a head digest.
  const readHead = (): null => null;
  try {
    withQueryOnlyDatabaseSession(candidate.path, readHead, (projection) => {
      const schemaVersion = projectionSchemaVersion(projection);
      // No projection_meta: the cache never completed a scan, so it holds no accepted history.
      if (schemaVersion === null) return;
      if (schemaVersion > taskProjectionSchemaVersion) {
        if (candidate.kind === "legacy" && hasCurrentVersionedCache) {
          const coverage = readProjectionCoverage(candidate.path, readHead),
            coverageRevision = Math.max(coverage.watermark, coverage.scannedRevision);
          if (coverageRevision > ledgerRevision)
            throw new ProjectionEventStreamIncompleteError(
              coverage.watermark,
              coverage.scannedRevision,
              ledgerRevision,
              {
                from: ledgerRevision + 1,
                to: coverageRevision,
              },
            );
          return;
        }
        throw new ProjectionSchemaMismatchError(schemaVersion, candidate.path);
      }
      const coverage = readProjectionCoverage(candidate.path, readHead),
        coverageRevision = Math.max(coverage.watermark, coverage.scannedRevision);
      if (coverageRevision > ledgerRevision)
        throw new ProjectionEventStreamIncompleteError(coverage.watermark, coverage.scannedRevision, ledgerRevision, {
          from: ledgerRevision + 1,
          to: coverageRevision,
        });
    });
  } finally {
    // A preflight inspect is not a projection session; drop the read-only handle like the previous
    // hand-rolled reader did so attach leaves no extra connection on the cache behind.
    closeQueryOnlyProjectionConnection(candidate.path);
  }
}

/**
 * Only a cache that records a nonzero watermark holds accepted history. SQLite creates the 0-byte
 * main file before any DDL, so an interrupted open leaves a file whose bare existence proves nothing;
 * a cache without `projection_meta` never completed its first scan either.
 */
function projectionCacheCarriesAcceptedHistory(projectionPath: string): boolean {
  const projectionSize = files.fileSize(projectionPath);
  if (projectionSize === null || projectionSize === 0) return false;
  let projection: DatabaseSync;
  try {
    projection = new DatabaseSync(sqliteDatabasePath(projectionPath), { readOnly: true });
  } catch (error) {
    throw new TaskEventStoreError(
      "invalid_store",
      `projection cache cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const hasMetadata = projection
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projection_meta'")
      .get();
    if (!hasMetadata) return false;
    const metadata = projection.prepare("SELECT watermark FROM projection_meta WHERE singleton=1").get() as
      | { readonly watermark?: number }
      | undefined;
    return metadata !== undefined && Number(metadata.watermark) > 0;
  } catch (error) {
    throw new TaskEventStoreError(
      "invalid_store",
      `projection cache cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    projection.close();
  }
}

/** A missing certificate is empty only when neither accepted history nor a staged target exists. */
export function generationThreeUpgradeStatus(input: SelectionInput): "active" | "incomplete" | "empty" {
  if (readGenerationThreeActivation(input)) return "active";
  const layout = resolveHarnessLayout(input.rootInput);
  const history = [1, 2, 3]
    .flatMap((generation) => {
      const database = sqliteLedgerPath(input.rootInput, generation);
      return [database, `${database}.activation.json`, `${database}.import-source.json`];
    })
    .concat([
      path.join(layout.localRoot, "store", "imports", "generation-0.snapshot.json"),
      path.join(layout.authoredRoot, "events"),
      path.join(layout.authoredRoot, "objects"),
    ]);
  const projectionCandidates = [
    ...new Set([
      legacySqliteProjectionPath(input.rootInput),
      ...listProjectionCacheCandidates(layout.cacheRoot).map((candidate) => candidate.path),
    ]),
  ];
  return history.some((candidate) => files.exists(candidate)) ||
    projectionCandidates.some((candidate) => projectionCacheCarriesAcceptedHistory(candidate))
    ? "incomplete"
    : "empty";
}

export function selectGenerationThree(input: SelectionInput): 3 {
  if (generationThreeUpgradeStatus(input) === "incomplete")
    throw new TaskEventStoreError(
      "invalid_store",
      "generation 3 upgrade is incomplete; run offline conversion before attaching this repository. Run ha migrate ledger --help for backup, conversion, verification and activation.",
    );
  return 3;
}
