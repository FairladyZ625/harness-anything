// Consolidated test case bodies from packages/storage/test/store/ledger-backup.integration.test.ts (Wave 15).
// Zero test()/describe() calls live here; 100% of registrations stay in the host test file.
import type { TestContext, TestOptions } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import {
  createLedgerBackup,
  drillLedgerBackup,
  type LedgerBackupCapture,
  readOfflineLedgerEvents,
  readVerifiedLedgerBackup,
  restoreLedgerBackup,
  stageLedgerBackup,
} from "../../src/store/ledger-backup.ts";
import {
  activateEmptyCanonicalGeneration,
  openSqliteEventStore,
  sqliteLedgerPath,
} from "../../src/store/sqlite-event-store.ts";
import {
  localContentObjectFileSystem,
  localLedgerBackupFileSystem,
  localRuntimeStateFileSystem,
} from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import { objectPath } from "../../src/store/content-objects.ts";
import { sha256Bytes, sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { event, flatLedgerFixture } from "./task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { configureLedgerMaintenance, installLedgerCommitGuard } from "../../src/index.ts";
import { withTempStore } from "./helpers.ts";

type Wave15CaseFn = (t: TestContext) => void | Promise<void>;

export function createLedgerBackupCases() {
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
  let case18!: Wave15CaseFn;
  let case19!: Wave15CaseFn;
  let case20!: Wave15CaseFn;
  let case21!: Wave15CaseFn;
  let case22!: Wave15CaseFn;
  let case23!: Wave15CaseFn;
  let meta0!: TestOptions;

  case0 = (t) => {
    const root = fixture("bounded-read"),
      backupDir = path.join(root, "backup"),
      large = path.join(root, "harness", "large.bin"),
      // Inject Node's whole-file read limit without allocating a 2 GiB CI fixture.
      limit = 256 * 1024,
      body = Buffer.alloc(limit * 5 + 17, 0xa5),
      originalRead = localLedgerBackupFileSystem.read;
    try {
      writeFileSync(large, body);
      writeFileSync(path.join(root, "harness", "empty.bin"), "");
      t.mock.method(localLedgerBackupFileSystem, "read", (file: string, ...args: unknown[]) => {
        if (statSync(file).size > limit)
          throw Object.assign(new Error("file exceeds whole-file read limit"), { code: "ERR_FS_FILE_TOO_LARGE" });
        return Reflect.apply(originalRead, localLedgerBackupFileSystem, [file, ...args]);
      });
      const manifest = createLedgerBackup({ generation: 3, rootInput: root, backupDir }),
        entry = manifest.files.find(({ path: file }) => file === "harness/large.bin")!;
      assert.equal(entry.size, body.byteLength);
      assert.equal(entry.backupSha256, `sha256:${sha256Bytes(body)}`);
      assert.equal(
        manifest.files.find(({ path: file }) => file === "harness/empty.bin")!.backupSha256,
        `sha256:${sha256Bytes(Buffer.alloc(0))}`,
      );
      assert.deepEqual(readVerifiedLedgerBackup(backupDir), manifest);
      const restored = restoreLedgerBackup({ backupDir, destinationRoot: path.join(root, "restored") }),
        drilled = drillLedgerBackup({ backupDir, shadowParent: path.join(root, "shadows") });
      for (const destination of [restored.restoredRoot, drilled.shadowRoot])
        assert.deepEqual(readFileSync(path.join(destination, "harness/large.bin")), body);
    } finally {
      t.mock.restoreAll();
      removeTempRepository(root);
    }
  };

  case1 = (t) => {
    const root = fixture("failed-backup"),
      backupDir = path.join(root, "backup"),
      failure = new Error("injected backup failure");
    try {
      for (const phase of ["capture", "manifest"]) {
        if (phase === "manifest")
          t.mock.method(localLedgerBackupFileSystem, "write", () => {
            throw failure;
          });
        assert.throws(
          () =>
            createLedgerBackup({
              generation: 3,
              rootInput: root,
              backupDir,
              onSnapshotCaptured: () => {
                if (phase === "capture") throw failure;
              },
            }),
          (error) => error === failure,
        );
        assert.equal(existsSync(backupDir), false);
        assert.equal(readOfflineLedgerEvents({ generation: 3, rootInput: root }).length, 1);
        assert.throws(() => restoreLedgerBackup({ backupDir, destinationRoot: path.join(root, "restored") }), {
          code: "ENOENT",
        });
        t.mock.restoreAll();
      }
    } finally {
      t.mock.restoreAll();
      removeTempRepository(root);
    }
  };

  case2 = () => {
    const root = fixture("gen3"),
      legacyRoot = legacyFixture("legacy"),
      backupDir = path.join(os.tmpdir(), `ha-backup-${process.pid}-${Date.now()}`),
      interruptedDir = `${backupDir}-interrupted`;
    try {
      writeFileSync(interruptedDir, "partial backup");
      assert.throws(
        () => createLedgerBackup({ generation: 3, rootInput: root, backupDir: interruptedDir }),
        /must not already exist/u,
      );
      assert.throws(
        () => createLedgerBackup({ generation: 1, rootInput: legacyRoot, backupDir: `${backupDir}-legacy` }),
        /Unsupported legacy generation 1 without SQLite ledger/u,
      );
      assert.throws(
        () => readOfflineLedgerEvents({ generation: 1, rootInput: legacyRoot }),
        /Unsupported legacy generation 1 without SQLite ledger/u,
      );
      const manifest = createLedgerBackup({
        generation: 3,
        rootInput: root,
        backupDir,
        now: new Date("2026-09-06T00:00:00Z"),
      });
      assert.deepEqual(manifest.accepted, { revision: 1, opIds: 1 });
      assert.equal(manifest.sqlite.present, true);
      const ledgerEntry = manifest.files.find(({ path: file }) => file.endsWith("ledger.sqlite"))!;
      assert.ok(ledgerEntry);
      assert.equal(readOfflineLedgerEvents({ generation: 3, rootInput: root }).length, 1);
      const drilled = drillLedgerBackup({ backupDir, shadowParent: path.join(root, "shadow") });
      assert.equal(readOfflineLedgerEvents({ generation: 3, rootInput: drilled.shadowRoot }).length, 1);
      writeFileSync(path.join(backupDir, "payload", ledgerEntry.path), "corrupt");
      assert.throws(() => drillLedgerBackup({ backupDir, shadowParent: path.join(root, "shadow") }), /digest differs/u);
    } finally {
      removeTempRepository(root);
      removeTempRepository(legacyRoot);
      removeTempRepository(backupDir);
      removeTempRepository(interruptedDir);
    }
  };

  case3 = () => {
    const root = fixture("scope"),
      authoredRoot = path.join(root, "harness"),
      backupDir = path.join(os.tmpdir(), `ha-backup-scope-${process.pid}-${Date.now()}`),
      context = path.join(authoredRoot, "context"),
      nested = path.join(context, "nested"),
      ignored = path.join(authoredRoot, ".claude", "settings.json"),
      wal = path.join(root, ".harness", "wal", "accepted.json");
    try {
      mkdirSync(context, { recursive: true });
      writeFileSync(path.join(context, "tracked.md"), "tracked content\n");
      mkdirSync(nested, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: nested });
      execFileSync("git", ["config", "user.name", "Store Test"], { cwd: nested });
      execFileSync("git", ["config", "user.email", "store@example.invalid"], { cwd: nested });
      writeFileSync(path.join(nested, "note.md"), "tool state\n");
      execFileSync("git", ["add", "note.md"], { cwd: nested });
      execFileSync("git", ["commit", "-qm", "nested"], { cwd: nested });
      writeFileSync(path.join(authoredRoot, ".gitignore"), ".claude/\n");
      execFileSync("git", ["add", ".gitignore", "context"], { cwd: authoredRoot });
      execFileSync("git", ["commit", "-qm", "tracked scope"], { cwd: authoredRoot });
      writeFileSync(path.join(context, "untracked.md"), "untracked note\n");
      mkdirSync(path.dirname(ignored), { recursive: true });
      writeFileSync(ignored, "ignored tool state\n");
      mkdirSync(path.dirname(wal), { recursive: true });
      writeFileSync(wal, "explicit source\n");
      execFileSync("git", ["worktree", "add", "--quiet", "--detach", path.join(root, "retained"), "HEAD"], {
        cwd: authoredRoot,
      });
      execFileSync("git", ["worktree", "prune", "--expire", "now"], { cwd: authoredRoot });
      const manifest = createLedgerBackup({ generation: 3, rootInput: root, backupDir }),
        entries = new Set(manifest.files.map((file) => file.path));
      assert.equal(entries.has("harness/context/tracked.md"), true);
      assert.equal(entries.has("harness/context/untracked.md"), true);
      assert.equal(
        readFileSync(path.join(backupDir, "payload/harness/context/untracked.md"), "utf8"),
        "untracked note\n",
      );
      assert.equal(entries.has("harness/.claude/settings.json"), false);
      assert.equal(entries.has("harness/.git/refs/ha/canonical"), true);
      assert.equal(entries.has("harness/.git/worktrees/retained/HEAD"), true);
      assert.equal(entries.has(".harness/wal/accepted.json"), true);
      assert.equal(
        [...entries].some((file) => file.startsWith("harness/context/nested/")),
        false,
      );
    } finally {
      removeTempRepository(root);
      removeTempRepository(backupDir);
    }
  };

  meta0 = { skip: process.platform === "win32" ? "symbolic links need privileges on Windows" : false };
  case4 = () => {
    const root = fixture("legacy"),
      external = mkdtempSync(path.join(os.tmpdir(), "ha-backup-external-")),
      backupDir = path.join(os.tmpdir(), `ha-backup-symlink-${process.pid}-${Date.now()}`),
      linked = path.join(root, "harness", "context", "linked-external"),
      dangling = path.join(root, "harness", "context", "dangling");
    try {
      mkdirSync(path.join(root, "harness", "context"), { recursive: true });
      writeFileSync(path.join(external, "secret.md"), "outside the ledger\n");
      symlinkSync(external, linked);
      symlinkSync(path.join("..", "missing-target"), dangling);
      execFileSync("git", ["add", "context"], { cwd: path.join(root, "harness") });
      execFileSync("git", ["commit", "-qm", "tracked links"], { cwd: path.join(root, "harness") });
      const manifest = createLedgerBackup({ generation: 3, rootInput: root, backupDir }),
        entries = new Map(manifest.files.map((file) => [file.path, file]));
      for (const [relative, target] of [
        ["harness/context/linked-external", external],
        ["harness/context/dangling", path.join("..", "missing-target")],
      ] as const) {
        const entry = entries.get(relative)!;
        assert.equal(entry.method, "symlink");
        assert.equal(entry.size, Buffer.byteLength(target));
        assert.equal(entry.backupSha256, `sha256:${sha256Bytes(Buffer.from(target))}`);
      }
      assert.equal(
        manifest.files.some(({ path: file }) => file.includes("secret.md")),
        false,
      );
      const drilled = drillLedgerBackup({ backupDir, shadowParent: path.join(root, "shadow") });
      assert.equal(lstatSync(path.join(drilled.shadowRoot, "harness/context/linked-external")).isSymbolicLink(), true);
      assert.equal(lstatSync(path.join(drilled.shadowRoot, "harness/context/dangling")).isSymbolicLink(), true);
    } finally {
      removeTempRepository(root);
      removeTempRepository(backupDir);
      removeTempRepository(external);
    }
  };

  case5 = () => {
    const root = gen3EmptyFixture("sqlite"),
      databasePath = sqliteLedgerPath(root, 3),
      backupDir = path.join(os.tmpdir(), `ha-backup-sqlite-${process.pid}-${Date.now()}`);
    activateEmptyCanonicalGeneration({ repoId: "backup-test", rootInput: root });
    const store = openSqliteEventStore({ repoId: "backup-test", rootInput: root, generation: 3 });
    try {
      execFileSync("git", ["update-ref", "-d", "refs/ha/canonical"], { cwd: path.join(root, "harness") });
      store.appendCommand({
        fence: { repoId: "backup-test", holder: "test", epoch: 1 },
        intent: { opId: event.opId, intentDigest: `sha256:${sha256Text(JSON.stringify(event))}`, summary: event.type },
        events: [event],
      });
      store.close();
      const beforeStore = openSqliteEventStore({ databasePath, generation: 3, readOnly: true });
      let before: ReturnType<typeof beforeStore.readCommandOutcome>;
      try {
        before = beforeStore.readCommandOutcome(event.opId);
      } finally {
        beforeStore.close();
      }
      createLedgerBackup({ generation: 3, rootInput: root, backupDir });
      rmSync(databasePath, { force: true });
      const drilled = drillLedgerBackup({ backupDir, shadowParent: path.join(root, "shadow") }),
        restoredPath = path.join(drilled.shadowRoot, path.relative(root, databasePath)),
        restored = openSqliteEventStore({ databasePath: restoredPath, generation: 3, readOnly: true });
      try {
        assert.deepEqual(restored.readCommandOutcome(event.opId), before);
      } finally {
        restored.close();
      }
      const backupDatabasePath = path.join(backupDir, "payload", path.relative(root, databasePath)),
        db = new DatabaseSync(backupDatabasePath);
      try {
        db.prepare("UPDATE ledger_meta SET generation=2 WHERE singleton=1").run();
      } finally {
        db.close();
      }
      const manifestPath = path.join(backupDir, "manifest.json"),
        manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          files: { path: string; size: number; backupSha256: string }[];
        },
        entry = manifest.files.find(({ path: file }) => file.endsWith("ledger.sqlite"))!;
      entry.size = statSync(backupDatabasePath).size;
      entry.backupSha256 = `sha256:${sha256Bytes(readFileSync(backupDatabasePath))}`;
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      assert.throws(
        () => drillLedgerBackup({ backupDir, shadowParent: path.join(root, "wrong") }),
        /generation metadata differs/u,
      );
    } finally {
      removeTempRepository(root);
      removeTempRepository(backupDir);
    }
  };

  case6 = (t) => {
    const generation = 3,
      root = gen3EmptyFixture("claims-3"),
      backupDir = path.join(root, "backup"),
      body = "accepted plan\n",
      sha256 = sha256Text(body),
      claim = {
        path: "tasks/task-1/task_plan.md",
        sha256,
        size: Buffer.byteLength(body),
        mediaType: "text/markdown",
        policyId: "markdown-body-replaceable/v1",
      } as const,
      claimedEvent = { ...event, payload: { ...event.payload, documentClaims: [claim] } };
    activateEmptyCanonicalGeneration({ repoId: "backup-test", rootInput: root });
    const store = openSqliteEventStore({ repoId: "backup-test", rootInput: root, generation }),
      object = objectPath(path.join(path.dirname(store.databasePath), "objects/sha256"), sha256);
    try {
      store.appendCommand({
        fence: { repoId: "backup-test", holder: "test", epoch: 1 },
        intent: {
          opId: event.opId,
          intentDigest: `sha256:${sha256Text(JSON.stringify(claimedEvent))}`,
          summary: event.type,
        },
        events: [claimedEvent],
        blobs: [{ ...claim, body }],
      });
      store.close();
      const copy = localLedgerBackupFileSystem.copy;
      const linkExclusive = localRuntimeStateFileSystem.linkExclusive;
      t.mock.method(localLedgerBackupFileSystem, "copy", (...args: Parameters<typeof copy>) => {
        const result = copy(...args);
        if (args[0] === object && existsSync(object)) rmSync(object);
        return result;
      });
      t.mock.method(localRuntimeStateFileSystem, "linkExclusive", (...args: Parameters<typeof linkExclusive>) => {
        const result = linkExclusive(...args);
        if (args[0] === object && existsSync(object)) rmSync(object);
        return result;
      });
      t.mock.method(localContentObjectFileSystem, "readBytes", () => {
        assert.fail("claim verification must not reread full content objects");
      });
      createLedgerBackup({ rootInput: root, backupDir, generation });
      t.mock.restoreAll();
      const payloadObject = path.join(backupDir, "payload", path.relative(root, object));
      // Restore must use frozen content even after the live source loses its object.
      assert.equal(store.readContentObject(sha256), null);
      restoreLedgerBackup({ backupDir, destinationRoot: path.join(root, "healthy-restore") });
      assert.throws(
        () => createLedgerBackup({ rootInput: root, backupDir: path.join(root, "missing"), generation }),
        new RegExp(`content object ${sha256} is missing`, "u"),
      );
      writeFileSync(object, "short");
      assert.throws(
        () => createLedgerBackup({ rootInput: root, backupDir: path.join(root, "size"), generation }),
        new RegExp(`content object ${sha256} size differs`, "u"),
      );
      rmSync(payloadObject);
      assert.throws(
        () => restoreLedgerBackup({ backupDir, destinationRoot: path.join(root, "lost-restore") }),
        /inventory differs/u,
      );
      // A backup made by the old verifier can have an internally consistent inventory while missing a claim.
      const manifestPath = path.join(backupDir, "manifest.json"),
        manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.files = manifest.files.filter(
        (entry: { path: string }) =>
          entry.path !== path.relative(path.join(backupDir, "payload"), payloadObject).split(path.sep).join("/"),
      );
      writeFileSync(manifestPath, JSON.stringify(manifest));
      for (const verify of [
        () => readVerifiedLedgerBackup(backupDir),
        () => restoreLedgerBackup({ backupDir, destinationRoot: path.join(root, "incomplete-restore") }),
        () => drillLedgerBackup({ backupDir, shadowParent: path.join(root, "shadow") }),
      ])
        assert.throws(verify, new RegExp(`content object ${sha256} is missing`, "u"));
    } finally {
      t.mock.restoreAll();
      store.close();
      removeTempRepository(root);
    }
  };

  case7 = () => {
    const root = gen3EmptyFixture("sqlite"),
      backupDir = path.join(os.tmpdir(), `ha-backup-cut-sqlite-${process.pid}-${Date.now()}`),
      note = path.join(root, "harness", "cut.md");
    let store: ReturnType<typeof openSqliteEventStore> | undefined;
    try {
      writeFileSync(note, "before cut\n");
      writeFileSync(
        path.join(root, "harness/harness.yaml"),
        "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n",
      );
      activateEmptyCanonicalGeneration({ repoId: "backup-test", rootInput: root });
      store = openSqliteEventStore({ repoId: "backup-test", rootInput: root, generation: 3 });
      store.appendCommand({
        fence: { repoId: "backup-test", holder: "test", epoch: 1 },
        intent: {
          opId: event.opId,
          intentDigest: `sha256:${sha256Text(JSON.stringify(event))}`,
          summary: event.type,
        },
        events: [event],
      });
      store.close();
      store = undefined;
      let captured = false;
      const manifest = createLedgerBackup({
        generation: 3,
        rootInput: root,
        backupDir,
        onSnapshotCaptured: () => {
          captured = true;
          assert.equal(readFileSync(path.join(backupDir, "payload/harness/cut.md"), "utf8"), "before cut\n");
          writeFileSync(note, "after cut\n");
          const database = new DatabaseSync(sqliteLedgerPath(root, 3));
          database.prepare("UPDATE ledger_meta SET revision=99 WHERE singleton=1").run();
          database.close();
        },
      });
      assert.equal(captured, true);
      assert.deepEqual(manifest.accepted, { revision: 1, opIds: 1 });
      const restored = drillLedgerBackup({ backupDir, shadowParent: path.join(root, "shadow") });
      assert.equal(readOfflineLedgerEvents({ generation: 3, rootInput: restored.shadowRoot }).length, 1);
      assert.equal(readFileSync(path.join(restored.shadowRoot, "harness/cut.md"), "utf8"), "before cut\n");
      assert.equal(readFileSync(note, "utf8"), "after cut\n");
    } finally {
      store?.close();
      removeTempRepository(root);
      removeTempRepository(backupDir);
    }
  };

  case8 = () => {
    const root = fixture("retention"),
      backupDir = path.join(os.tmpdir(), `ha-backup-retention-${process.pid}-${Date.now()}`),
      shadowParent = path.join(root, "shadow"),
      unrelated = path.join(shadowParent, "keep-me");
    try {
      const manifest = createLedgerBackup({ generation: 3, rootInput: root, backupDir });
      mkdirSync(unrelated, { recursive: true });
      const drilled = [];
      for (let index = 0; index < 4; index += 1) {
        const result = drillLedgerBackup({ backupDir, shadowParent, retention: 2 });
        utimesSync(result.shadowRoot, new Date(1_000 + index * 1_000), new Date(1_000 + index * 1_000));
        drilled.push(result);
      }
      const retained = drilled.slice(-2).map(({ shadowRoot }) => shadowRoot);
      assert.equal(lstatSync(unrelated).isDirectory(), true);
      // readdir order is not creation order for mkdtemp names, so compare the sets.
      assert.deepEqual(
        readdirDirectories(shadowParent)
          .filter((entry) => entry.startsWith("restore-drill-"))
          .sort(),
        retained.map((entry) => path.basename(entry)).sort(),
      );
      assert.equal(drilled.at(-1)?.manifest.tag, manifest.tag);
      assert.deepEqual(drilled[2]?.removedShadowRoots, [drilled[0]?.shadowRoot]);
      assert.deepEqual(drilled[3]?.removedShadowRoots, [drilled[1]?.shadowRoot]);

      const single = drillLedgerBackup({ backupDir, shadowParent, retention: 1 });
      assert.deepEqual(
        readdirDirectories(shadowParent).filter((entry) => entry.startsWith("restore-drill-")),
        [path.basename(single.shadowRoot)],
      );
      assert.equal(single.removedShadowRoots.length, 2);
    } finally {
      removeTempRepository(root);
      removeTempRepository(backupDir);
    }
  };

  // Git's own gc/maintenance briefly creates and deletes lock files inside .git/ while a
  // backup walks it (#2543): a vanishing worker deletes enumerated-but-unvisited entries
  // mid-traversal, and the backup must skip them instead of failing on lstat ENOENT.
  case9 = async () => {
    const root = fixture("vanish"),
      backupDir = path.join(os.tmpdir(), `ha-backup-vanish-${process.pid}-${Date.now()}`),
      gitDir = path.join(root, "harness", ".git"),
      fillerCount = 1000,
      lockCount = 30;
    let worker: Worker | undefined;
    try {
      for (let index = 0; index < fillerCount; index += 1)
        writeFileSync(path.join(gitDir, `vanish-f-${index}.pack`), "x");
      for (let index = 0; index < lockCount; index += 1)
        writeFileSync(path.join(gitDir, `vanish-lock-${index}.lock`), "transient\n");
      const ready = new Promise<void>((resolve) => {
        worker = new Worker(new URL("./ledger-backup-vanishing-source.fixture.ts", import.meta.url), {
          execArgv: process.execArgv.filter(
            (argument) => argument === "--experimental-strip-types" || argument === "--enable-source-maps",
          ),
          workerData: {
            sourceDir: gitDir,
            // The payload .git directory appears after the source .git was enumerated.
            triggerPath: path.join(backupDir, "payload", "harness", ".git"),
            prefix: "vanish-lock-",
          },
        });
        worker.on("message", (message: unknown) => {
          if ((message as { readonly ready?: boolean }).ready === true) resolve();
        });
      });
      await ready;
      const manifest = createLedgerBackup({ generation: 3, rootInput: root, backupDir }),
        report = new Promise<number>((resolve, reject) => {
          worker!.on("message", (message: unknown) => {
            const vanished = (message as { readonly vanished?: number }).vanished;
            if (typeof vanished === "number") resolve(vanished);
          });
          worker!.once("error", reject);
          worker!.once("exit", (code) => {
            if (code !== 0) reject(new Error(`vanishing worker exited ${code}`));
          });
        });
      assert.equal(await report, lockCount);
      const manifestLocks = manifest.files.filter(({ path: file }) => file.startsWith("harness/.git/vanish-lock-"));
      assert.ok(
        manifestLocks.length < lockCount,
        `vanishing must overtake at least one enumerated entry (copied ${manifestLocks.length})`,
      );
      assert.equal(
        manifest.files.some(({ path: file }) => file === "harness/.git/HEAD"),
        true,
      );
      readVerifiedLedgerBackup(backupDir);
    } finally {
      await worker?.terminate();
      removeTempRepository(root);
      removeTempRepository(backupDir);
    }
  };

  function readdirDirectories(parent: string): string[] {
    return readdirSync(parent).filter((entry) => lstatSync(path.join(parent, entry)).isDirectory());
  }

  case10 = (t) => {
    const generation = 3,
      root = gen3EmptyFixture("cas-hardlink"),
      backupDir = path.join(root, "backup-same-vol"),
      fallbackBackupDir = path.join(root, "backup-exdev"),
      body = "immutable generation-2 cas payload\n",
      sha256 = sha256Text(body),
      claim = {
        path: "tasks/task-cas/task_plan.md",
        sha256,
        size: Buffer.byteLength(body),
        mediaType: "text/markdown",
        policyId: "markdown-body-replaceable/v1",
      } as const,
      claimedEvent = { ...event, payload: { ...event.payload, documentClaims: [claim] } };
    activateEmptyCanonicalGeneration({ repoId: "backup-cas-test", rootInput: root });
    const store = openSqliteEventStore({ repoId: "backup-cas-test", rootInput: root, generation }),
      sourceObject = objectPath(path.join(path.dirname(store.databasePath), "objects/sha256"), sha256),
      sourceLedger = store.databasePath;
    try {
      store.appendCommand({
        fence: { repoId: "backup-cas-test", holder: "test", epoch: 1 },
        intent: {
          opId: event.opId,
          intentDigest: `sha256:${sha256Text(JSON.stringify(claimedEvent))}`,
          summary: event.type,
        },
        events: [claimedEvent],
        blobs: [{ ...claim, body }],
      });
      store.close();

      const manifest = createLedgerBackup({ rootInput: root, backupDir, generation });
      assert.equal(manifest.schema, "ledger-backup/v1");
      const relObject = path.relative(root, sourceObject).split(path.sep).join("/");
      const relLedger = path.relative(root, sourceLedger).split(path.sep).join("/");
      assert.equal(manifest.files.find(({ path: file }) => file === relObject)?.method, "copy");
      assert.equal(manifest.files.find(({ path: file }) => file === relLedger)?.method, "vacuum-into");

      const backupObject = path.join(backupDir, "payload", ...relObject.split("/"));
      const backupLedger = path.join(backupDir, "payload", ...relLedger.split("/"));
      assert.equal(statSync(backupObject).ino, statSync(sourceObject).ino, "backup CAS object shares inode");
      assert.ok(statSync(backupObject).nlink >= 2);
      assert.notEqual(
        statSync(backupLedger).ino,
        statSync(sourceLedger).ino,
        "backup SQLite ledger must not share inode",
      );

      const restored = restoreLedgerBackup({ backupDir, destinationRoot: path.join(root, "restored") });
      const restoredObject = path.join(restored.restoredRoot, ...relObject.split("/"));
      const restoredLedger = path.join(restored.restoredRoot, ...relLedger.split("/"));
      assert.equal(statSync(restoredObject).ino, statSync(backupObject).ino, "restored CAS object shares inode");
      assert.notEqual(statSync(restoredLedger).ino, statSync(backupLedger).ino, "restored SQLite must not share inode");

      const drilled = drillLedgerBackup({ backupDir, shadowParent: path.join(root, "shadows") });
      const drilledObject = path.join(drilled.shadowRoot, ...relObject.split("/"));
      const drilledLedger = path.join(drilled.shadowRoot, ...relLedger.split("/"));
      assert.equal(statSync(drilledObject).ino, statSync(backupObject).ino, "drilled CAS object shares inode");
      assert.notEqual(statSync(drilledLedger).ino, statSync(backupLedger).ino, "drilled SQLite must not share inode");

      // Simulated EXDEV during backup and restore falls back cleanly to independent copy.
      let linkCalls = 0;
      t.mock.method(localRuntimeStateFileSystem, "linkExclusive", () => {
        linkCalls += 1;
        throw Object.assign(new Error("EXDEV: cross-device link"), { code: "EXDEV" });
      });
      const exdevManifest = createLedgerBackup({ rootInput: root, backupDir: fallbackBackupDir, generation });
      assert.equal(linkCalls, 1, "EXDEV short-circuits hard-linking for the backup pass");
      const exdevBackupObject = path.join(fallbackBackupDir, "payload", ...relObject.split("/"));
      assert.notEqual(statSync(exdevBackupObject).ino, statSync(sourceObject).ino);
      assert.equal(readFileSync(exdevBackupObject, "utf8"), body);
      assert.equal(exdevManifest.schema, "ledger-backup/v1");

      const exdevRestored = restoreLedgerBackup({
        backupDir: fallbackBackupDir,
        destinationRoot: path.join(root, "restored-exdev"),
      });
      const exdevRestoredObject = path.join(exdevRestored.restoredRoot, ...relObject.split("/"));
      assert.equal(readFileSync(exdevRestoredObject, "utf8"), body);
      assert.notEqual(statSync(exdevRestoredObject).ino, statSync(exdevBackupObject).ino);
    } finally {
      t.mock.restoreAll();
      store.close();
      removeTempRepository(root);
    }
  };

  function legacyFixture(name: string): string {
    const root = mkdtempSync(path.join(os.tmpdir(), `ha-ledger-backup-${name}-`)),
      cwd = path.join(root, "harness");
    flatLedgerFixture(root, 1);
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.name", "Store Test"], { cwd });
    execFileSync("git", ["config", "user.email", "store@example.invalid"], { cwd });
    execFileSync("git", ["add", "."], { cwd });
    execFileSync("git", ["commit", "-qm", "tracked authored backup fixture"], { cwd });
    const parent = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/ha/canonical", parent], { cwd });
    return root;
  }

  function gen3EmptyFixture(name: string): string {
    const root = mkdtempSync(path.join(os.tmpdir(), `ha-ledger-backup-${name}-`)),
      cwd = path.join(root, "harness");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(path.join(cwd, "harness.yaml"), "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n");
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["config", "user.name", "Store Test"], { cwd });
    execFileSync("git", ["config", "user.email", "store@example.invalid"], { cwd });
    execFileSync("git", ["add", "."], { cwd });
    execFileSync("git", ["commit", "-qm", "tracked authored backup fixture"], { cwd });
    const parent = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/ha/canonical", parent], { cwd });
    return root;
  }

  function fixture(name: string): string {
    const root = gen3EmptyFixture(name);
    activateEmptyCanonicalGeneration({ repoId: "backup-test", rootInput: root });
    const store = openSqliteEventStore({ repoId: "backup-test", rootInput: root, generation: 3 });
    try {
      store.appendCommand({
        fence: { repoId: "backup-test", holder: "test", epoch: 1 },
        intent: { opId: event.opId, intentDigest: `sha256:${sha256Text(JSON.stringify(event))}`, summary: event.type },
        events: [event],
      });
    } finally {
      store.close();
    }
    return root;
  }

  {
    // Consolidated from packages/storage/test/store/ledger-backup-stage.integration.test.ts

    // The scheduled backup holds the single writer queue only for its capture. A capture that re-copies
    // every ledger file holds it for minutes on a production-sized ledger (2026-11-08: 03:17-03:27 UTC,
    // task-create queued 570 s); after a stage, the capture copies only what changed since the stage.
    case11 = () => {
      const root = fixture(),
        authored = path.join(root, "harness"),
        stagedDir = path.join(root, "backup-staged"),
        singleDir = path.join(root, "backup-single"),
        unchangedCount = 40;
      try {
        for (let index = 0; index < unchangedCount; index += 1)
          writeFileSync(path.join(authored, `note-${index}.md`), `unchanged ${index}\n`);
        writeFileSync(path.join(authored, "edited.md"), "before stage\n");
        writeFileSync(path.join(authored, "deleted.md"), "deleted after stage\n");
        writeFileSync(path.join(authored, "becomes-dir"), "file before stage\n");
        commitAll(authored, "stage sources");

        const stage = stageLedgerBackup({ rootInput: root, backupDir: stagedDir });
        assert.ok(stage.copied.size > unchangedCount, "the stage copies the live sources before the cut");

        // Writes the writer accepts between stage and cut.
        writeFileSync(path.join(authored, "edited.md"), "after stage, before cut\n");
        writeFileSync(path.join(authored, "added.md"), "added after stage\n");
        rmSync(path.join(authored, "deleted.md"));
        rmSync(path.join(authored, "becomes-dir"));
        mkdirSync(path.join(authored, "becomes-dir"));
        writeFileSync(path.join(authored, "becomes-dir", "inner.md"), "directory after stage\n");

        let capture: LedgerBackupCapture | undefined;
        const staged = createLedgerBackup({
          generation: 3,
          rootInput: root,
          backupDir: stagedDir,
          stage,
          onSnapshotCaptured: (captured) => {
            capture = captured;
            writeFileSync(path.join(authored, "edited.md"), "after cut\n");
          },
        });
        writeFileSync(path.join(authored, "edited.md"), "after stage, before cut\n");
        let singleCapture: LedgerBackupCapture | undefined;
        const single = createLedgerBackup({
          generation: 3,
          rootInput: root,
          backupDir: singleDir,
          onSnapshotCaptured: (captured) => {
            singleCapture = captured;
          },
        });

        assert.equal(capture!.copiedFiles, 3, "the capture copies edited.md, added.md and becomes-dir/inner.md only");
        assert.equal(capture!.removedFiles, 1, "the deleted staged file leaves the payload");
        assert.ok(
          singleCapture!.copiedFiles > unchangedCount,
          "negative control: a single pass copies every source inside the capture",
        );
        const contentOf = (manifest: typeof staged) =>
          manifest.files.map(({ path: file, backupSha256 }) => `${file} ${backupSha256}`);
        assert.deepEqual(contentOf(staged), contentOf(single));
        const payload = path.join(stagedDir, "payload", "harness");
        assert.equal(readFileSync(path.join(payload, "edited.md"), "utf8"), "after stage, before cut\n");
        assert.equal(readFileSync(path.join(payload, "added.md"), "utf8"), "added after stage\n");
        assert.equal(readFileSync(path.join(payload, "becomes-dir", "inner.md"), "utf8"), "directory after stage\n");
        assert.equal(existsSync(path.join(payload, "deleted.md")), false);
        assert.deepEqual(readVerifiedLedgerBackup(stagedDir), staged);
      } finally {
        removeTempRepository(root);
      }
    };

    case12 = () => {
      const root = fixture();
      try {
        const stage = stageLedgerBackup({ rootInput: root, backupDir: path.join(root, "backup-a") });
        assert.throws(
          () => createLedgerBackup({ generation: 3, rootInput: root, backupDir: path.join(root, "backup-b"), stage }),
          /backup stage belongs to another directory/u,
        );
      } finally {
        removeTempRepository(root);
      }
    };

    function commitAll(cwd: string, message: string): void {
      execFileSync("git", ["add", "-A", "."], { cwd });
      execFileSync("git", ["commit", "-qm", message], { cwd });
    }

    function fixture(): string {
      const root = mkdtempSync(path.join(os.tmpdir(), "ha-ledger-backup-stage-")),
        cwd = path.join(root, "harness");
      mkdirSync(cwd, { recursive: true });
      writeFileSync(path.join(cwd, "harness.yaml"), "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n");
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync("git", ["config", "user.name", "Store Test"], { cwd });
      execFileSync("git", ["config", "user.email", "store@example.invalid"], { cwd });
      execFileSync("git", ["config", "gc.auto", "0"], { cwd });
      commitAll(cwd, "tracked authored backup fixture");
      const parent = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
      execFileSync("git", ["update-ref", "refs/ha/canonical", parent], { cwd });
      activateEmptyCanonicalGeneration({ repoId: "backup-stage-test", rootInput: root });
      const store = openSqliteEventStore({ repoId: "backup-stage-test", rootInput: root, generation: 3 });
      try {
        store.appendCommand({
          fence: { repoId: "backup-stage-test", holder: "test", epoch: 1 },
          intent: {
            opId: event.opId,
            intentDigest: `sha256:${sha256Text(JSON.stringify(event))}`,
            summary: event.type,
          },
          events: [event],
        });
      } finally {
        store.close();
      }
      return root;
    }
  }

  {
    // Consolidated from packages/storage/test/store/ledger-maintenance.test.ts

    function git(repoRoot: string, ...args: readonly string[]): string {
      return execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();
    }

    function ledger(rootDir: string): string {
      const repoRoot = path.join(rootDir, "harness");
      mkdirSync(repoRoot, { recursive: true });
      git(repoRoot, "init", "--quiet");
      return repoRoot;
    }

    /** Shadows `git version` with an older release while delegating every other subcommand to the real binary. */
    function withStubbedGitVersion<T>(rootDir: string, version: string, fn: () => T): T {
      const binDir = path.join(rootDir, "stub-bin"),
        windows = process.platform === "win32",
        shim = path.join(binDir, windows ? "git.cmd" : "git"),
        real = execFileSync(windows ? "where" : "which", ["git"], { encoding: "utf8" })
          .trim()
          .split(/\r?\n/u)[0]!;
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        shim,
        windows
          ? `@echo off\r\nfor %%A in (%*) do if /I "%%~A"=="version" (echo git version ${version}& exit /b 0)\r\n"${real}" %*\r\n`
          : `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "version" ]; then echo "git version ${version}"; exit 0; fi; done\nexec ${real} "$@"\n`,
        "utf8",
      );
      if (!windows) chmodSync(shim, 0o755);
      const previous = process.env.PATH;
      process.env.PATH = `${binDir}${path.delimiter}${previous ?? ""}`;
      try {
        const observed = windows
          ? execFileSync("cmd.exe", ["/d", "/s", "/c", "git version"], { encoding: "utf8" }).trim()
          : execFileSync("git", ["version"], { encoding: "utf8" }).trim();
        if (observed !== `git version ${version}`)
          throw new Error(`git version fixture did not intercept the probe: ${observed}`);
        return fn();
      } finally {
        process.env.PATH = previous;
      }
    }

    case13 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir);
        const receipt = configureLedgerMaintenance(repoRoot);

        assert.equal(git(repoRoot, "config", "--get", "maintenance.autoDetach"), "true");
        assert.equal(git(repoRoot, "config", "--get", "gc.autoDetach"), "true");
        assert.equal(git(repoRoot, "config", "--get", "core.splitIndex"), "false");
        assert.equal(git(repoRoot, "config", "--get", "core.untrackedCache"), "true");
        assert.ok(receipt.applied.includes("maintenance.autoDetach=true"));
        assert.equal(receipt.gitVersion !== null, true);
      });
    };

    case14 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir);
        const receipt = configureLedgerMaintenance(repoRoot);
        const supported =
          receipt.gitVersion !== null &&
          Number(receipt.gitVersion.split(".")[0]) * 1000 + Number(receipt.gitVersion.split(".")[1]) >= 2052;

        if (supported) {
          assert.equal(receipt.strategy, "geometric");
          assert.equal(receipt.degraded, null);
          assert.equal(git(repoRoot, "config", "--get", "maintenance.strategy"), "geometric");
        } else {
          assert.equal(receipt.strategy, null);
          assert.match(receipt.degraded ?? "", /predates the 2\.52\.0 geometric maintenance strategy/u);
        }
      });
    };

    case15 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir);
        const receipt = withStubbedGitVersion(rootDir, "2.39.5", () => configureLedgerMaintenance(repoRoot));

        assert.equal(receipt.strategy, null);
        assert.equal(receipt.gitVersion, "2.39.5");
        assert.match(receipt.degraded ?? "", /git 2\.39\.5 predates the 2\.52\.0 geometric maintenance strategy/u);
        // An unset strategy is required: an unknown value makes every later `git commit` print a fatal.
        assert.throws(() => git(repoRoot, "config", "--get", "maintenance.strategy"));
        // The detach pins still land, because they are what keeps housekeeping off the write path.
        assert.equal(git(repoRoot, "config", "--get", "gc.autoDetach"), "true");
      });
    };

    case16 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir);
        const first = configureLedgerMaintenance(repoRoot);
        const second = configureLedgerMaintenance(repoRoot);

        assert.ok(first.applied.length > 0);
        assert.deepEqual(second.applied, []);
        assert.equal(second.strategy, first.strategy);
      });
    };

    case17 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir),
          globalConfig = path.join(rootDir, "global-gitconfig");
        writeFileSync(globalConfig, "[gc]\n\tautoDetach = false\n", "utf8");
        const previous = process.env.GIT_CONFIG_GLOBAL;
        process.env.GIT_CONFIG_GLOBAL = globalConfig;
        try {
          configureLedgerMaintenance(repoRoot);
          // Repository scope wins, so a global opt-out cannot pull a repack into a ledger write.
          assert.equal(git(repoRoot, "config", "--get", "gc.autoDetach"), "true");
        } finally {
          if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
          else process.env.GIT_CONFIG_GLOBAL = previous;
        }
      });
    };

    case18 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir),
          globalConfig = path.join(rootDir, "global-gitconfig"),
          previous = process.env.GIT_CONFIG_GLOBAL;
        // The opt-out is real: core.checkStat=minimal and core.trustctime=false leave whole-second
        // mtime and file size as the only fields Git compares.
        writeFileSync(globalConfig, "[core]\n\tcheckStat = minimal\n\ttrustctime = false\n", "utf8");
        process.env.GIT_CONFIG_GLOBAL = globalConfig;
        try {
          git(repoRoot, "config", "user.name", "Ledger Maintenance");
          git(repoRoot, "config", "user.email", "ledger-maintenance@example.invalid");
          const target = path.join(repoRoot, "report.md"),
            original = new Date("2020-01-01T00:00:00.000Z");
          // An old mtime keeps the index entry outside Git's racy-timestamp recheck, so the seed is
          // stat-clean for the reason this test cares about rather than by content rehashing.
          writeFileSync(target, "# AAAA\n", "utf8");
          utimesSync(target, original, original);
          git(repoRoot, "add", "report.md");
          git(repoRoot, "commit", "--quiet", "-m", "seed");
          assert.equal(git(repoRoot, "status", "--porcelain=v1"), "", "the seed must start stat-clean");
          const receipt = configureLedgerMaintenance(repoRoot);
          // `rsync -a` publishes a fresh inode and ctime while restoring mtime; an equal-length edit
          // keeps size identical too. ctime and the inode are the only evidence left.
          const staging = `${target}.rsync`;
          writeFileSync(staging, "# BBBB\n", "utf8");
          utimesSync(staging, original, original);
          renameSync(staging, target);
          assert.equal(
            git(repoRoot, "status", "--porcelain=v1"),
            "M report.md",
            "a mtime-preserving rewrite must stay visible through ctime and the inode",
          );
          // The artifact-add guard asks `git diff --quiet HEAD` for the same question; repository-scoped
          // pins cover that stat comparison too, not just the candidate scanner's status call.
          const diff = spawnSync("git", ["-C", repoRoot, "diff", "--quiet", "HEAD", "--", "report.md"], {
            encoding: "utf8",
          });
          assert.equal(diff.status, 1, "git diff must report the same rewrite the status does");
          assert.ok(receipt.applied.includes("core.checkStat=default"));
          assert.ok(receipt.applied.includes("core.trustctime=true"));
          assert.equal(git(repoRoot, "config", "--get", "core.checkStat"), "default");
          assert.equal(git(repoRoot, "config", "--get", "core.trustctime"), "true");
        } finally {
          if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
          else process.env.GIT_CONFIG_GLOBAL = previous;
        }
      });
    };

    case19 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir),
          globalConfig = path.join(rootDir, "global-gitconfig");
        writeFileSync(globalConfig, "[core]\n\tautocrlf = true\n", "utf8");
        const previous = process.env.GIT_CONFIG_GLOBAL;
        process.env.GIT_CONFIG_GLOBAL = globalConfig;
        try {
          configureLedgerMaintenance(repoRoot);
          assert.equal(git(repoRoot, "config", "--get", "core.autocrlf"), "false");
          // Init verifies its publication by hashing the exact bytes it wrote, so a
          // CRLF document normalized to LF on commit fails that readback wholesale.
          const body = "line one\r\nline two\r\n",
            target = path.join(repoRoot, "crlf.md");
          writeFileSync(target, body, "utf8");
          git(repoRoot, "add", "crlf.md");
          // The installed commit guard refuses commits without the daemon's writer env marker.
          installLedgerCommitGuard(repoRoot);
          execFileSync(
            "git",
            [
              "-C",
              repoRoot,
              "-c",
              "user.name=Ledger",
              "-c",
              "user.email=ledger@example.com",
              "commit",
              "--quiet",
              "-m",
              "crlf",
            ],
            { encoding: "utf8", env: { ...process.env, HARNESS_LEDGER_WRITER: "1" } },
          );
          const blob = execFileSync("git", ["-C", repoRoot, "show", "HEAD:crlf.md"], { encoding: "buffer" });
          assert.deepEqual(new Uint8Array(blob), new Uint8Array(Buffer.from(body)));
        } finally {
          if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
          else process.env.GIT_CONFIG_GLOBAL = previous;
        }
      });
    };

    case20 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir);
        installLedgerCommitGuard(repoRoot);
        writeFileSync(path.join(repoRoot, "note.md"), "manual\n", "utf8");
        git(repoRoot, "add", "note.md");

        const attempt = spawnSync(
          "git",
          ["-C", repoRoot, "-c", "user.name=Manual", "-c", "user.email=manual@example.com", "commit", "-m", "manual"],
          { encoding: "utf8" },
        );
        assert.equal(attempt.status, 1);
        assert.match(attempt.stderr, /Refusing a manual commit in the Harness ledger repository/u);
        assert.match(attempt.stderr, /ha doc sync --submit --task <task-id>/u);
        assert.throws(() => git(repoRoot, "rev-parse", "--verify", "--quiet", "HEAD"));
      });
    };

    case21 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir);
        installLedgerCommitGuard(repoRoot);
        writeFileSync(path.join(repoRoot, "note.md"), "daemon\n", "utf8");
        git(repoRoot, "add", "note.md");

        execFileSync(
          "git",
          [
            "-C",
            repoRoot,
            "-c",
            "user.name=Daemon",
            "-c",
            "user.email=daemon@example.com",
            "commit",
            "--quiet",
            "-m",
            "daemon",
          ],
          { encoding: "utf8", env: { ...process.env, HARNESS_LEDGER_WRITER: "1" } },
        );
        assert.equal(git(repoRoot, "log", "-1", "--format=%s"), "daemon");
      });
    };

    case22 = () => {
      withTempStore((rootDir) => {
        const repoRoot = ledger(rootDir),
          hooksDir = path.join(repoRoot, ".git", "hooks"),
          foreignPath = path.join(rootDir, "foreign-ran"),
          foreignBody = `#!/bin/sh\necho foreign > "${foreignPath}"\n`;
        writeFileSync(path.join(hooksDir, "pre-commit"), foreignBody, { mode: 0o755 });

        const first = installLedgerCommitGuard(repoRoot);
        assert.ok(first.applied.includes("hooks/pre-commit=harness-ledger-commit-guard/v1"));
        assert.equal(readFileSync(path.join(hooksDir, "pre-commit.local"), "utf8"), foreignBody);

        const second = installLedgerCommitGuard(repoRoot);
        assert.ok(!second.applied.includes("hooks/pre-commit=harness-ledger-commit-guard/v1"));

        // The chained foreign hook still runs for the daemon's marked commit.
        writeFileSync(path.join(repoRoot, "note.md"), "daemon\n", "utf8");
        git(repoRoot, "add", "note.md");
        execFileSync(
          "git",
          [
            "-C",
            repoRoot,
            "-c",
            "user.name=Daemon",
            "-c",
            "user.email=daemon@example.com",
            "commit",
            "--quiet",
            "-m",
            "daemon",
          ],
          { encoding: "utf8", env: { ...process.env, HARNESS_LEDGER_WRITER: "1" } },
        );
        assert.equal(readFileSync(foreignPath, "utf8").trim(), "foreign");

        // And it still refuses a manual commit.
        writeFileSync(path.join(repoRoot, "more.md"), "manual\n", "utf8");
        git(repoRoot, "add", "more.md");
        const attempt = spawnSync(
          "git",
          ["-C", repoRoot, "-c", "user.name=Manual", "-c", "user.email=manual@example.com", "commit", "-m", "manual"],
          { encoding: "utf8" },
        );
        assert.equal(attempt.status, 1);
        assert.match(attempt.stderr, /ha doc sync --submit/u);
      });
    };

    case23 = () => {
      withTempStore((rootDir) => {
        // A ledger root that is a plain directory of the enclosing repository: every commit
        // there is a project commit, and refusing one is the harm the guard exists to prevent.
        const ledgerRoot = path.join(rootDir, "harness");
        mkdirSync(ledgerRoot, { recursive: true });
        git(rootDir, "init", "--quiet");

        const receipt = installLedgerCommitGuard(ledgerRoot);

        assert.deepEqual(receipt.applied, []);
        assert.match(receipt.degraded ?? "", /not a standalone Git repository/u);
        assert.equal(existsSync(path.join(rootDir, ".git", "hooks", "pre-commit")), false);
        writeFileSync(path.join(ledgerRoot, "note.md"), "project content\n", "utf8");
        git(rootDir, "add", "harness/note.md");
        // Fixture commits carry their own identity: an ambient global identity exists on developer
        // machines and not in the isolated test target.
        execFileSync(
          "git",
          [
            "-C",
            rootDir,
            "-c",
            "user.name=Project",
            "-c",
            "user.email=project@example.com",
            "commit",
            "--quiet",
            "-m",
            "project commit through the shared ledger directory",
          ],
          { encoding: "utf8" },
        );
        assert.equal(git(rootDir, "log", "-1", "--format=%s"), "project commit through the shared ledger directory");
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
    case18,
    case19,
    case20,
    case21,
    case22,
    case23,
    meta0,
  };
}
