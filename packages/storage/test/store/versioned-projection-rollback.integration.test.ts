// harness-test-tier: integration
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serializePersistedCanonicalEvent } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { canonicalLedgerCut } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { taskProjectionSchemaVersion } from "../../src/projection/projection-schema.ts";
import {
  closeQueryOnlyReader,
  pruneObsoleteVersionedProjections,
  withQueryOnlyDatabaseSession,
} from "../../src/projection/rebuildable-task-projection-database.ts";
import {
  defaultLifecycleTaskProjectionPath,
  makeTaskProjection,
} from "../../src/projection/rebuildable-task-projection.ts";
import {
  activateEmptyCanonicalGeneration,
  openSqliteEventStore,
  sqliteLedgerPath,
} from "../../src/store/sqlite-event-store.ts";
import { legacySqliteProjectionPath, sqliteProjectionPath } from "../../src/store/sqlite-ledger-layout.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { eventAt, initRepo } from "./task-event-store.fixtures.ts";

const repoId = "versioned-projection-rollback";
const fence = { repoId, holder: "writer", epoch: 1 };

function appendEvents(rootDir: string, fromRevision: number, toRevision: number): void {
  const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
  try {
    for (let revision = fromRevision; revision <= toRevision; revision += 1) {
      const event = eventAt(revision),
        eventJson = serializePersistedCanonicalEvent(event);
      store.appendCommand({
        fence,
        intent: {
          opId: event.opId,
          intentDigest: `sha256:${sha256Text(eventJson)}`,
          summary: event.type,
        },
        events: [event],
      });
    }
  } finally {
    store.close();
  }
}

function readLedgerCutAndCount(rootDir: string): {
  readonly eventCount: number;
  readonly revision: number;
  readonly headDigest: string;
} {
  const db = new DatabaseSync(sqliteLedgerPath(rootDir, 3), { readOnly: true });
  try {
    const revision = Number(
      (db.prepare("SELECT revision FROM ledger_meta WHERE singleton=1").get() as { readonly revision: number })
        .revision,
    );
    const eventCount = Number(
      (db.prepare("SELECT COUNT(*) AS count FROM event").get() as { readonly count: number }).count,
    );
    const headRow =
      revision === 0
        ? undefined
        : (db.prepare("SELECT revision, op_id, digest FROM event WHERE revision=?").get(revision) as {
            readonly revision: number;
            readonly op_id: string;
            readonly digest: string;
          });
    const cut = canonicalLedgerCut(
      repoId,
      headRow
        ? {
            revision: Number(headRow.revision),
            opId: String(headRow.op_id),
            eventDigest: String(headRow.digest) as `sha256:${string}`,
          }
        : null,
    );
    return { eventCount, revision: cut.revision, headDigest: cut.headDigest };
  } finally {
    db.close();
  }
}

test("legacy unversioned cache/task.sqlite smoothly seeds cache/task.v<N>.sqlite without full replay", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-legacy-projection-seed-"));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
  appendEvents(rootDir, 1, 5);

  const legacyPath = legacySqliteProjectionPath(rootDir),
    versionedPath = defaultLifecycleTaskProjectionPath(rootDir);
  assert.equal(versionedPath, sqliteProjectionPath(rootDir, taskProjectionSchemaVersion));

  // Build an existing unversioned legacy cache/task.sqlite at the current schema version.
  const seedStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
    legacyProjection = makeTaskProjection({ rootDir, projectionPath: legacyPath, eventStore: seedStore });
  try {
    assert.equal(legacyProjection.catchUp?.().watermark, 5);
  } finally {
    legacyProjection.close();
    await seedStore.drain();
  }
  assert.equal(existsSync(legacyPath), true);
  assert.equal(existsSync(versionedPath), false);

  // Opening default versioned projection smoothly clones legacy task.sqlite without replaying from 0.
  const store = makeTaskEventStore({ repoId, rootDir, mutable: false }),
    versionedProjection = makeTaskProjection({ rootDir, eventStore: store });
  try {
    assert.equal(versionedProjection.path, versionedPath);
    assert.equal(existsSync(versionedPath), true);
    assert.equal(existsSync(legacyPath), true, "legacy task.sqlite must remain untouched on disk for rollback safety");
    const caught = versionedProjection.catchUp?.();
    assert.equal(caught?.watermark, 5);
    assert.equal(caught?.metrics.reducedItems, 0, "seeded versioned projection must not replay already-indexed events");
  } finally {
    versionedProjection.close();
    await store.drain();
  }
});

test("vN binary mounts cache/task.vN.sqlite without ProjectionSchemaMismatchError when v(N+1) coexists after rollback", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-rollback-coexisting-vnext-"));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
  appendEvents(rootDir, 1, 10);

  const vNPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion),
    vNextPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion + 1);

  // Step 1: vN binary materializes cache/task.vN.sqlite through revision 10.
  const initialStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
    initialProjection = makeTaskProjection({ rootDir, eventStore: initialStore });
  try {
    assert.equal(initialProjection.catchUp?.().watermark, 10);
  } finally {
    initialProjection.close();
    await initialStore.drain();
  }

  // Step 2: Simulate upgrade to v(N+1): append 20 events (revisions 11..30) and create task.v(N+1).sqlite.
  appendEvents(rootDir, 11, 30);
  const expectedCut = readLedgerCutAndCount(rootDir);
  assert.equal(expectedCut.eventCount, 30);
  assert.equal(expectedCut.revision, 30);

  copyFileSync(vNPath, vNextPath);
  const vNextDb = new DatabaseSync(vNextPath);
  try {
    vNextDb
      .prepare("UPDATE projection_meta SET schema_version=?, watermark=30, scanned_revision=30 WHERE singleton=1")
      .run(taskProjectionSchemaVersion + 1);
  } finally {
    vNextDb.close();
  }

  // Step 3: Roll back to vN binary while v(N+1) projection coexists on disk.
  const ledgerStore = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
  try {
    assert.equal(ledgerStore.revision(), 30);
  } finally {
    ledgerStore.close();
  }

  const rollbackStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
    rollbackProjection = makeTaskProjection({ rootDir, eventStore: rollbackStore });
  try {
    assert.equal(rollbackProjection.path, vNPath);
    const caught = rollbackProjection.catchUp?.();
    assert.equal(caught?.watermark, 30);
    assert.equal(caught?.metrics.reducedItems, 20, "vN must incrementally catch up only the 20 new L1 events");
  } finally {
    rollbackProjection.close();
    await rollbackStore.drain();
  }

  // Verify v(N+1) was preserved untouched and L1 cut & event count are 100% invariant.
  assert.equal(existsSync(vNextPath), true, "v(N+1) projection must stay intact for re-upgrade or inspection");
  const vNextAfter = new DatabaseSync(vNextPath, { readOnly: true });
  try {
    const schemaRow = vNextAfter.prepare("SELECT schema_version FROM projection_meta WHERE singleton=1").get() as {
      readonly schema_version: number;
    };
    assert.equal(Number(schemaRow.schema_version), taskProjectionSchemaVersion + 1);
  } finally {
    vNextAfter.close();
  }
  const actualCut = readLedgerCutAndCount(rootDir);
  assert.deepEqual(actualCut, expectedCut, "L1 event count and canonicalLedgerCut must remain 100% unchanged");
});

test("negative control: coexisting v(N+1) projection still fails closed if L1 ledger lost events", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-rollback-truncated-l1-"));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
  appendEvents(rootDir, 1, 5);

  const ledgerPath = sqliteLedgerPath(rootDir, 3),
    savedRev5Ledger = path.join(rootDir, "rev5-ledger.sqlite");
  copyFileSync(ledgerPath, savedRev5Ledger);

  const vNPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion),
    vNextPath = sqliteProjectionPath(rootDir, taskProjectionSchemaVersion + 1),
    store = makeTaskEventStore({ repoId, rootDir, mutable: false }),
    projection = makeTaskProjection({ rootDir, eventStore: store });
  try {
    assert.equal(projection.catchUp?.().watermark, 5);
  } finally {
    projection.close();
    await store.drain();
  }

  // v(N+1) recorded coverage through revision 12, but L1 is truncated back to revision 5.
  copyFileSync(vNPath, vNextPath);
  const vNextDb = new DatabaseSync(vNextPath);
  try {
    vNextDb
      .prepare("UPDATE projection_meta SET schema_version=?, watermark=12, scanned_revision=12 WHERE singleton=1")
      .run(taskProjectionSchemaVersion + 1);
  } finally {
    vNextDb.close();
  }
  for (const sidecar of [`${ledgerPath}-wal`, `${ledgerPath}-shm`]) if (existsSync(sidecar)) unlinkSync(sidecar);
  copyFileSync(savedRev5Ledger, ledgerPath);

  assert.throws(
    () => openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "invalid_store" &&
      /revisions 6-12 are not continuously readable/u.test(error.message),
    "v(N+1) sibling proving missing L1 revisions must still fail closed with invalid_store",
  );
});

test("versioned projection retention preserves N, N-1, >N, and legacy while safely pruning unlocked <=N-2", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-versioned-projection-retention-"));
  t.after(() => removeTempRepository(rootDir));
  initRepo(rootDir);
  activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
  appendEvents(rootDir, 1, 3);

  const vN = taskProjectionSchemaVersion,
    vNPath = sqliteProjectionPath(rootDir, vN),
    vPrevPath = sqliteProjectionPath(rootDir, vN - 1),
    vNextPath = sqliteProjectionPath(rootDir, vN + 1),
    vOldFreePath = sqliteProjectionPath(rootDir, vN - 2),
    vOldHeldPath = sqliteProjectionPath(rootDir, vN - 3),
    legacyPath = legacySqliteProjectionPath(rootDir);

  const store = makeTaskEventStore({ repoId, rootDir, mutable: false }),
    projection = makeTaskProjection({ rootDir, eventStore: store });
  try {
    assert.equal(projection.catchUp?.().watermark, 3);
  } finally {
    projection.close();
    await store.drain();
  }

  for (const target of [vPrevPath, vNextPath, vOldFreePath, vOldHeldPath, legacyPath]) {
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(vNPath, target);
  }

  // Open an in-process read-only session cache on v(N-3) to simulate an active reader handle.
  withQueryOnlyDatabaseSession(
    vOldHeldPath,
    () => null,
    (db) => {
      db.prepare("SELECT 1").get();
    },
  );

  const firstPrune = pruneObsoleteVersionedProjections(vNPath);
  assert.deepEqual(firstPrune, [vOldFreePath]);
  assert.equal(existsSync(vOldFreePath), false, "unlocked <= N-2 projection must be pruned");
  assert.equal(existsSync(vOldHeldPath), true, "projection with open handle must be skipped without EBUSY/EPERM");
  assert.equal(existsSync(vNPath), true, "current version N must be retained");
  assert.equal(existsSync(vPrevPath), true, "previous version N-1 must be retained");
  assert.equal(existsSync(vNextPath), true, "future version N+1 must be retained");
  assert.equal(existsSync(legacyPath), true, "legacy task.sqlite must be retained");

  // Once the handle is closed, pruning safely reclaims v(N-3).
  closeQueryOnlyReader(vOldHeldPath);
  const secondPrune = pruneObsoleteVersionedProjections(vNPath);
  assert.deepEqual(secondPrune, [vOldHeldPath]);
  assert.equal(existsSync(vOldHeldPath), false);
});
