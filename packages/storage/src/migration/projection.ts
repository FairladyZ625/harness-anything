import { decideReadableTaskLease } from "@harness-anything/kernel/internal/domain/task-lease-policy.ts";
import { dispatchBlocksColdMigration } from "@harness-anything/kernel/internal/domain/dispatch-lifecycle.ts";
import { createTextDigestAccumulator } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonicalEventEntityRefs } from "@harness-anything/kernel";
import {
  DISPATCH_LIFECYCLE_PAGE_LIMIT,
  type CanonicalEventStore,
  type CanonicalEventV1,
  type TaskProjection,
} from "@harness-anything/kernel";
import { canonicalEventContentClaims } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { entityKindContracts } from "@harness-anything/kernel/internal/domain/entity-kind-registry.ts";
import { makeTaskProjection } from "../projection/rebuildable-task-projection.ts";
import { assertMigrationValue } from "./manifest.ts";
import { feedCanonicalJson, type MigrationReplaySource } from "./stream-files.ts";
import { StorageMigrationError, type MigrationProjectionWitness } from "./types.ts";

/** Own temporary migration scratch directories in one cleanup path. */
export async function withMigrationTempDir<T>(prefix: string, use: (directory: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    return await use(root);
  } finally {
    /* @gate-identity state-store/migration.source.storage.src.migration.projection.filesystem-store */ rmSync(root, {
      recursive: true,
      force: true,
    });
  }
}

/** Snapshot stream implements the same bounded replay contract as the ledger, including content prefetch. */
export function migrationEventStream(_repoId: string, source: MigrationReplaySource): CanonicalEventStore {
  return {
    read: () => {
      const events: CanonicalEventV1[] = [];
      let after = 0;
      for (;;) {
        const batch = source.readBatch(after, 500);
        if (batch.length === 0) break;
        events.push(...batch);
        after = batch.at(-1)!.workspaceRevision;
        if (after >= source.revision) break;
      }
      return { revision: source.revision, events };
    },
    readHead: () => source.readHead(),
    readBatch: (after: string | null, limit: number) => {
      const from = Number(after ?? 0),
        batch = source.readBatch(from, limit),
        end = batch.at(-1)?.workspaceRevision ?? from;
      return {
        sourceRevision: source.revision,
        events: batch,
        cursor: batch.length > 0 && end < source.revision ? String(end) : null,
        done: batch.length === 0 || end >= source.revision,
        accessedItems: batch.length,
        prefetchContent: (replay: readonly CanonicalEventV1[]) => {
          const blobs = new Map<string, Uint8Array>();
          for (const event of replay) {
            for (const claim of canonicalEventContentClaims(event)) {
              if (blobs.has(claim.sha256)) continue;
              const bytes = source.readContentBlob(claim.sha256);
              if (bytes === null)
                throw new StorageMigrationError("storage_migration_mismatch", `missing blob ${claim.sha256}`);
              blobs.set(claim.sha256, bytes);
            }
          }
          return blobs;
        },
      };
    },
    ...(source.readEventsByRevisions ? { readEventsByRevisions: source.readEventsByRevisions } : {}),
    readContentBlob: (sha256: string) => source.readContentBlob(sha256),
  } as unknown as CanonicalEventStore;
}

const fixedNow = () => "1970-01-01T00:00:00.000Z";
export async function withMigrationProjection<T>(
  repoId: string,
  source: MigrationReplaySource,
  read: (projection: TaskProjection) => T | Promise<T>,
): Promise<T> {
  return withMigrationTempDir("ha-migration-projection-", async (root) => {
    const projection = makeTaskProjection({
      rootDir: root,
      eventStore: migrationEventStream(repoId, source),
      now: fixedNow,
      ephemeral: true,
    });
    try {
      projection.rebuild();
      return await read(projection);
    } finally {
      projection.close();
    }
  });
}

function digestValue(value: unknown): `sha256:${string}` {
  const acc = createTextDigestAccumulator("sha256");
  feedCanonicalJson(acc.feed, value);
  return acc.digest() as `sha256:${string}`;
}

const DOCUMENT_BATCH_ROWS = 64;
const DOCUMENT_BATCH_BYTES = 8 * 1024 * 1024;
const WITNESS_BATCH_REFS = 500;

/** Row- and byte-bounded chunks; a single document above the byte budget is read alone. Unbatched readers get single-row chunks. */
function* documentChunks<Document extends { readonly size?: number }>(
  documents: readonly Document[],
  batched: boolean,
): Generator<readonly Document[]> {
  let chunk: Document[] = [],
    bytes = 0;
  for (const document of documents) {
    const size = Number.isFinite(document.size) ? document.size! : 0;
    if (chunk.length > 0 && (!batched || chunk.length >= DOCUMENT_BATCH_ROWS || bytes + size > DOCUMENT_BATCH_BYTES)) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push(document);
    bytes += size;
  }
  if (chunk.length > 0) yield chunk;
}

/**
 * Compute a deterministic, bounded-memory cryptographic witness over all logical projection reads:
 * aggregates, documents, entity details & freshness, facts, decisions, relations, and tasks.
 * Documents, entity details, and tasks are streamed sequentially so large repositories never
 * materialize gigabytes of hydrated content or exceed V8 string length limits.
 */
export async function readMigrationProjection(projection: object): Promise<MigrationProjectionWitness> {
  const api = projection as Record<string, (...args: unknown[]) => unknown>,
    read = async (method: string, ...args: unknown[]) => await api[method]!(...args),
    sections: Record<string, `sha256:${string}`> = {};
  const scalarMethods = [
    "readCut",
    "listPinnedEntities",
    "readTaskStatuses",
    "readTaskRelations",
    "readRelationQuery",
    "readRuntimeInstallations",
    "readRuntimeSessions",
    "readSquadRuns",
    "listFactDomainTypes",
    "readFactAnchors",
    "readDecisionGraph",
    "readSettingsEvent",
  ] as const;
  let taskStatuses: { rows: { taskId: string }[] } = { rows: [] };
  for (const method of scalarMethods) {
    const value = await read(method);
    if (method === "readTaskStatuses") taskStatuses = value as { rows: { taskId: string }[] };
    sections[method] = digestValue(value);
  }
  sections.facts = digestValue(await read("searchFacts", {}));
  const replicaBasis = (await read("readReplicaBasis", null)) as { documents: { path: string; size?: number }[] };
  sections.replicaBasis = digestValue(replicaBasis);

  const documentsAcc = createTextDigestAccumulator("sha256");
  documentsAcc.feed("[");
  let documentIndex = 0;
  for (const chunk of documentChunks(replicaBasis.documents, api.readDocumentBatch !== undefined)) {
    const results =
      api.readDocumentBatch === undefined
        ? [await read("readDocument", chunk[0]!.path)]
        : ((await read(
            "readDocumentBatch",
            chunk.map(({ path }) => path),
          )) as unknown[]);
    if (results.length !== chunk.length)
      throw new StorageMigrationError("storage_migration_mismatch", "document batch read returned a different count");
    for (const document of results) {
      if (documentIndex++ > 0) documentsAcc.feed(",");
      feedCanonicalJson(documentsAcc.feed, document);
    }
  }
  documentsAcc.feed("]");
  sections.documents = documentsAcc.digest() as `sha256:${string}`;

  const refs = new Set<string>();
  let afterRevision = 0;
  for (;;) {
    const page = (await read("readCanonicalEvents", afterRevision, 500)) as {
      events: CanonicalEventV1[];
      sourceRevision: number;
    };
    for (const event of page.events) {
      for (const ref of canonicalEventEntityRefs(event)) refs.add(ref);
    }
    if (page.events.length === 0 || page.events.at(-1)!.workspaceRevision === page.sourceRevision) break;
    afterRevision = page.events.at(-1)!.workspaceRevision;
  }
  const sortedRefs = [...refs].sort(),
    detailsAcc = createTextDigestAccumulator("sha256");
  let witnesses: unknown[] | null = null;
  detailsAcc.feed("[");
  for (let index = 0; index < sortedRefs.length; index++) {
    if (index > 0) detailsAcc.feed(",");
    if (index % WITNESS_BATCH_REFS === 0)
      witnesses =
        api.readEntityVersionWitnessBatch === undefined
          ? null
          : ((await read(
              "readEntityVersionWitnessBatch",
              sortedRefs.slice(index, index + WITNESS_BATCH_REFS),
            )) as unknown[]);
    const ref = sortedRefs[index]!,
      slash = ref.indexOf("/"),
      kind = ref.slice(0, slash),
      id = ref.slice(slash + 1);
    feedCanonicalJson(detailsAcc.feed, {
      ref,
      version: witnesses ? witnesses[index % WITNESS_BATCH_REFS] : await read("readEntityVersionWitness", ref),
      ...(kind === "fact" ? { fact: await read("readFact", id) } : {}),
      ...(kind === "decision"
        ? { decision: await read("readDecision", id), document: await read("readDecisionDocumentState", id) }
        : {}),
      artifact: await read("readArtifactEntityState", kind, id),
    });
  }
  detailsAcc.feed("]");
  sections.details = detailsAcc.digest() as `sha256:${string}`;

  const entitiesAcc = createTextDigestAccumulator("sha256");
  entitiesAcc.feed("[");
  for (let index = 0; index < entityKindContracts.length; index++) {
    if (index > 0) entitiesAcc.feed(",");
    const contract = entityKindContracts[index]!;
    feedCanonicalJson(entitiesAcc.feed, [contract.kind, await read("listEntities", contract.kind)]);
  }
  entitiesAcc.feed("]");
  sections.entities = entitiesAcc.digest() as `sha256:${string}`;

  const tasksAcc = createTextDigestAccumulator("sha256");
  tasksAcc.feed("[");
  for (let index = 0; index < taskStatuses.rows.length; index++) {
    if (index > 0) tasksAcc.feed(",");
    const { taskId } = taskStatuses.rows[index]!,
      snapshot = (await read("read", taskId)) as Record<string, unknown>,
      { catchUp: _metrics, ...value } = snapshot;
    feedCanonicalJson(tasksAcc.feed, {
      taskId,
      snapshot: value,
      progress: await read("readProgress", taskId),
      lease: await read("currentLease", taskId),
      intervals: await read("readLeaseIntervals", taskId),
    });
  }
  tasksAcc.feed("]");
  sections.tasks = tasksAcc.digest() as `sha256:${string}`;

  return { digest: digestValue(sections), sections };
}

export async function auditMigrationProjection(
  repoId: string,
  source: MigrationReplaySource,
  actual?: object,
  sqliteActual = false,
): Promise<MigrationProjectionWitness> {
  return withMigrationProjection(repoId, source, async (expected) => {
    let cursor: string | undefined;
    for (;;) {
      const lifecycle = expected.readDispatchLifecycle({
        by: "active",
        limit: DISPATCH_LIFECYCLE_PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (lifecycle.status !== "ready" || lifecycle.rows.some(dispatchBlocksColdMigration))
        throw new StorageMigrationError("storage_migration_runtime_active", "in-flight runtime prevents freezing");
      if (!lifecycle.nextCursor) break;
      cursor = lifecycle.nextCursor;
    }
    for (const { taskId } of expected.readTaskStatuses().rows) {
      const lease = decideReadableTaskLease(expected.currentLease(taskId));
      if (lease)
        throw new StorageMigrationError(
          "storage_migration_lease_active",
          `unreleased lease ${lease.executionId} prevents freezing`,
        );
    }
    if (sqliteActual && actual) {
      const actualProjection = actual as TaskProjection;
      assertMigrationValue(
        actualProjection.readStateDigest(),
        expected.readStateDigest(),
        "complete SQLite projection rows differ from canonical replay",
      );
      const witness = await readMigrationProjection(expected);
      // Physical row parity for all core tables is proven by readStateDigest() above; verify the
      // remaining lightweight projections/derived columns excluded from stateDigestTables without
      // duplicating the full multi-gigabyte document/event/task witness scan on actual.
      for (const [section, value] of [
        ["listPinnedEntities", actualProjection.listPinnedEntities()],
        ["readSquadRuns", actualProjection.readSquadRuns()],
        ["readRelationQuery", actualProjection.readRelationQuery()],
      ] as const) {
        assertMigrationValue(
          digestValue(value),
          witness.sections[section],
          `projection rows, snapshots, freshness or authorization-visible state differ from canonical replay (${section})`,
        );
      }
      return witness;
    }
    const witness = await readMigrationProjection(expected);
    if (actual) {
      const observed = await readMigrationProjection(actual),
        diff = Object.keys(witness.sections).filter((key) => observed.sections[key] !== witness.sections[key]);
      assertMigrationValue(
        observed,
        witness,
        `projection rows, snapshots, freshness or authorization-visible state differ from canonical replay${diff.length > 0 ? ` (${diff.join(",")})` : ""}`,
      );
    }
    return witness;
  });
}
