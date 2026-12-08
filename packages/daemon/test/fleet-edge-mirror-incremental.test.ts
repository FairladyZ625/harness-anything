// harness-test-tier: contract
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { localSettings, resolveHarnessLayout, sha256Text, type TaskProjectionQueries } from "@harness-anything/kernel";
import { BASE_BACKUP_ARCHIVE_ROOT } from "@harness-anything/storage";
import type { ReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { materializeFleetMirrorView, type FleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

interface SyntheticDoc {
  path: string;
  blobSha256: string;
  size: number;
  mediaType: string;
  policyId: string | null;
}

interface SyntheticTask {
  taskId: string;
  status: string;
  packagePath: string;
  packageDisposition: "active";
}

function captureAuthoredReads<T>(authoredRoot: string, fn: () => T): { result: T; readPaths: string[] } {
  const normalizedRoot = path.resolve(authoredRoot) + path.sep;
  const readPaths: string[] = [];
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = function trackedReadFileSync(filePath: fs.PathOrFileDescriptor, ...rest: unknown[]) {
    if (typeof filePath === "string") {
      const resolved = path.resolve(filePath);
      if (resolved.startsWith(normalizedRoot)) {
        readPaths.push(resolved.slice(normalizedRoot.length).split(path.sep).join("/"));
      }
    }
    return (originalReadFileSync as (...args: unknown[]) => unknown).call(this, filePath, ...rest) as ReturnType<
      typeof fs.readFileSync
    >;
  } as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    return { result: fn(), readPaths };
  } finally {
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }
}

function writeObjectBlob(replicaRoot: string, ledgerGeneration: number, body: string): { sha: string; size: number } {
  const bytes = Buffer.from(body);
  const sha = sha256Text(body);
  const objectFile = path.join(
    replicaRoot,
    BASE_BACKUP_ARCHIVE_ROOT,
    "store",
    "generations",
    String(ledgerGeneration),
    "objects",
    "sha256",
    sha.slice(0, 2),
    sha.slice(2),
  );
  mkdirSync(path.dirname(objectFile), { recursive: true });
  writeFileSync(objectFile, bytes);
  return { sha, size: bytes.length };
}

function makeSyntheticMirrorFixture(taskCount: number, filesPerTask: number) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "ha-mirror-inc-"));
  const workspaceRoot = path.join(tmpRoot, "workspace");
  const replicaRoot = path.join(tmpRoot, "replica");
  const layout = resolveHarnessLayout(workspaceRoot);
  mkdirSync(layout.authoredRoot, { recursive: true });
  mkdirSync(layout.localRoot, { recursive: true });
  writeFileSync(
    layout.settingsLocalPath,
    JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "in_flight" })),
  );

  const tasks = new Map<string, SyntheticTask>();
  const docsByPrefix = new Map<string, SyntheticDoc[]>();
  const docsByPath = new Map<string, SyntheticDoc>();
  const markerEntries: Record<string, string> = {};
  let projectionDocumentRowsRead = 0,
    projectionSingleDocumentReads = 0;
  const documentsByRevision = new Map<number, SyntheticDoc[]>();
  let pendingDocumentChanges: SyntheticDoc[] = [];

  for (let i = 0; i < taskCount; i++) {
    const taskId = `task_${String(i).padStart(6, "0")}`;
    const pkgPath = `tasks/${taskId}`;
    tasks.set(taskId, { taskId, status: "active", packagePath: pkgPath, packageDisposition: "active" });
    mkdirSync(path.join(layout.authoredRoot, pkgPath), { recursive: true });
    const list: SyntheticDoc[] = [];
    for (let j = 0; j < filesPerTask; j++) {
      const logical = `${pkgPath}/doc_${j}.md`;
      const body = `# ${taskId} doc ${j}\nSynthetic body ${i}-${j}\n`;
      const sha = sha256Text(body);
      const buf = Buffer.from(body);
      writeFileSync(path.join(layout.authoredRoot, logical), buf);
      const doc: SyntheticDoc = {
        path: logical,
        blobSha256: sha,
        size: buf.length,
        mediaType: "text/markdown",
        policyId: null,
      };
      list.push(doc);
      docsByPath.set(logical, doc);
      markerEntries[logical] = sha;
    }
    docsByPrefix.set(`${pkgPath}/`, list);
  }

  const markerPath = path.join(layout.localRoot, "fleet-materialized.json");
  writeFileSync(markerPath, JSON.stringify({ revision: 100, generation: 1, entries: markerEntries }));

  let revision = 100;
  const projection = {
    readDocuments: (prefix: string, opts?: { excludeTaskPackages?: boolean; afterRevision?: number }) => {
      if (opts?.excludeTaskPackages) {
        return {
          status: "ready",
          watermark: revision,
          sourceRevision: revision,
          documents: [],
          page: { nextPath: null },
        };
      }
      const documents =
        opts?.afterRevision === undefined
          ? (docsByPrefix.get(prefix) ?? [])
          : [...documentsByRevision.entries()]
              .filter(([sourceRevision]) => sourceRevision > opts.afterRevision!)
              .flatMap(([, changed]) => changed)
              .filter((document) => document.path.startsWith(prefix));
      projectionDocumentRowsRead += documents.length;
      return {
        status: "ready",
        watermark: revision,
        sourceRevision: revision,
        documents,
        page: { nextPath: null },
      };
    },
    readTaskIndex: (filter?: { status?: string; taskIds?: readonly string[] }) => {
      if (filter?.status) {
        return { rows: [...tasks.values()].filter((row) => row.status === filter.status) };
      }
      if (filter?.taskIds) {
        const set = new Set(filter.taskIds);
        return { rows: [...tasks.values()].filter((row) => set.has(row.taskId)) };
      }
      return { rows: [...tasks.values()] };
    },
    readTaskRelationsBySources: () => ({ rows: [] }),
    readTaskRelationsByTargets: () => ({ rows: [] }),
    taskIdForDocumentPath: (logical: string) => {
      const folder = logical.split("/")[1];
      return folder && tasks.has(folder) ? folder : null;
    },
    readDocument: (logical: string) => {
      projectionSingleDocumentReads += 1;
      return { document: docsByPath.get(logical) ?? null };
    },
  } as unknown as TaskProjectionQueries;

  const makeView = (rev: number): FleetMirrorView => ({
    repoId: "synthetic-repo",
    viewId: "node-edge",
    viewDir: replicaRoot,
    revision: rev,
    schemaGeneration: 1,
    headDigest: `sha256:rev-${rev}`,
    manifestDigest: `sha256:1:${rev}`,
    ledgerGeneration: 1,
    readerProfile: null,
    authorizationShapeDigest: "",
    entries: new Map(),
  });

  const generation = {
    rootDir: replicaRoot,
    projectionPath: path.join(replicaRoot, "projection.sqlite"),
    ledgerPath: path.join(replicaRoot, "ledger.sqlite"),
    metadata: { ledgerGeneration: 1, projectionSchema: 1, position: { history: "h1", sequence: 100, revision: 100 } },
  } as unknown as ReplicaGeneration;

  const updateDoc = (taskId: string, docIndex: number, newBody: string) => {
    const pkgPath = `tasks/${taskId}`;
    const logical = `${pkgPath}/doc_${docIndex}.md`;
    const { sha, size } = writeObjectBlob(replicaRoot, 1, newBody);
    const updated: SyntheticDoc = { path: logical, blobSha256: sha, size, mediaType: "text/markdown", policyId: null };
    docsByPath.set(logical, updated);
    pendingDocumentChanges.push(updated);
    const list = docsByPrefix.get(`${pkgPath}/`) ?? [];
    const idx = list.findIndex((d) => d.path === logical);
    if (idx >= 0) list[idx] = updated;
    else list.push(updated);
    docsByPrefix.set(`${pkgPath}/`, list);
    return logical;
  };

  const addTask = (taskId: string, body: string) => {
    const pkgPath = `tasks/${taskId}`;
    tasks.set(taskId, { taskId, status: "active", packagePath: pkgPath, packageDisposition: "active" });
    return updateDoc(taskId, 0, body);
  };

  const setTaskStatus = (taskId: string, status: string) => {
    const existing = tasks.get(taskId);
    if (existing) existing.status = status;
  };

  const advanceRevision = () => {
    revision += 1;
    documentsByRevision.set(revision, pendingDocumentChanges);
    pendingDocumentChanges = [];
    return revision;
  };

  return {
    tmpRoot,
    workspaceRoot,
    replicaRoot,
    layout,
    projection,
    generation,
    makeView,
    updateDoc,
    addTask,
    setTaskStatus,
    advanceRevision,
    resetProjectionReadCounts: () => {
      projectionDocumentRowsRead = 0;
      projectionSingleDocumentReads = 0;
    },
    projectionReadCounts: () => ({ projectionDocumentRowsRead, projectionSingleDocumentReads }),
  };
}

test("anti-regression gate: incremental mirror cut never scans unrelated tasks on empty change, single update, add, or revoke", () => {
  const f = makeSyntheticMirrorFixture(200, 3);
  try {
    // 1. Empty changedPaths with no diff -> 0 readFileSync on any tasks/task_* file.
    const empty = captureAuthoredReads(f.layout.authoredRoot, () =>
      materializeFleetMirrorView(f.workspaceRoot, f.makeView(100), f.projection, f.generation, { changedPaths: [] }),
    );
    assert.deepEqual(empty.result.dirtyPaths, []);
    assert.deepEqual(empty.result.settlements, []);
    assert.deepEqual(empty.readPaths, [], "changedPaths=[] with no diff must perform 0 readFileSync on tasks/task_*");

    // 2. Single task document update -> only that 1 file is read/updated; 0 reads on other 199 tasks.
    const updatedPath = f.updateDoc("task_000001", 0, "# task_000001 doc 0 updated\n");
    const rev1 = f.advanceRevision();
    const singleUpdate = captureAuthoredReads(f.layout.authoredRoot, () =>
      materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev1), f.projection, f.generation, {
        changedPaths: [updatedPath],
      }),
    );
    assert.deepEqual(singleUpdate.result.dirtyPaths, []);
    assert.deepEqual(singleUpdate.readPaths, [updatedPath], "single-task update must only read that changed file");
    assert.equal(readFileSync(path.join(f.layout.authoredRoot, updatedPath), "utf8"), "# task_000001 doc 0 updated\n");

    // 3. New task added via lifecycle event with changedPaths=[] -> diff captures new task, 0 reads on unrelated tasks.
    const newPath = f.addTask("task_999999", "# newly active task\n");
    const rev2 = f.advanceRevision();
    const added = captureAuthoredReads(f.layout.authoredRoot, () =>
      materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev2), f.projection, f.generation, { changedPaths: [] }),
    );
    assert.deepEqual(added.result.dirtyPaths, []);
    assert.deepEqual(added.readPaths, [], "newly added missing file needs 0 readFileSync on unrelated tasks");
    assert.equal(readFileSync(path.join(f.layout.authoredRoot, newPath), "utf8"), "# newly active task\n");

    // 4. Single task transitions to done under in_flight policy with changedPaths=[] -> only that task's 3 files are read & revoked.
    f.setTaskStatus("task_000002", "done");
    const rev3 = f.advanceRevision();
    const revoked = captureAuthoredReads(f.layout.authoredRoot, () =>
      materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev3), f.projection, f.generation, { changedPaths: [] }),
    );
    assert.deepEqual(revoked.result.dirtyPaths, []);
    assert.deepEqual(
      revoked.readPaths.sort(),
      ["tasks/task_000002/doc_0.md", "tasks/task_000002/doc_1.md", "tasks/task_000002/doc_2.md"],
      "revoking a done task must only read that task's files, never unrelated tasks",
    );
    assert.equal(existsSync(path.join(f.layout.authoredRoot, "tasks/task_000002")), false);
    assert.ok(existsSync(path.join(f.layout.authoredRoot, "tasks/task_000003/doc_0.md")));

    // 5. Same-byte-length local tamper on a task document updated by center -> surfaces dirtyPaths and preserves local edit.
    const targetPath = "tasks/task_000004/doc_0.md";
    const originalContent = readFileSync(path.join(f.layout.authoredRoot, targetPath), "utf8");
    const tamperedSameLength = "X" + originalContent.slice(1);
    assert.equal(Buffer.byteLength(tamperedSameLength), Buffer.byteLength(originalContent));
    writeFileSync(path.join(f.layout.authoredRoot, targetPath), tamperedSameLength);

    f.updateDoc("task_000004", 0, "# center new content for task_000004\n");
    const rev4 = f.advanceRevision();
    const conflict = captureAuthoredReads(f.layout.authoredRoot, () =>
      materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev4), f.projection, f.generation, { changedPaths: [] }),
    );
    assert.deepEqual(conflict.result.dirtyPaths, [targetPath], "same-byte-length local tamper must trigger dirtyPaths");
    assert.deepEqual(conflict.readPaths, [targetPath], "conflict check must still only touch the changed file");
    assert.equal(readFileSync(path.join(f.layout.authoredRoot, targetPath), "utf8"), tamperedSameLength);
  } finally {
    removeTempRepository(f.tmpRoot);
  }
});

test("anti-regression gate: 10,000-file synthetic mirror incremental confirmation stays O(delta) with 0 unrelated disk reads or hashes", () => {
  const f = makeSyntheticMirrorFixture(2000, 5); // 10,000 files
  const measureHashes = <T>(fn: () => T): { result: T; hashCalls: number } => {
    let hashCalls = 0;
    const originalDigest = crypto.Hash.prototype.digest;
    crypto.Hash.prototype.digest = function countedDigest(...args: Parameters<typeof originalDigest>) {
      hashCalls += 1;
      return originalDigest.apply(this, args);
    } as typeof originalDigest;
    try {
      return { result: fn(), hashCalls };
    } finally {
      crypto.Hash.prototype.digest = originalDigest;
    }
  };
  try {
    // 1. Empty replica-confirmed on 10,000-file tree -> 0 readFileSync, 0 sha256 calls.
    const empty = measureHashes(() =>
      captureAuthoredReads(f.layout.authoredRoot, () =>
        materializeFleetMirrorView(f.workspaceRoot, f.makeView(100), f.projection, f.generation, { changedPaths: [] }),
      ),
    );
    assert.deepEqual(empty.result.result.dirtyPaths, []);
    assert.deepEqual(
      empty.result.readPaths,
      [],
      "10k-file empty confirmation must perform 0 readFileSync on tasks/task_*",
    );
    assert.equal(empty.hashCalls, 0, "10k-file empty confirmation must perform 0 sha256 hashes");

    // 2. Single-task document update on 10,000-file tree -> exactly 1 readFileSync, 1 sha256 call.
    const updatedPath = f.updateDoc("task_000001", 0, "# updated single file on 10k tree\n");
    const rev1 = f.advanceRevision();
    const single = measureHashes(() =>
      captureAuthoredReads(f.layout.authoredRoot, () =>
        materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev1), f.projection, f.generation, {
          changedPaths: [updatedPath],
        }),
      ),
    );
    assert.deepEqual(single.result.result.dirtyPaths, []);
    assert.deepEqual(
      single.result.readPaths,
      [updatedPath],
      "10k-file single update must read only the 1 changed file",
    );
    assert.equal(single.hashCalls, 1, "10k-file single update must hash only the 1 changed file");

    // 3. A node policy reconciliation must resolve only the changed task package, not all 10,000 documents.
    for (let docIndex = 0; docIndex < 5; docIndex += 1)
      f.updateDoc("task_000002", docIndex, `# task_000002 doc ${docIndex} changed\nSynthetic body 2-${docIndex}\n`);
    f.setTaskStatus("task_000002", "done");
    const rev2 = f.advanceRevision();
    writeFileSync(
      f.layout.settingsLocalPath,
      JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "include_done" })),
    );
    f.resetProjectionReadCounts();
    const revoked = measureHashes(() =>
      captureAuthoredReads(f.layout.authoredRoot, () =>
        materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev2), f.projection, f.generation, {
          request: { reconcileNodePolicy: true },
          previousPolicy: "in_flight",
        }),
      ),
    );
    assert.deepEqual(revoked.result.result.dirtyPaths, []);
    assert.deepEqual(f.projectionReadCounts(), { projectionDocumentRowsRead: 10, projectionSingleDocumentReads: 0 });
    assert.equal(
      revoked.result.result.settlements.length,
      5,
      "the changed-document delta and newly eligible package together touch only those five rows twice",
    );

    writeFileSync(
      f.layout.settingsLocalPath,
      JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "in_flight" })),
    );
    f.resetProjectionReadCounts();
    const removed = measureHashes(() =>
      captureAuthoredReads(f.layout.authoredRoot, () =>
        materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev2), f.projection, f.generation, {
          request: { reconcileNodePolicy: true },
          previousPolicy: "include_done",
        }),
      ),
    );
    assert.deepEqual(removed.result.result.dirtyPaths, []);
    assert.equal(removed.result.result.settlements.length, 5);
    assert.deepEqual(f.projectionReadCounts(), { projectionDocumentRowsRead: 0, projectionSingleDocumentReads: 0 });
    assert.equal(
      removed.result.readPaths.length,
      5,
      "policy reconciliation must inspect exactly the five revoked files",
    );
    assert.equal(removed.hashCalls, 5, "policy reconciliation must hash only the five revoked files");
    assert.equal(existsSync(path.join(f.layout.authoredRoot, "tasks/task_000002/doc_0.md")), false);

    // 4. Returning to include_done restores just the five newly eligible documents from replica blobs.
    writeFileSync(
      f.layout.settingsLocalPath,
      JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "include_done" })),
    );
    f.resetProjectionReadCounts();
    const restored = measureHashes(() =>
      captureAuthoredReads(f.layout.authoredRoot, () =>
        materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev2), f.projection, f.generation, {
          request: { reconcileNodePolicy: true },
          previousPolicy: "in_flight",
        }),
      ),
    );
    assert.deepEqual(restored.result.result.dirtyPaths, []);
    assert.deepEqual(f.projectionReadCounts(), { projectionDocumentRowsRead: 5, projectionSingleDocumentReads: 0 });
    assert.deepEqual(restored.result.result.settlements.map(({ path: logical }) => logical).sort(), [
      "tasks/task_000002/doc_0.md",
      "tasks/task_000002/doc_1.md",
      "tasks/task_000002/doc_2.md",
      "tasks/task_000002/doc_3.md",
      "tasks/task_000002/doc_4.md",
    ]);
    assert.deepEqual(restored.result.readPaths, []);
    assert.equal(restored.hashCalls, 0, "restoring five terminal files must not hash any existing files");
    assert.ok(existsSync(path.join(f.layout.authoredRoot, "tasks/task_000002/doc_0.md")));
    assert.equal(
      readFileSync(path.join(f.layout.authoredRoot, "tasks/task_000002/doc_0.md"), "utf8"),
      "# task_000002 doc 0 changed\nSynthetic body 2-0\n",
    );

    const changedActivePath = f.updateDoc("task_000001", 0, "# changed active task document\n"),
      changedRevision = f.advanceRevision();
    f.resetProjectionReadCounts();
    const syncedActive = measureHashes(() =>
      captureAuthoredReads(f.layout.authoredRoot, () =>
        materializeFleetMirrorView(f.workspaceRoot, f.makeView(changedRevision), f.projection, f.generation, {
          request: { reconcileNodePolicy: true },
          previousPolicy: "include_done",
        }),
      ),
    );
    assert.deepEqual(syncedActive.result.result.dirtyPaths, []);
    assert.deepEqual(f.projectionReadCounts(), { projectionDocumentRowsRead: 1, projectionSingleDocumentReads: 0 });
    assert.deepEqual(syncedActive.result.readPaths, [changedActivePath]);
    assert.equal(syncedActive.hashCalls, 1);
    assert.equal(
      readFileSync(path.join(f.layout.authoredRoot, changedActivePath), "utf8"),
      "# changed active task document\n",
    );
  } finally {
    removeTempRepository(f.tmpRoot);
  }
});

test("anti-regression gate: in_flight and none edge doc materialize --all honors node policy without inflating done tasks or triggering auto-sync revoke loops", () => {
  const f = makeSyntheticMirrorFixture(10, 2);
  try {
    // Seed 5 historical done tasks in the replica projection (not present in workspace mirror or marker).
    const donePaths: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const doneId = `task_done_${String(i).padStart(4, "0")}`;
      const logical = f.addTask(doneId, `# ${doneId} historical done plan\n`);
      f.setTaskStatus(doneId, "done");
      donePaths.push(logical);
    }
    // Remove one active in-flight file locally to verify preview and --all restore it.
    const missingActive = "tasks/task_000001/doc_0.md";
    const missingFull = path.join(f.layout.authoredRoot, missingActive);
    f.updateDoc("task_000001", 0, "# restored active body\n");
    fs.unlinkSync(missingFull);

    const rev1 = f.advanceRevision();
    // 1. Bare preview (`request: { preview: true }`) under in_flight must NOT propose restoring historical done tasks.
    const preview = materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev1), f.projection, f.generation, {
      request: { preview: true },
    });
    assert.deepEqual(
      preview.settlements.map((s) => s.path),
      [missingActive],
      "in_flight preview must only surface missing/drifted in_flight files, never historical done tasks",
    );
    assert.equal(existsSync(missingFull), false);

    // 2. `doc materialize --all` (`request: {}`) under in_flight restores missing in_flight file without inflating done tasks.
    const all = materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev1), f.projection, f.generation, {
      request: {},
    });
    assert.deepEqual(
      all.settlements.map((s) => s.path),
      [missingActive],
      "in_flight --all must restore only policy-included documents",
    );
    assert.equal(readFileSync(missingFull, "utf8"), "# restored active body\n");
    for (const donePath of donePaths) {
      assert.equal(
        existsSync(path.join(f.layout.authoredRoot, donePath)),
        false,
        `in_flight --all must not materialize historical done file ${donePath}`,
      );
    }
    const markerAfterAll = JSON.parse(
      readFileSync(path.join(f.layout.localRoot, "fleet-materialized.json"), "utf8"),
    ) as { entries: Record<string, string> };
    for (const donePath of donePaths) {
      assert.equal(
        Object.hasOwn(markerAfterAll.entries, donePath),
        false,
        `fleet-materialized.json must not inflate with done path ${donePath}`,
      );
    }

    // 3. Subsequent automatic sync (`request: undefined`) must be a zero-settlement no-op (no revoke storm).
    const rev2 = f.advanceRevision();
    const nextPull = materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev2), f.projection, f.generation, {
      changedPaths: [],
    });
    assert.deepEqual(nextPull.settlements, [], "automatic sync after in_flight --all must not prune anything");
    assert.deepEqual(nextPull.dirtyPaths, []);

    // 4. Explicit --task / --path selection (`request: { paths: [...] }`) still restores a requested historical done file.
    const explicitDone = donePaths[0]!;
    const explicit = materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev2), f.projection, f.generation, {
      request: { paths: [explicitDone] },
    });
    assert.deepEqual(
      explicit.settlements.map((s) => s.path),
      [explicitDone],
    );
    assert.ok(existsSync(path.join(f.layout.authoredRoot, explicitDone)));
    assert.equal(existsSync(path.join(f.layout.authoredRoot, donePaths[1]!)), false);

    // 5. Under policy="none", `doc materialize --all` must not inflate historical done tasks either.
    writeFileSync(f.layout.settingsLocalPath, JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "none" })));
    const noneAll = materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev2), f.projection, f.generation, {
      request: {},
    });
    assert.equal(
      noneAll.settlements.some((s) => s.action !== "delete"),
      false,
      "policy=none --all must not write historical done documents",
    );
    for (const donePath of donePaths.slice(1)) {
      assert.equal(existsSync(path.join(f.layout.authoredRoot, donePath)), false);
    }
  } finally {
    removeTempRepository(f.tmpRoot);
  }
});
