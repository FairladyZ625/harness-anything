// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createLedgerBackup,
  drillLedgerBackup,
  restoreLedgerBackup,
  stageLedgerBackup,
} from "../../src/store/ledger-backup.ts";
import {
  activateEmptyCanonicalGeneration,
  openSqliteEventStore,
  sqliteLedgerPath,
} from "../../src/store/sqlite-event-store.ts";
import { objectPath } from "../../src/store/content-objects.ts";
import {
  localLedgerBackupFileSystem,
  localRuntimeStateFileSystem,
} from "@harness-anything/kernel/internal/local/local-layout-file-system.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { event } from "./task-event-store.fixtures.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const gitConfigNull = process.platform === "win32" ? "NUL" : "/dev/null";

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfigNull, GIT_CONFIG_SYSTEM: gitConfigNull };
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"])
    delete env[key];
  return env;
}

function createBackupWorkloadFixture(name: string) {
  const root = mkdtempSync(path.join(tmpdir(), `ha-backup-perf-${name}-`));
  const authored = path.join(root, "harness");
  const notesDir = path.join(authored, "notes");
  mkdirSync(notesDir, { recursive: true });
  writeFileSync(path.join(authored, "harness.yaml"), "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n");

  const env = gitEnv();
  const git = (...args: readonly string[]) =>
    execFileSync("git", ["-C", authored, ...args], { encoding: "utf8", stdio: "pipe", env }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Backup Perf Test");
  git("config", "user.email", "backup-perf@example.invalid");
  git("config", "gc.auto", "0");

  // Create 36 files inside one directory to catch O(files) per-file mkdir regressions.
  for (let index = 0; index < 36; index += 1) {
    writeFileSync(path.join(notesDir, `note-${String(index).padStart(2, "0")}.md`), `note content ${index}\n`, "utf8");
  }
  git("add", "-A", ".");
  git("commit", "-qm", "initial notes");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/ha/canonical", head);

  // Add immutable git loose objects inside one bucket `aa/` plus packfiles, and mutable `.git/` sidecars.
  const gitObjectsDir = path.join(authored, ".git", "objects");
  const bucketAa = path.join(gitObjectsDir, "aa");
  mkdirSync(bucketAa, { recursive: true });
  const immutableGitRelPaths: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    const suffix = String(index).padStart(38, "0");
    writeFileSync(path.join(bucketAa, suffix), `synthetic-git-loose-object-${index}\n`, "utf8");
    immutableGitRelPaths.push(`harness/.git/objects/aa/${suffix}`);
  }
  const packDir = path.join(gitObjectsDir, "pack");
  mkdirSync(packDir, { recursive: true });
  const packHash = "0123456789abcdef0123456789abcdef01234567";
  for (const ext of ["pack", "idx", "rev", "bitmap"] as const) {
    writeFileSync(path.join(packDir, `pack-${packHash}.${ext}`), `synthetic-pack-${ext}\n`, "utf8");
    immutableGitRelPaths.push(`harness/.git/objects/pack/pack-${packHash}.${ext}`);
  }

  const infoDir = path.join(gitObjectsDir, "info");
  mkdirSync(infoDir, { recursive: true });
  writeFileSync(path.join(infoDir, "packs"), `P pack-${packHash}.pack\n`, "utf8");
  writeFileSync(path.join(packDir, "multi-pack-index"), "MIDX-mutable\n", "utf8");
  writeFileSync(path.join(packDir, "tmp_pack_transient"), "tmp-pack-mutable\n", "utf8");
  const mutableGitRelPaths = [
    "harness/.git/HEAD",
    "harness/.git/index",
    "harness/.git/config",
    "harness/.git/refs/heads/main",
    "harness/.git/logs/HEAD",
    "harness/.git/objects/info/packs",
    "harness/.git/objects/pack/multi-pack-index",
    "harness/.git/objects/pack/tmp_pack_transient",
  ];

  // Activate generation 3 SQLite ledger with 3 claimed CAS content objects.
  activateEmptyCanonicalGeneration({ repoId: "backup-perf-test", rootInput: root });
  const store = openSqliteEventStore({ repoId: "backup-perf-test", rootInput: root, generation: 3 });
  const casRelPaths: string[] = [];
  try {
    const blobs = ["cas-alpha\n", "cas-beta\n", "cas-gamma\n"].map((body, index) => {
      const sha256 = sha256Text(body);
      return {
        path: `tasks/task-${index}/task_plan.md`,
        sha256,
        size: Buffer.byteLength(body),
        mediaType: "text/markdown" as const,
        policyId: "markdown-body-replaceable/v1" as const,
        body,
      };
    });
    const claims = blobs.map(({ body: _body, ...claim }) => claim);
    const claimedEvent = { ...event, payload: { ...event.payload, documentClaims: claims } };
    store.appendCommand({
      fence: { repoId: "backup-perf-test", holder: "test", epoch: 1 },
      intent: {
        opId: event.opId,
        intentDigest: `sha256:${sha256Text(JSON.stringify(claimedEvent))}`,
        summary: event.type,
      },
      events: [claimedEvent],
      blobs,
    });
    const objectsRoot = path.join(path.dirname(store.databasePath), "objects", "sha256");
    for (const blob of blobs) {
      const absObj = objectPath(objectsRoot, blob.sha256);
      casRelPaths.push(path.relative(root, absObj).split(path.sep).join("/"));
    }
  } finally {
    store.close();
  }

  const ledgerRelPath = path.relative(root, sqliteLedgerPath(root, 3)).split(path.sep).join("/");
  return {
    root,
    authored,
    immutableGitRelPaths,
    mutableGitRelPaths,
    casRelPaths,
    ledgerRelPath,
  };
}

test("backup & verified drill hardlink immutable git/CAS objects, bound mkdir to O(dirs), and skip re-hashing identical-inode hardlinks", (t) => {
  const fixture = createBackupWorkloadFixture("positive");
  const backupDir = path.join(fixture.root, "backup");
  const shadowParent = path.join(fixture.root, "shadows");
  t.after(() => {
    t.mock.restoreAll();
    removeTempRepository(fixture.root);
  });

  // 1. Track mkdir calls during createLedgerBackup.
  const mkdirCalls: string[] = [];
  const originalMkdir = localLedgerBackupFileSystem.mkdir;
  t.mock.method(localLedgerBackupFileSystem, "mkdir", (dirPath: string, options?: unknown) => {
    mkdirCalls.push(path.resolve(dirPath));
    return Reflect.apply(originalMkdir, localLedgerBackupFileSystem, [dirPath, options]);
  });

  const manifest = createLedgerBackup({ generation: 3, rootInput: fixture.root, backupDir });
  t.mock.restoreAll();

  const payloadRoot = path.join(backupDir, "payload");
  const notesPayloadDir = path.resolve(path.join(payloadRoot, "harness", "notes"));
  const bucketAaPayloadDir = path.resolve(path.join(payloadRoot, "harness", ".git", "objects", "aa"));
  const notesMkdirCount = mkdirCalls.filter((dir) => dir === notesPayloadDir).length;
  const bucketAaMkdirCount = mkdirCalls.filter((dir) => dir === bucketAaPayloadDir).length;
  const uniqueDirs = new Set(mkdirCalls).size;

  // Deterministic O(directories) mkdir bound: 36 files in notes/ and 10 objects in aa/ each trigger at most 1 mkdir.
  assert.equal(notesMkdirCount, 1, `expected 1 mkdir for 36-file notes/ dir, got ${notesMkdirCount}`);
  assert.equal(bucketAaMkdirCount, 1, `expected 1 mkdir for 10-object .git/objects/aa dir, got ${bucketAaMkdirCount}`);
  // vacuumSqlite may call mkdir once on generations/3 after copyVanishingTree, so total <= uniqueDirs + 1.
  assert.ok(
    mkdirCalls.length <= uniqueDirs + 1,
    `expected O(dirs) mkdir calls (<= ${uniqueDirs + 1}), got ${mkdirCalls.length} across ${manifest.files.length} files`,
  );
  assert.ok(
    mkdirCalls.length < manifest.files.length,
    `mkdir calls (${mkdirCalls.length}) must be strictly fewer than file count (${manifest.files.length})`,
  );

  // 2. Verify payload hardlink vs independent copy isolation.
  const allImmutableRel = [...fixture.immutableGitRelPaths, ...fixture.casRelPaths];
  const allMutableRel = [...fixture.mutableGitRelPaths, fixture.ledgerRelPath, "harness/notes/note-00.md"];
  for (const rel of allImmutableRel) {
    const srcStat = statSync(path.join(fixture.root, ...rel.split("/")));
    const dstStat = statSync(path.join(payloadRoot, ...rel.split("/")));
    assert.equal(dstStat.ino, srcStat.ino, `backup payload must hardlink immutable object: ${rel}`);
    assert.equal(dstStat.dev, srcStat.dev);
  }
  for (const rel of allMutableRel) {
    const srcStat = statSync(path.join(fixture.root, ...rel.split("/")));
    const dstStat = statSync(path.join(payloadRoot, ...rel.split("/")));
    assert.notEqual(dstStat.ino, srcStat.ino, `backup payload must NOT hardlink mutable file: ${rel}`);
  }

  // 3. Verified drill (`verifiedManifest` passed -> alreadyVerified === true) skips sha256File ONLY for same-inode hardlinks.
  const hashedDuringVerifiedDrill: string[] = [];
  const originalWithRead = localRuntimeStateFileSystem.withReadDescriptor;
  t.mock.method(
    localRuntimeStateFileSystem,
    "withReadDescriptor",
    <T>(filePath: string, use: (descriptor: number) => T): T => {
      hashedDuringVerifiedDrill.push(path.resolve(filePath));
      return originalWithRead(filePath, use);
    },
  );

  const drilled = drillLedgerBackup({ backupDir, shadowParent, verifiedManifest: manifest });
  t.mock.restoreAll();

  const hashedRelSet = new Set(
    hashedDuringVerifiedDrill.map((absPath) => path.relative(drilled.shadowRoot, absPath).split(path.sep).join("/")),
  );
  for (const rel of allImmutableRel) {
    const payloadStat = statSync(path.join(payloadRoot, ...rel.split("/")));
    const shadowStat = statSync(path.join(drilled.shadowRoot, ...rel.split("/")));
    assert.equal(shadowStat.ino, payloadStat.ino, `drilled shadow must hardlink immutable object: ${rel}`);
    assert.equal(
      hashedRelSet.has(rel),
      false,
      `verified drill must skip redundant sha256File for same-inode hardlink: ${rel}`,
    );
  }
  for (const rel of allMutableRel) {
    const payloadStat = statSync(path.join(payloadRoot, ...rel.split("/")));
    const shadowStat = statSync(path.join(drilled.shadowRoot, ...rel.split("/")));
    assert.notEqual(shadowStat.ino, payloadStat.ino, `drilled shadow must copy mutable file: ${rel}`);
    assert.equal(hashedRelSet.has(rel), true, `verified drill MUST still sha256File copied/mutable file: ${rel}`);
  }
});

test("negative controls: unverified drill, standalone restore, mutated copied file, and ino===0 always run full sha256File fail-closed", (t) => {
  const fixture = createBackupWorkloadFixture("negative");
  const backupDir = path.join(fixture.root, "backup");
  t.after(() => {
    t.mock.restoreAll();
    removeTempRepository(fixture.root);
  });

  const manifest = createLedgerBackup({ generation: 3, rootInput: fixture.root, backupDir });
  const payloadRoot = path.join(backupDir, "payload");
  const targetGitObjRel = fixture.immutableGitRelPaths[0]!;
  const targetCasObjRel = fixture.casRelPaths[0]!;

  // 1. Unverified drill (alreadyVerified === false) MUST hash immutable hardlinks too.
  const unverifiedHashed: string[] = [];
  const originalWithRead = localRuntimeStateFileSystem.withReadDescriptor;
  t.mock.method(
    localRuntimeStateFileSystem,
    "withReadDescriptor",
    <T>(filePath: string, use: (descriptor: number) => T): T => {
      unverifiedHashed.push(path.resolve(filePath));
      return originalWithRead(filePath, use);
    },
  );
  const unverifiedDrill = drillLedgerBackup({ backupDir, shadowParent: path.join(fixture.root, "shadows-unverified") });
  t.mock.restoreAll();

  assert.ok(
    unverifiedHashed.includes(path.resolve(path.join(payloadRoot, ...targetGitObjRel.split("/")))),
    "unverified drill must hash git objects in payloadRoot",
  );
  assert.ok(
    unverifiedHashed.includes(path.resolve(path.join(unverifiedDrill.shadowRoot, ...targetGitObjRel.split("/")))),
    "unverified drill must hash git objects in shadowRoot",
  );
  assert.ok(
    unverifiedHashed.includes(path.resolve(path.join(unverifiedDrill.shadowRoot, ...targetCasObjRel.split("/")))),
    "unverified drill must hash CAS objects in shadowRoot",
  );

  // 2. Standalone restoreLedgerBackup MUST hash immutable hardlinks too.
  const restoreHashed: string[] = [];
  t.mock.method(
    localRuntimeStateFileSystem,
    "withReadDescriptor",
    <T>(filePath: string, use: (descriptor: number) => T): T => {
      restoreHashed.push(path.resolve(filePath));
      return originalWithRead(filePath, use);
    },
  );
  const restored = restoreLedgerBackup({ backupDir, destinationRoot: path.join(fixture.root, "restored") });
  t.mock.restoreAll();
  assert.ok(
    restoreHashed.includes(path.resolve(path.join(restored.restoredRoot, ...targetGitObjRel.split("/")))),
    "standalone restoreLedgerBackup must hash immutable git objects",
  );

  // 3. Mutating a copied file during verified drill MUST be caught fail-closed (even with identical file size).
  const originalCopy = localLedgerBackupFileSystem.copy;
  t.mock.method(localLedgerBackupFileSystem, "copy", (from: string, to: string, options?: unknown) => {
    Reflect.apply(originalCopy, localLedgerBackupFileSystem, [from, to, options]);
    if (to.endsWith(path.join("notes", "note-00.md"))) {
      const original = readFileSync(to, "utf8");
      writeFileSync(to, "X".repeat(original.length), "utf8");
    }
  });
  assert.throws(
    () =>
      drillLedgerBackup({
        backupDir,
        shadowParent: path.join(fixture.root, "shadows-corrupt-copy"),
        verifiedManifest: manifest,
      }),
    /backup file digest differs: harness\/notes\/note-00\.md/u,
  );
  t.mock.restoreAll();

  // 4. Fail-closed on `ino === 0`: verified drill MUST NOT skip sha256File when filesystem reports ino === 0.
  const zeroInoHashed: string[] = [];
  const originalLstat = localLedgerBackupFileSystem.lstat;
  t.mock.method(localLedgerBackupFileSystem, "lstat", (filePath: string, options?: unknown) => {
    const stat = Reflect.apply(originalLstat, localLedgerBackupFileSystem, [filePath, options]) as
      | ReturnType<typeof originalLstat>
      | undefined;
    if (stat !== undefined && filePath.endsWith(targetGitObjRel.split("/").join(path.sep))) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: 0 });
    }
    return stat;
  });
  t.mock.method(
    localRuntimeStateFileSystem,
    "withReadDescriptor",
    <T>(filePath: string, use: (descriptor: number) => T): T => {
      zeroInoHashed.push(path.resolve(filePath));
      return originalWithRead(filePath, use);
    },
  );
  const zeroInoDrill = drillLedgerBackup({
    backupDir,
    shadowParent: path.join(fixture.root, "shadows-zero-ino"),
    verifiedManifest: manifest,
  });
  t.mock.restoreAll();
  assert.ok(
    zeroInoHashed.includes(path.resolve(path.join(zeroInoDrill.shadowRoot, ...targetGitObjRel.split("/")))),
    "ino === 0 must fail closed to full sha256File verification",
  );

  // 5. Replacing an immutable git object in payloadRoot with same-size corrupt bytes MUST fail unverified drill and restore.
  const payloadGitObj = path.join(payloadRoot, ...targetGitObjRel.split("/"));
  const originalBytes = readFileSync(payloadGitObj, "utf8");
  rmSync(payloadGitObj);
  writeFileSync(payloadGitObj, "Z".repeat(originalBytes.length), "utf8");
  assert.throws(
    () => drillLedgerBackup({ backupDir, shadowParent: path.join(fixture.root, "shadows-corrupt-git") }),
    /backup file digest differs/u,
  );
  assert.throws(
    () => restoreLedgerBackup({ backupDir, destinationRoot: path.join(fixture.root, "restored-corrupt-git") }),
    /backup file digest differs/u,
  );
});

test("staged backup deduplicates mkdir across unchanged staged directories and handles staged dir replaced by file", (t) => {
  const fixture = createBackupWorkloadFixture("staged-mkdir");
  const backupDir = path.join(fixture.root, "backup-staged");
  const swapPath = path.join(fixture.authored, "notes", "swap-entry");
  mkdirSync(swapPath, { recursive: true });
  writeFileSync(path.join(swapPath, "nested.md"), "inside dir\n", "utf8");
  t.after(() => {
    t.mock.restoreAll();
    removeTempRepository(fixture.root);
  });

  const stage = stageLedgerBackup({ rootInput: fixture.root, backupDir });

  // Mutate one file inside staged `notes/` and replace staged dir `swap-entry` with a regular file.
  writeFileSync(path.join(fixture.authored, "notes", "note-00.md"), "updated after stage\n", "utf8");
  removeTempRepository(swapPath);
  writeFileSync(swapPath, "now a regular file\n", "utf8");

  const cutMkdirCalls: string[] = [];
  const originalMkdir = localLedgerBackupFileSystem.mkdir;
  t.mock.method(localLedgerBackupFileSystem, "mkdir", (dirPath: string, options?: unknown) => {
    cutMkdirCalls.push(path.resolve(dirPath));
    return Reflect.apply(originalMkdir, localLedgerBackupFileSystem, [dirPath, options]);
  });

  let capture: { readonly copiedFiles: number; readonly removedFiles: number } | undefined;
  createLedgerBackup({
    generation: 3,
    rootInput: fixture.root,
    backupDir,
    stage,
    onSnapshotCaptured: (captured) => {
      capture = captured;
    },
  });
  t.mock.restoreAll();

  const notesPayloadDir = path.resolve(path.join(backupDir, "payload", "harness", "notes"));
  assert.equal(
    cutMkdirCalls.filter((dir) => dir === notesPayloadDir).length,
    0,
    "already-staged directory must not call mkdir again during cut",
  );
  assert.equal(
    capture?.copiedFiles,
    2,
    "staged cut must copy only note-00.md and swap-entry without re-linking unchanged hardlinked git/CAS objects",
  );
  assert.equal(
    readFileSync(path.join(backupDir, "payload", "harness", "notes", "swap-entry"), "utf8"),
    "now a regular file\n",
  );
});

test(
  "verified drill still verifies symbolic links fail-closed",
  { skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false },
  (t) => {
    const fixture = createBackupWorkloadFixture("symlink");
    const backupDir = path.join(fixture.root, "backup-symlink");
    const linkPath = path.join(fixture.authored, "notes", "dangling-link");
    t.after(() => {
      t.mock.restoreAll();
      removeTempRepository(fixture.root);
    });

    symlinkSync("../missing-target", linkPath);
    const manifest = createLedgerBackup({ generation: 3, rootInput: fixture.root, backupDir });

    const originalSymlink = localLedgerBackupFileSystem.symlink;
    t.mock.method(localLedgerBackupFileSystem, "symlink", (_target: string, dst: string) => {
      originalSymlink("../wrong-target", dst);
    });

    assert.throws(
      () =>
        drillLedgerBackup({
          backupDir,
          shadowParent: path.join(fixture.root, "shadows-bad-link"),
          verifiedManifest: manifest,
        }),
      /backup file digest differs: harness\/notes\/dangling-link/u,
    );
  },
);
