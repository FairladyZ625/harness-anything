// Consolidated test case bodies from packages/storage/test/store/generation-three-open-guard.integration.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext } from "node:test";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { taskProjectionSchemaVersion } from "../../src/projection/projection-schema.ts";
import {
  defaultLifecycleTaskProjectionPath,
  makeTaskProjection,
} from "../../src/projection/rebuildable-task-projection.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import {
  activateEmptyCanonicalGeneration,
  openSqliteEventStore,
  resolveActiveGeneration,
  type SqliteEventStore,
  sqliteLedgerPath,
} from "../../src/store/sqlite-event-store.ts";
import {
  type CanonicalEventV1,
  serializePersistedCanonicalEvent,
} from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { eventAt, git, initRepo } from "./task-event-store.fixtures.ts";
import { localRuntimeStateFileSystem as files } from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import {
  type GenerationThreeActivation,
  publishGenerationThreeActivation,
} from "../../src/store/generation-three-activation.ts";
import { execFileSync } from "node:child_process";
import { makeTaskEventReader } from "../../src/index.ts";
import { generationThreeUpgradeStatus } from "../../src/store/generation-three-selection.ts";
import { taskLifecycleWritePlan } from "@harness-anything/kernel/internal/domain/task-lifecycle-publication.ts";
import { compileEntityUpsert } from "@harness-anything/kernel/internal/domain/entity-event-compile.ts";
import { ownedContentForDeclarationEvent } from "@harness-anything/kernel/internal/domain/entity-event.ts";
import { readCertifiedGitFollower } from "../../src/store/task-event-store-factory.ts";
import { makeSqliteTaskEventStoreWithGitFollower as makeSqliteTaskEventStore } from "../../src/store/sqlite-git-outbox-publisher.ts";
import { legacyAgentCommand } from "./legacy-agent-declaration.fixture.ts";
import { withTempStoreAsync } from "./helpers.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createGenerationThreeOpenGuardCases() {
  let case0!: Wave15CaseFn;
  let case1!: Wave15CaseFn;
  let case2!: Wave15CaseFn;
  let case3!: Wave15CaseFn;
  let case4!: Wave15CaseFn;
  let case5!: Wave15CaseFn;
  let case6!: Wave15CaseFn;
  let case7!: Wave15CaseFn;
  let case8!: Wave15CaseFn;
  let case9!: Wave15CaseFn;
  let case10!: Wave15CaseFn;
  let case11!: Wave15CaseFn;
  let case12!: Wave15CaseFn;
  let case13!: Wave15CaseFn;
  let case14!: Wave15CaseFn;
  let case15!: Wave15CaseFn;
  let case16!: Wave15CaseFn;
  let case17!: Wave15CaseFn;
  const loop0: Array<{ title: string; fn: Wave15CaseFn }> = [];
  const loop1: Array<{ title: string; fn: Wave15CaseFn }> = [];
  const loop2: Array<{ title: string; fn: Wave15CaseFn }> = [];

  const repoId = "generation-three-open-guard",
    fence = { repoId, holder: "writer", epoch: 1 };

  case0 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-activation-lock-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const databasePath = sqliteLedgerPath(rootDir, 3),
      start = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
      holder = new Worker(
        `const { DatabaseSync } = require("node:sqlite");
       const { parentPort, workerData } = require("node:worker_threads");
       const db = new DatabaseSync(workerData.databasePath);
       db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
       parentPort.postMessage("locked");
       const start = new Int32Array(workerData.start);
       Atomics.wait(start, 0, 0);
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
       db.exec("COMMIT");
       db.close();`,
        { eval: true, workerData: { databasePath, start } },
      );
    try {
      await new Promise<void>((resolve, reject) => {
        holder.once("message", () => resolve());
        holder.once("error", reject);
        holder.once("exit", (code) => reject(new Error(`lock holder exited before admission: ${code}`)));
      });
      Atomics.store(new Int32Array(start), 0, 1);
      Atomics.notify(new Int32Array(start), 0);
      const reader = openSqliteEventStore({ repoId, databasePath, generation: 3, readOnly: true });
      try {
        assert.equal(reader.revision(), 0);
      } finally {
        reader.close();
      }
    } finally {
      await holder.terminate();
    }
  };

  case1 = (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-empty-canonical-ledger-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const databasePath = sqliteLedgerPath(rootDir, 3),
      walPath = `${databasePath}-wal`,
      store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 }),
      reader = new DatabaseSync(databasePath, { readOnly: true });
    let writerOpen = true,
      readerOpen = true;
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT revision FROM ledger_meta").get();
      const event = eventAt(1),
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
      const walBytes = statSync(walPath).size;
      assert.ok(walBytes > 0, "the accepted write must still have WAL pages before the incident shape is applied");
      const savedDatabasePath = path.join(rootDir, "saved-ledger.sqlite"),
        savedWalPath = `${savedDatabasePath}-wal`;
      copyFileSync(databasePath, savedDatabasePath);
      copyFileSync(walPath, savedWalPath);
      reader.close();
      readerOpen = false;
      store.close();
      writerOpen = false;
      copyFileSync(savedDatabasePath, databasePath);
      copyFileSync(savedWalPath, walPath);
      if (existsSync(`${databasePath}-shm`)) unlinkSync(`${databasePath}-shm`);
      writeFileSync(databasePath, Buffer.alloc(0));

      assert.throws(
        () => openSqliteEventStore({ repoId, rootInput: rootDir, readOnly: true }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_store",
      );
      assert.equal(statSync(walPath).size, walBytes, "read-only startup probes must preserve the only recoverable WAL");
      assert.throws(
        () => openSqliteEventStore({ repoId, rootInput: rootDir }),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_store",
      );
      assert.equal(statSync(databasePath).size, 0);
      assert.equal(statSync(walPath).size, walBytes, "refusing the attach must preserve the only recoverable WAL");
    } finally {
      if (writerOpen) store.close();
      if (readerOpen) reader.close();
    }
  };

  case2 = (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-schema-less-canonical-ledger-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const databasePath = sqliteLedgerPath(rootDir, 3),
      emptyPath = path.join(rootDir, "schema-less.sqlite"),
      emptyDatabase = new DatabaseSync(emptyPath);
    emptyDatabase.exec("CREATE TABLE temporary_table(value TEXT); DROP TABLE temporary_table; VACUUM");
    emptyDatabase.close();
    assert.equal(statSync(emptyPath).size, 4096);
    copyFileSync(emptyPath, databasePath);

    assert.throws(
      () => openSqliteEventStore({ repoId, rootInput: rootDir }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_store",
    );
    assert.equal(statSync(databasePath).size, 4096);
  };

  case3 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-stale-canonical-main-file-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const databasePath = sqliteLedgerPath(rootDir, 3),
      revisionZeroPath = path.join(rootDir, "revision-zero-ledger.sqlite");
    copyFileSync(databasePath, revisionZeroPath);

    const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
    try {
      const event = eventAt(1),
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
    } finally {
      store.close();
    }

    const projectionStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
      projection = makeTaskProjection({ rootDir, eventStore: projectionStore });
    try {
      projection.catchUp?.();
    } finally {
      projection.close();
      await projectionStore.drain();
    }
    const projectionMeta = new DatabaseSync(defaultLifecycleTaskProjectionPath(rootDir), {
      readOnly: true,
    });
    assert.equal(
      Number(
        projectionMeta.prepare("SELECT scanned_revision FROM projection_meta WHERE singleton=1").get()!
          .scanned_revision,
      ),
      1,
    );
    projectionMeta.close();

    for (const sidecar of [`${databasePath}-wal`, `${databasePath}-shm`]) if (existsSync(sidecar)) unlinkSync(sidecar);
    copyFileSync(revisionZeroPath, databasePath);
    assert.throws(
      () => openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "invalid_store" &&
        /projection cache through revision 1 cannot be discarded/u.test(error.message) &&
        /revisions 1-1 are not continuously readable/u.test(error.message),
      "the refusal must name the missing revision range so the operator knows what to restore",
    );
    assert.equal(statSync(databasePath).size, statSync(revisionZeroPath).size);
  };

  async function scannedProjectionAtHead(rootDir: string): Promise<string> {
    const databasePath = sqliteLedgerPath(rootDir, 3),
      revisionZeroPath = path.join(rootDir, "revision-zero-ledger.sqlite");
    copyFileSync(databasePath, revisionZeroPath);
    const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
    try {
      const event = eventAt(1),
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
    } finally {
      store.close();
    }
    const projectionStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
      projection = makeTaskProjection({ rootDir, eventStore: projectionStore });
    try {
      projection.catchUp?.();
    } finally {
      projection.close();
      await projectionStore.drain();
    }
    return revisionZeroPath;
  }

  function rewriteProjectionSchemaVersion(rootDir: string, schemaVersion: number): void {
    const projectionPath = defaultLifecycleTaskProjectionPath(rootDir),
      projectionMeta = new DatabaseSync(projectionPath);
    projectionMeta.prepare("UPDATE projection_meta SET schema_version=? WHERE singleton=1").run(schemaVersion);
    projectionMeta.close();
  }

  function restoreLedger(rootDir: string, savedLedgerPath: string): void {
    const databasePath = sqliteLedgerPath(rootDir, 3);
    for (const sidecar of [`${databasePath}-wal`, `${databasePath}-shm`]) if (existsSync(sidecar)) unlinkSync(sidecar);
    copyFileSync(savedLedgerPath, databasePath);
  }

  case4 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-future-projection-canonical-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const revisionZeroPath = await scannedProjectionAtHead(rootDir);
    rewriteProjectionSchemaVersion(rootDir, taskProjectionSchemaVersion + 1);
    restoreLedger(rootDir, revisionZeroPath);

    assert.throws(
      () => openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "kernel_schema_mismatch" &&
        /run a daemon build that understands/u.test(error.message),
      "a future-version cache names the daemon build instead of claiming the ledger lost history",
    );
  };

  case5 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-past-projection-canonical-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const revisionZeroPath = await scannedProjectionAtHead(rootDir);
    rewriteProjectionSchemaVersion(rootDir, taskProjectionSchemaVersion - 1);
    restoreLedger(rootDir, revisionZeroPath);

    assert.throws(
      () => openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "invalid_store" &&
        /revisions 1-1 are not continuously readable/u.test(error.message),
      "a rebuildable older cache must still be refused when the ledger cannot prove its history",
    );
  };

  case6 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-past-projection-caughtup-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    await scannedProjectionAtHead(rootDir);
    rewriteProjectionSchemaVersion(rootDir, taskProjectionSchemaVersion - 1);

    const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
    try {
      assert.equal(store.revision(), 1);
    } finally {
      store.close();
    }
  };

  case7 = async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-foreign-history-cache-")),
      altDir = mkdtempSync(path.join(tmpdir(), "ha-foreign-history-alt-"));
    t.after(() => {
      removeTempRepository(rootDir);
      removeTempRepository(altDir);
    });
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    await scannedProjectionAtHead(rootDir);
    // A restored snapshot can replace the ledger with another history that reached the same
    // revision; the cache keeps pinning the head digest it actually scanned.
    initRepo(altDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: altDir });
    const altStore = openSqliteEventStore({ repoId, rootInput: altDir, generation: 3 }),
      restored = eventAt(1);
    try {
      const rewritten = {
          ...restored,
          payload: {
            ...restored.payload,
            task: { ...restored.payload.task, title: "Task 00001 restored from a backup" },
          },
        },
        eventJson = serializePersistedCanonicalEvent(rewritten);
      altStore.appendCommand({
        fence,
        intent: { opId: rewritten.opId, intentDigest: `sha256:${sha256Text(eventJson)}`, summary: rewritten.type },
        events: [rewritten],
      });
    } finally {
      altStore.close();
    }
    restoreLedger(rootDir, sqliteLedgerPath(altDir, 3));

    const projectionPath = defaultLifecycleTaskProjectionPath(rootDir),
      ledger = new DatabaseSync(sqliteLedgerPath(rootDir, 3), { readOnly: true }),
      ledgerDigest = String(ledger.prepare("SELECT digest FROM event WHERE revision=1").get()!.digest);
    ledger.close();
    const pinned = new DatabaseSync(projectionPath, { readOnly: true }),
      scanned = pinned.prepare("SELECT scanned_revision, head_digest FROM projection_meta WHERE singleton=1").get() as {
        readonly scanned_revision: number;
        readonly head_digest: string;
      };
    pinned.close();
    assert.equal(scanned.scanned_revision, 1);
    assert.notEqual(scanned.head_digest, ledgerDigest, "the shape must be same revision with a different head digest");

    const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
    try {
      assert.equal(store.revision(), 1);
    } finally {
      store.close();
    }

    // The repair named by the mismatch error stays reachable: the projection module consumes the
    // mismatch and a rebuild re-pins the cache to the ledger that is actually in place.
    const projectionStore = makeTaskEventStore({ repoId, rootDir, mutable: false }),
      projection = makeTaskProjection({ rootDir, eventStore: projectionStore });
    try {
      assert.equal(projection.rebuild().watermark, 1);
    } finally {
      projection.close();
      await projectionStore.drain();
    }
    const realigned = new DatabaseSync(projectionPath, { readOnly: true }),
      rePinned = realigned.prepare("SELECT head_digest FROM projection_meta WHERE singleton=1").get() as {
        readonly head_digest: string;
      };
    realigned.close();
    assert.equal(rePinned.head_digest, ledgerDigest);
  };

  case8 = (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-unreadable-canonical-projection-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const databasePath = sqliteLedgerPath(rootDir, 3),
      projectionPath = path.join(rootDir, ".harness", "cache", "task.sqlite"),
      ledgerSize = statSync(databasePath).size;
    mkdirSync(path.dirname(projectionPath), { recursive: true });
    writeFileSync(projectionPath, "unreadable projection database\n");

    assert.throws(() => openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 }), Error);
    assert.equal(statSync(databasePath).size, ledgerSize, "the failed preflight must not mutate the canonical ledger");
  };

  case9 = (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-readonly-canonical-projection-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const projectionPath = path.join(rootDir, ".harness", "cache", "task.sqlite");
    mkdirSync(path.dirname(projectionPath), { recursive: true });
    writeFileSync(projectionPath, "unreadable projection database\n");

    const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3, readOnly: true });
    try {
      assert.equal(store.revision(), 0);
    } finally {
      store.close();
    }
  };

  case10 = (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-missing-canonical-ledger-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const databasePath = sqliteLedgerPath(rootDir, 3);
    unlinkSync(databasePath);

    assert.throws(
      () => openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_store",
    );
    assert.equal(existsSync(databasePath), false);
  };

  case11 = (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lost-canonical-ledger-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
    const databasePath = sqliteLedgerPath(rootDir, 3),
      activationPath = `${databasePath}.activation.json`,
      projectionPath = path.join(rootDir, ".harness", "cache", "task.sqlite");
    unlinkSync(databasePath);
    unlinkSync(activationPath);
    mkdirSync(path.dirname(projectionPath), { recursive: true });
    writeFileSync(projectionPath, "prior canonical projection\n");

    assert.throws(
      () => activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_store",
    );
    assert.equal(existsSync(databasePath), false);
  };

  for (const [shape, contents] of [
    ["zero-byte", null],
    ["schema-less 4096-byte", "CREATE TABLE temporary_table(value TEXT); DROP TABLE temporary_table; VACUUM"],
  ] as const) {
    loop0.push({
      title: `a brand-new repository initialises through a leftover ${shape} projection cache`,
      fn: (t) => {
        const rootDir = mkdtempSync(path.join(tmpdir(), "ha-empty-cache-bootstrap-"));
        t.after(() => removeTempRepository(rootDir));
        initRepo(rootDir);
        const projectionPath = path.join(rootDir, ".harness", "cache", "task.sqlite");
        mkdirSync(path.dirname(projectionPath), { recursive: true });
        if (contents === null) {
          writeFileSync(projectionPath, Buffer.alloc(0));
        } else {
          const cache = new DatabaseSync(projectionPath);
          cache.exec(contents);
          cache.close();
        }

        activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });

        assert.equal(existsSync(`${sqliteLedgerPath(rootDir, 3)}.activation.json`), true);
        const store = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 3 });
        try {
          assert.equal(store.revision(), 0);
        } finally {
          store.close();
        }
      },
    });
  }

  case12 = (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-scanned-cache-bootstrap-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    const projectionPath = path.join(rootDir, ".harness", "cache", "task.sqlite");
    mkdirSync(path.dirname(projectionPath), { recursive: true });
    const cache = new DatabaseSync(projectionPath);
    cache.exec(
      "CREATE TABLE projection_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), " +
        "watermark INTEGER NOT NULL); INSERT INTO projection_meta VALUES (1, 7)",
    );
    cache.close();

    assert.throws(
      () => activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "invalid_store" &&
        /Unsupported legacy generation|incomplete generation 3/u.test(error.message),
    );
    assert.equal(existsSync(sqliteLedgerPath(rootDir, 3)), false);
  };

  {
    // Consolidated from packages/storage/test/store/generation-three-activation.test.ts

    const certificate: GenerationThreeActivation = {
      schema: "generation-activation/v3",
      repoId: "certificate-fixture",
      generation: 3,
      sourceCut: { repoId: "certificate-fixture", generation: 2, revision: 4, headDigest: `sha256:${"a".repeat(64)}` },
      importedPrefixRevision: 4,
      acceptedCut: { repoId: "certificate-fixture", revision: 5, headDigest: `sha256:${"b".repeat(64)}` },
    };

    for (const interrupt of ["during-write", "before-link", "after-link", "after-directory-sync", "none"] as const) {
      loop1.push({
        title: `activation exposes complete bytes only, including interruption ${interrupt}`,
        fn: () => {
          const root = mkdtempSync(path.join(tmpdir(), "ha-gen3-certificate-"));
          const finalPath = `${sqliteLedgerPath(root, 3)}.activation.json`;
          mkdirSync(path.dirname(finalPath), { recursive: true });
          const create = files.createExclusiveText,
            link = files.linkExclusive,
            sync = files.syncDirectory;
          const seen: string[] = [];
          try {
            files.createExclusiveText = (file, bytes, sync) => {
              if (interrupt === "during-write") {
                create(file, bytes.slice(0, Math.floor(bytes.length / 2)), sync);
                seen.push("during-write");
                throw new Error("injected-during-write");
              }
              return create(file, bytes, sync);
            };
            files.linkExclusive = (temporary, final) => {
              assert.equal(path.dirname(temporary), path.dirname(final));
              assert.equal(existsSync(final), false);
              assert.deepEqual(JSON.parse(readFileSync(temporary, "utf8")), certificate);
              seen.push("before-link");
              if (interrupt === "before-link") throw new Error("injected-before-link");
              link(temporary, final);
              assert.deepEqual(JSON.parse(readFileSync(final, "utf8")), certificate);
              seen.push("after-link");
              if (interrupt === "after-link") throw new Error("injected-after-link");
            };
            files.syncDirectory = (directory) => {
              sync(directory);
              seen.push("after-directory-sync");
              if (interrupt === "after-directory-sync") throw new Error("injected-after-directory-sync");
            };
            if (interrupt === "none") publishGenerationThreeActivation(root, certificate);
            else
              assert.throws(
                () => publishGenerationThreeActivation(root, certificate),
                new RegExp(`injected-${interrupt}`),
              );
            assert.equal(existsSync(finalPath), !["during-write", "before-link"].includes(interrupt));
            if (existsSync(finalPath)) assert.deepEqual(JSON.parse(readFileSync(finalPath, "utf8")), certificate);
            assert.deepEqual(
              seen,
              interrupt === "during-write"
                ? ["during-write"]
                : ["before-link", "after-link", "after-directory-sync"].slice(
                    0,
                    interrupt === "before-link" ? 1 : interrupt === "after-link" ? 2 : 3,
                  ),
            );
            files.createExclusiveText = create;
            files.linkExclusive = link;
            files.syncDirectory = sync;
            if (["during-write", "before-link"].includes(interrupt))
              publishGenerationThreeActivation(root, certificate);
            assert.throws(() => publishGenerationThreeActivation(root, { ...certificate, repoId: "different" }), {
              code: "EEXIST",
            });
            assert.deepEqual(JSON.parse(readFileSync(finalPath, "utf8")), certificate);
          } finally {
            files.createExclusiveText = create;
            files.linkExclusive = link;
            files.syncDirectory = sync;
            removeTempRepository(root);
          }
        },
      });
    }
  }

  {
    // Consolidated from packages/storage/test/store/native-generation-init.integration.test.ts

    const repoId = "native-generation-init";

    case13 = async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-native-generation-"));
      initRepo(rootDir);
      assert.equal(generationThreeUpgradeStatus({ rootInput: rootDir, repoId }), "empty");
      const store = makeTaskEventStore({ repoId, rootDir, activationPreflight: activateEmptyCanonicalGeneration });
      try {
        assert.equal(generationThreeUpgradeStatus({ rootInput: rootDir, repoId }), "active");
        assert.equal(resolveActiveGeneration({ rootInput: rootDir, repoId }), 3);
        assert.equal(store.ledgerMetadata().generation, 3);
        assert.equal(existsSync(sqliteLedgerPath(rootDir, 1)), false);
        assert.equal(existsSync(sqliteLedgerPath(rootDir, 3)), true);
        assert.equal(existsSync(`${sqliteLedgerPath(rootDir, 3)}.activation.json`), true);
        store.append({ event: eventAt(1), plan: taskLifecycleWritePlan(eventAt(1)), blobs: [] });
        assert.equal(store.read().revision, 1);
        assert.equal(store.canonicalRef, "sqlite:generation-3");
        await store.drain();
        const reader = makeTaskEventReader({ repoId, rootDir });
        try {
          assert.equal(reader.ledgerMetadata().generation, 3);
          assert.equal(reader.read().revision, 1);
        } finally {
          await reader.drain();
        }
      } finally {
        removeTempRepository(rootDir);
      }
    };

    case14 = () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-native-generation-"));
      initRepo(rootDir);
      const legacy = openSqliteEventStore({ repoId, rootInput: rootDir, generation: 1 });
      legacy.close();
      try {
        assert.equal(generationThreeUpgradeStatus({ rootInput: rootDir, repoId }), "incomplete");
        assert.throws(
          () => resolveActiveGeneration({ rootInput: rootDir, repoId }),
          /Unsupported legacy generation|incomplete generation 3/u,
        );
        assert.throws(
          () => activateEmptyCanonicalGeneration({ rootInput: rootDir, repoId }),
          /Unsupported legacy generation|incomplete generation 3/u,
        );
        assert.equal(existsSync(sqliteLedgerPath(rootDir, 3)), false);
        assert.equal(existsSync(sqliteLedgerPath(rootDir, 1)), true);
      } finally {
        removeTempRepository(rootDir);
      }
    };

    for (const previousGeneration of [1, 2]) {
      loop2.push({
        title: `restart republishes generation ${previousGeneration} follower at the same revision and exposes same-generation corruption`,
        fn: async () => {
          const rootDir = mkdtempSync(path.join(tmpdir(), "ha-gen3-follower-"));
          initRepo(rootDir);
          const initial = makeTaskEventStore({ repoId, rootDir });
          try {
            initial.append({ event: eventAt(1), plan: taskLifecycleWritePlan(eventAt(1)), blobs: [] });
            await initial.drain();
            assert.throws(() => makeTaskEventStore({ repoId, rootDir, generation: 2 }), /require generation 3/);
            assert.throws(() => makeTaskEventReader({ repoId, rootDir, generation: 1 }), /require generation 3/);
            const manifestPath = path.join(rootDir, "harness/events/segments/manifest.json");
            const prior = JSON.parse(readFileSync(manifestPath, "utf8"));
            writeFileSync(manifestPath, `${JSON.stringify({ ...prior, generation: previousGeneration })}\n`);
            execFileSync("git", ["-C", rootDir, "add", "harness/events/segments/manifest.json"]);
            execFileSync("git", ["-C", rootDir, "commit", "-qm", "old follower fixture"]);
            const restarted = makeTaskEventStore({ repoId, rootDir });
            try {
              assert.equal(restarted.materialize().status, "visible");
              assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).generation, 3);
              assert.equal(restarted.read().revision, 1);
            } finally {
              await restarted.drain();
            }
            const damaged = JSON.parse(readFileSync(manifestPath, "utf8"));
            damaged.cut.headDigest = `sha256:${"f".repeat(64)}`;
            writeFileSync(manifestPath, `${JSON.stringify(damaged)}\n`);
            const corrupt = makeTaskEventStore({ repoId, rootDir });
            try {
              assert.throws(() => corrupt.materialize(), /Git follower manifest cut differs from SQLite/);
              assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).cut.headDigest, damaged.cut.headDigest);
            } finally {
              await corrupt.drain();
            }
          } finally {
            await initial.drain();
            removeTempRepository(rootDir);
          }
        },
      });
    }
  }

  {
    // Consolidated from packages/storage/test/store/legacy-entity-declaration-follower.integration.test.ts

    const repoId = "legacy-entity-declaration",
      fence = { repoId, holder: "legacy-import", epoch: 1 } as const;

    function agentUpsert() {
      return compileEntityUpsert({
        eventId: "event-legacy-agent",
        opId: "op-legacy-agent",
        workspaceRevision: 1,
        actor: { principal: { personId: "person_synthetic" }, executor: null },
        source: "local",
        occurredAt: "2026-09-10T00:00:00.000Z",
        entityKind: "agent",
        entity: {
          schema: "agent-declaration/v1",
          id: "synthetic-worker",
          name: "Synthetic Worker",
          instructions: "Synthetic fixture agent.",
          runtimes: [{ type: "claude" }],
        },
      });
    }

    case15 = async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-legacy-entity-")),
        databasePath = sqliteLedgerPath(rootDir, 1),
        current = agentUpsert(),
        blob = current.blobs[0]!,
        // The shape an agent declaration was accepted with before the owned-content manifest existed: the payload
        // states its declaration claim and nothing else. `validateClaim` still admits that shape when parsing
        // history, so a ledger holding one has to stay readable — materializing it is how the repository opens.
        { ownedContent, ...legacyPayload } = current.event.payload,
        legacyEvent = { ...current.event, payload: legacyPayload } as unknown as CanonicalEventV1;
      t.after(() => removeTempRepository(rootDir));
      initRepo(rootDir);
      // The recovered manifest is the one the writer of that same claim recorded, not a fresh reading of today's
      // registry: a derived manifest that differed here would be describing a different event.
      assert.deepEqual(ownedContentForDeclarationEvent(legacyEvent as never), ownedContent);
      const imported = openSqliteEventStore({ repoId, generation: 1, databasePath });
      imported.claimWriter(fence);
      imported.appendCommand({
        fence,
        intent: { opId: legacyEvent.opId, intentDigest: `sha256:${"a".repeat(64)}`, summary: legacyEvent.type },
        events: [legacyEvent],
        blobs: [blob],
      });
      imported.close();

      const store = makeSqliteTaskEventStore({ repoId, rootDir, generation: 1 });
      try {
        await store.settlePendingMaterialization?.("legacy entity declaration");
        assert.equal(store.followerStatus().git.status, "verified");
        assert.equal(store.followerStatus().worktree.status, "verified");
      } finally {
        await store.drain();
      }
      const reader = openSqliteEventStore({ repoId, generation: 1, databasePath, readOnly: true });
      try {
        const follower = readCertifiedGitFollower({ rootInput: rootDir, repoId, store: reader });
        assert.equal(follower.cut.revision, 1);
        assert.deepEqual(
          follower.documents.map(({ path: target }) => target),
          ["agents/synthetic-worker.json"],
        );
      } finally {
        reader.close();
      }
      assert.equal(readFileSync(path.join(rootDir, "harness/agents/synthetic-worker.json"), "utf8"), String(blob.body));
      assert.equal(git(rootDir, "status", "--short", "--untracked-files=all", "--", "harness"), "");
    };
  }

  {
    // Consolidated from packages/storage/test/store/legacy-shape-agent-declaration-window.integration.test.ts

    const repoId = "legacy-agent-window",
      fence = { repoId, holder: "legacy-window-fixture", epoch: 1 } as const,
      actor = { principal: { personId: "person_synthetic" }, executor: null } as const;

    /** Current-shape declarations ride the ordinary compile path; the raw command append below only
     * keeps one writer fence for the whole ledger, exactly like the production single writer. */
    function appendCurrentShapeAgent(writer: SqliteEventStore, input: Parameters<typeof compileEntityUpsert>[0]): void {
      const bundle = compileEntityUpsert(input);
      writer.appendCommand({
        fence,
        intent: { opId: input.opId, intentDigest: `sha256:${"b".repeat(64)}`, summary: bundle.event.type },
        events: [bundle.event as unknown as CanonicalEventV1],
        blobs: [...bundle.blobs],
      });
    }

    function openWindowLedger(rootDir: string, legacyWorker: boolean): SqliteEventStore {
      activateEmptyCanonicalGeneration({ repoId, rootInput: rootDir });
      const writer = openSqliteEventStore({ repoId, rootInput: rootDir });
      writer.claimWriter(fence);
      if (legacyWorker) writer.appendCommand({ fence, ...legacyAgentCommand("op-legacy-agent", "legacy-worker", 1) });
      return writer;
    }

    case16 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const writer = openWindowLedger(rootDir, true);
        appendCurrentShapeAgent(writer, {
          eventId: "event-current-sibling",
          opId: "op-current-sibling",
          workspaceRevision: 2,
          actor,
          source: "local",
          occurredAt: "2026-09-18T00:10:00.000Z",
          entityKind: "agent",
          entity: {
            schema: "agent-declaration/v1",
            id: "current-sibling",
            name: "Current Sibling",
            instructions: "Current-shape fixture agent.",
            runtimes: [{ type: "claude" }],
          },
        });
        writer.close();
        const eventStore = makeTaskEventStore({ repoId, rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore });
        // The window assertion: opening the ledger (projection catch-up over the full log) must not
        // throw on the legacy declaration; that row degrades, the sibling stays current.
        projection.catchUp?.();
        const rows = projection.listEntities("agent");
        assert.equal(rows.length, 2);
        assert.equal(rows.find((row) => row.id === "legacy-worker")?.freshness, "unknown");
        const current = rows.find((row) => row.id === "current-sibling");
        assert.equal(current?.freshness, "current");
        assert.deepEqual((current?.value as { readonly runtimes: readonly unknown[] }).runtimes, [{ type: "claude" }]);
        projection.close();
        await eventStore.drain();
      });
    };

    case17 = async () => {
      await withTempStoreAsync(async (rootDir) => {
        initRepo(rootDir);
        const writer = openWindowLedger(rootDir, true);
        writer.close();
        const eventStore = makeTaskEventStore({ repoId, rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore });
        projection.catchUp?.();
        const reinstall = openWindowLedger(rootDir, false);
        appendCurrentShapeAgent(reinstall, {
          eventId: "event-legacy-agent-reinstall",
          opId: "op-legacy-agent-reinstall",
          workspaceRevision: 2,
          actor,
          source: "local",
          occurredAt: "2026-09-18T00:20:00.000Z",
          entityKind: "agent",
          entity: {
            schema: "agent-declaration/v1",
            id: "legacy-worker",
            name: "Legacy Worker",
            instructions: "Legacy fixture agent, rewritten to the current shape.",
            runtimes: [
              { type: "zcode", model: "GLM-5.3" },
              { type: "claude", model: "GLM-5.3[1m]" },
            ],
          },
        });
        reinstall.close();
        projection.catchUp?.();
        const row = projection.getEntity("agent", "legacy-worker");
        assert.equal(row?.freshness, "current");
        assert.deepEqual((row?.value as { readonly runtimes: readonly unknown[] }).runtimes, [
          { type: "zcode", model: "GLM-5.3" },
          { type: "claude", model: "GLM-5.3[1m]" },
        ]);
        projection.close();
        await eventStore.drain();
      });
    };
  }

  return {
    case0,
    case1,
    case2,
    case3,
    case4,
    case5,
    case6,
    case7,
    case8,
    case9,
    case10,
    case11,
    case12,
    case13,
    case14,
    case15,
    case16,
    case17,
    loop0,
    loop1,
    loop2,
  };
}
