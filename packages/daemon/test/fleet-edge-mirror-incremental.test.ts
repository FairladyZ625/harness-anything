// harness-test-tier: contract
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { localSettings, resolveHarnessLayout, sha256Text, type TaskProjectionQueries } from "@harness-anything/kernel";
import {
  validateCurrentAgentRuntimeEvent,
  type RuntimeSession,
} from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import { BASE_BACKUP_ARCHIVE_ROOT } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { readFleetEdgeConfig, writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { materializeFleetMirrorView, type FleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import {
  createFleetEdgeRuntimeControlConsumer,
  extractRemoteControlRequest,
  type RemoteRuntimeControlEvent,
} from "../src/daemon-host/fleet-edge-runtime-control.ts";
import { migrateFleetEdgeWorkspace } from "../src/daemon-host/fleet-edge-workspace-migration.ts";
import {
  serializeSchema,
  validateDaemonGuiCommandReceipt,
} from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";
import {
  consumeRemoteQueuedSteersOnEdge,
  discoverStoppedEdgeQueuedSteerTriggers,
} from "../src/daemon-host/runtime-remote-queued-steer.ts";
import { createActiveRuntime } from "../src/daemon-host/runtime-spawn-active.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import { steerRuntime } from "../src/daemon-host/runtime-spawn-control.ts";
import { readRuntimeSteerVersion } from "../src/daemon-host/runtime-steer-target.ts";
import type { ReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";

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

test("anti-regression gate: 10,000-file synthetic mirror policy reconciliation avoids unrelated document reads and hashes", () => {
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

const steerActor = { principal: { personId: "person-owner" }, executor: null } as const;

function baseSession(runtimeSessionId = "runtime_aaaaaaaaaaaaaaaaaaaaaaaa"): RuntimeSession {
  return {
    runtimeSessionId,
    instanceId: "instance-1",
    installationId: "install-1",
    kindId: "codex",
    definitionSnapshotRef: "artifact:runtime-definition/sha256/" + "a".repeat(64),
    providerSessionId: "thread-1",
    transcriptRef: "provider:codex/thread-1",
    launchGeneration: 1,
    liveness: "live",
    attachable: true,
    taskBindings: [],
    outcome: null,
    exitCode: null,
    resultRef: null,
    lastObservedAt: "2026-11-21T02:00:00.000Z",
  };
}

function livenessSteerControlEvent(overrides: {
  readonly runtimeSessionId?: string;
  readonly dispatchId?: string;
  readonly controlRequestId?: string;
  readonly opId?: string;
  readonly targetNodeId?: string;
  readonly prompt?: string;
  readonly workspaceRevision?: number;
  readonly expected?: { readonly dispatchId?: string; readonly version?: number };
}): Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> {
  const runtimeSessionId = overrides.runtimeSessionId ?? "runtime_aaaaaaaaaaaaaaaaaaaaaaaa",
    controlRequestId = overrides.controlRequestId ?? "ctrl-steer-1",
    opId = overrides.opId ?? `op-steer-${runtimeSessionId}-${controlRequestId}`;
  return {
    schema: "agent-runtime-event/v1",
    eventId: `event-${opId}`,
    workspaceRevision: overrides.workspaceRevision ?? 11,
    opId,
    type: "runtime_session_liveness_changed",
    actor: steerActor,
    source: "local",
    occurredAt: "2026-11-21T02:01:00.000Z",
    payload: {
      runtimeSessionId,
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId,
        targetNodeId: overrides.targetNodeId ?? "node-a",
        dispatchId: overrides.dispatchId ?? "dispatch_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: overrides.prompt ?? "Pivot to verification.",
        ...(overrides.expected !== undefined ? { expected: overrides.expected } : {}),
      },
    },
  };
}

function makePagedReader(events: readonly RemoteRuntimeControlEvent[]) {
  const calls: Array<{ readonly sessionId: string; readonly afterRevision: number; readonly limit: number }> = [];
  const readControlEventsPage = async (
    runtimeSessionId: string,
    afterRevision: number,
    limit: number,
  ): Promise<readonly RemoteRuntimeControlEvent[]> => {
    calls.push({ sessionId: runtimeSessionId, afterRevision, limit });
    return events
      .filter((event) => event.payload.runtimeSessionId === runtimeSessionId && event.workspaceRevision > afterRevision)
      .sort((left, right) => left.workspaceRevision - right.workspaceRevision)
      .slice(0, limit);
  };
  return { calls, readControlEventsPage };
}

test("F-7C2A9E41: task-target steer on remote/edge dispatch never enqueues or spawns locally on center and forwards optional mode", async (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "ha-f7c2a9e41-"));
  t.after(() => removeTempRepository(rootDir));

  const taskId = "task_a10000000000000000000001",
    codexDispatchId = "dispatch_a10000000000000000000001",
    codexSessionId = "runtime_a10000000000000000000001",
    agyDispatchId = "dispatch_a20000000000000000000002",
    agySessionId = "runtime_a20000000000000000000002",
    exitedDispatchId = "dispatch_a30000000000000000000003",
    exitedSessionId = "runtime_a30000000000000000000003";

  const makeRemoteDispatchEvent = (input: {
    readonly dispatchId: string;
    readonly runtimeSessionId: string;
    readonly kindId: "codex" | "agy";
  }) => ({
    schema: "agent-runtime-event/v1" as const,
    eventId: `evt-${input.dispatchId}`,
    workspaceRevision: 10,
    opId: `op-${input.dispatchId}`,
    type: "runtime_dispatch_requested" as const,
    actor: steerActor,
    source: { kind: "node" as const, nodeId: "node-edge-1" },
    occurredAt: "2026-11-27T00:00:00.000Z",
    payload: {
      dispatchId: input.dispatchId,
      runtimeSessionId: input.runtimeSessionId,
      taskId,
      instanceId: `inst-${input.kindId}`,
      installationId: `install-${input.kindId}`,
      kindId: input.kindId,
      dispatchKey: `key-${input.dispatchId}`,
      definitionSnapshotRef: "artifact:runtime-definition/sha256/" + "a".repeat(64),
      definitionSnapshot: {
        schema: "agent-definition-snapshot/v1" as const,
        configVersion: 1,
        instanceId: `inst-${input.kindId}`,
        installationId: `install-${input.kindId}`,
        kindId: input.kindId,
        providerId: input.kindId === "codex" ? "openai" : "google",
        model: input.kindId === "codex" ? "gpt-5.6-sol" : "gemini-4-neon",
        reasoningEffort: "high",
        endpointKind: "official" as const,
        baseUrlHash: null,
        authMode: "subscription" as const,
      },
      agentId: "sol-worker",
      role: "worker",
    },
  });

  const dispatches = new Map([
    [
      codexDispatchId,
      makeRemoteDispatchEvent({ dispatchId: codexDispatchId, runtimeSessionId: codexSessionId, kindId: "codex" }),
    ],
    [
      agyDispatchId,
      makeRemoteDispatchEvent({ dispatchId: agyDispatchId, runtimeSessionId: agySessionId, kindId: "agy" }),
    ],
    [
      exitedDispatchId,
      makeRemoteDispatchEvent({ dispatchId: exitedDispatchId, runtimeSessionId: exitedSessionId, kindId: "codex" }),
    ],
  ]);

  let latestDispatchId = codexDispatchId;
  let replayRemoteSteerEvent = false;
  const publishedEvents: Array<{ readonly type: string; readonly payload: Record<string, unknown> }> = [];
  const storeAppends: unknown[] = [];
  const scheduledCallbacks: unknown[] = [];
  const localContinuationSpawns: unknown[] = [];

  const inboxItems: Array<Record<string, unknown>> = [];
  const projection = {
    read: (id: string) => ({
      status: "ready" as const,
      watermark: 20,
      sourceRevision: 20,
      snapshot: { task: id === taskId ? { taskId, status: "active", taskClass: "task", metadata: {} } : null },
    }),
    readInbox: () => ({ status: "ready" as const, watermark: 20, sourceRevision: 20, items: [], nextCursor: null }),
    apply: (event: { readonly type?: string; readonly payload?: Record<string, unknown> }) => {
      if (event.type === "inbox_item_enqueued" && event.payload) inboxItems.push(event.payload);
    },
    readLatestRuntimeDispatchesByTaskIds: (ids: readonly string[]) =>
      ids.includes(taskId) ? [dispatches.get(latestDispatchId)!] : [],
    readTaskExists: (id: string) => id === taskId,
    readRuntimeDispatchById: (dispatchId: string) => {
      const event = dispatches.get(dispatchId);
      return event ? { event } : null;
    },
    readRuntimeDispatch: (sessionId: string) =>
      [...dispatches.values()].find((event) => event.payload.runtimeSessionId === sessionId) ?? null,
    readRuntimeSession: (sessionId: string) => {
      if (sessionId === codexSessionId) return baseSession(codexSessionId);
      if (sessionId === agySessionId) return { ...baseSession(agySessionId), kindId: "agy" as const };
      if (sessionId === exitedSessionId)
        return { ...baseSession(exitedSessionId), liveness: "exited" as const, outcome: "succeeded" as const };
      return null;
    },
    readDispatchLifecycle: (query: { readonly runtimeSessionId?: string }) => {
      const sessionId = query.runtimeSessionId ?? codexSessionId;
      const isExited = sessionId === exitedSessionId;
      const dispatch = [...dispatches.values()].find((event) => event.payload.runtimeSessionId === sessionId)!;
      return {
        status: "ready" as const,
        watermark: 20,
        sourceRevision: 20,
        rows: [
          {
            attempt: {
              dispatchId: dispatch.payload.dispatchId,
              runtimeSessionId: sessionId,
              kindId: dispatch.payload.kindId,
              phase: isExited ? "settled" : "running",
              process: isExited ? "exited" : "alive",
              stopProof: isExited ? "proven_stopped" : "none",
              outcome: isExited ? "succeeded" : null,
              fence: { verified: true, owner: "node:node-edge-1" },
            },
            policy: { processAlive: !isExited, canSteer: !isExited, attemptSettled: isExited, groupSettled: isExited },
            controlLeafDispatchId: dispatch.payload.dispatchId,
          },
        ],
      };
    },
    readRuntimeSessionEventsByType: () => [],
  };

  const centerContext = {
    input: {
      repoId: "repo-remote-steer",
      rootDir,
      now: () => "2026-11-27T00:05:00.000Z",
      schedule: (work: () => void | Promise<void>) => {
        scheduledCallbacks.push(work);
      },
      store: () => ({
        readHead: () => ({ revision: 20 }),
        readEvent: () => null,
        append: (entry: unknown) => {
          storeAppends.push(entry);
          return { revision: 21 };
        },
      }),
      commitRuntimeInboxBundles: async (bundles: readonly unknown[]) => {
        storeAppends.push(...bundles);
        return { revision: 21 + storeAppends.length };
      },
      projection: () => projection,
    },
    processes: new Map(),
    requiredRuntimeProjection: () => projection,
    requiredRuntimeStore: () => ({
      readHead: () => ({ revision: 20 }),
      readEvent: () => (replayRemoteSteerEvent ? { workspaceRevision: 21 } : null),
      append: (entry: unknown) => {
        storeAppends.push(entry);
        return { revision: 21 };
      },
    }),
    publishRuntimeEvent: async (type: string, payload: Record<string, unknown>) => {
      publishedEvents.push({ type, payload });
      return { receipt: { outcome: "applied", revision: 21 } };
    },
    spawnQueuedSteerTurn: async (payload: unknown) => {
      localContinuationSpawns.push(payload);
      return { dispatchId: "dispatch_should_never_spawn" };
    },
    runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as unknown as RuntimeSpawnerContext;

  const autoReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "auto", prompt: "Focus on remote package A." },
    { actor: steerActor, source: "local" },
  );
  assert.equal(autoReceipt.ok, true);
  assert.equal(autoReceipt.detail, "steer_requested");
  assert.equal(autoReceipt.targetNodeId, "node-edge-1");
  assert.equal(storeAppends.length, 0, "must never enqueue into center inbox for a remote edge dispatch");
  assert.equal(scheduledCallbacks.length, 0, "must never schedule center-local continuation consumer");
  assert.equal(localContinuationSpawns.length, 0);
  assert.equal(publishedEvents.length, 1);
  assert.equal(publishedEvents[0]!.type, "runtime_session_liveness_changed");
  const autoControl = publishedEvents[0]!.payload.controlRequest as Record<string, unknown>;
  assert.equal(autoControl.action, "steer");
  assert.equal(autoControl.targetNodeId, "node-edge-1");
  assert.equal(autoControl.dispatchId, codexDispatchId);
  assert.equal(autoControl.mode, "auto");

  const interruptReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "interrupt", prompt: "Abort current sub-step." },
    { actor: steerActor, source: "local" },
  );
  assert.equal(interruptReceipt.detail, "steer_requested");
  assert.equal((publishedEvents[1]!.payload.controlRequest as Record<string, unknown>).mode, "interrupt");

  const remoteQueueReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "queue", prompt: "Queue on remote." },
    { actor: steerActor, source: "local" },
  );
  assert.equal(remoteQueueReceipt.ok, true);
  assert.equal(remoteQueueReceipt.outcome, "queued");
  assert.equal(remoteQueueReceipt.mode, "queue");
  assert.equal(remoteQueueReceipt.targetNodeId, "node-edge-1");
  assert.equal(remoteQueueReceipt.inboxId, `task:${taskId}`);
  assert.equal(storeAppends.length, 1, "Center must persist queued steer into task:<id> Inbox");
  assert.equal(publishedEvents.length, 3, "Center must emit Fleet control notification for owning targetNodeId");
  assert.equal((publishedEvents[2]!.payload.controlRequest as Record<string, unknown>).mode, "queue");
  assert.equal((publishedEvents[2]!.payload.controlRequest as Record<string, unknown>).targetNodeId, "node-edge-1");
  assert.equal(
    scheduledCallbacks.length,
    0,
    "Center must never schedule center-local continuation consumer for remote edge",
  );
  assert.equal(localContinuationSpawns.length, 0);

  latestDispatchId = agyDispatchId;
  for (const mode of ["auto", "queue"] as const) {
    const agyReceipt = await steerRuntime(
      centerContext,
      { taskId, mode, prompt: `Steer remote agy (${mode}).` },
      { actor: steerActor, source: "local" },
    );
    assert.equal(agyReceipt.ok, true);
    assert.equal(agyReceipt.outcome, "queued");
    assert.equal(agyReceipt.targetNodeId, "node-edge-1");
  }
  assert.equal(scheduledCallbacks.length, 0);
  assert.equal(localContinuationSpawns.length, 0);

  latestDispatchId = exitedDispatchId;
  const exitedAutoReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "auto", prompt: "After remote exit." },
    { actor: steerActor, source: "local" },
  );
  assert.equal(exitedAutoReceipt.ok, true);
  assert.equal(exitedAutoReceipt.outcome, "queued");
  assert.equal(exitedAutoReceipt.targetNodeId, "node-edge-1");
  assert.equal(scheduledCallbacks.length, 0);
  assert.equal(localContinuationSpawns.length, 0);

  await assert.rejects(
    () =>
      steerRuntime(
        centerContext,
        { taskId, mode: "interrupt", prompt: "Cannot interrupt exited." },
        { actor: steerActor, source: "local" },
      ),
    { code: "runtime_steer_unavailable" },
  );

  replayRemoteSteerEvent = true;
  const replayReceipt = await steerRuntime(
    centerContext,
    { taskId, mode: "auto", prompt: "Replay the recorded remote request.", idempotencyKey: "ctrl-recorded" },
    { actor: steerActor, source: "local" },
  );
  assert.equal(replayReceipt.outcome, "no_changes");
  assert.equal(replayReceipt.acceptance, null);
  assert.equal(replayReceipt.status, "settled_no_write");
  assert.doesNotThrow(
    () => serializeSchema(replayReceipt, validateDaemonGuiCommandReceipt),
    "a replayed center receipt for an edge runtime must satisfy command-receipt/v2",
  );
});

test("F-7C2A9E41: edge control consumer preserves optional mode and accepts each steer mode with a valid receipt", async (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "ha-f7c2a9e41-edge-"));
  t.after(() => removeTempRepository(rootDir));

  const sessionId = "runtime_b10000000000000000000001",
    dispatchId = "dispatch_b10000000000000000000001";
  const legacyNoMode = livenessSteerControlEvent({
    runtimeSessionId: sessionId,
    dispatchId,
    controlRequestId: "ctrl-no-mode",
    opId: "op-no-mode",
    targetNodeId: "node-a",
    prompt: "Legacy frame without mode.",
    workspaceRevision: 11,
  });
  const withAutoMode: Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> = {
    ...livenessSteerControlEvent({
      runtimeSessionId: sessionId,
      dispatchId,
      controlRequestId: "ctrl-auto-mode",
      opId: "op-auto-mode",
      targetNodeId: "node-a",
      prompt: "Frame with explicit auto mode.",
      workspaceRevision: 12,
    }),
    payload: {
      runtimeSessionId: sessionId,
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId: "ctrl-auto-mode",
        targetNodeId: "node-a",
        dispatchId,
        prompt: "Frame with explicit auto mode.",
        mode: "auto",
      },
    },
  };
  const withQueueMode: Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> = {
    ...withAutoMode,
    eventId: "event-op-queue-mode",
    opId: "op-queue-mode",
    workspaceRevision: 13,
    payload: {
      runtimeSessionId: sessionId,
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId: "ctrl-queue-mode",
        targetNodeId: "node-a",
        dispatchId,
        prompt: "Frame with queue mode.",
        mode: "queue",
      },
    },
  };
  const withInterruptMode: Extract<RemoteRuntimeControlEvent, { readonly type: "runtime_session_liveness_changed" }> = {
    ...withAutoMode,
    eventId: "event-op-interrupt-mode",
    opId: "op-interrupt-mode",
    workspaceRevision: 14,
    payload: {
      runtimeSessionId: sessionId,
      liveness: "live",
      controlRequest: {
        action: "steer",
        controlRequestId: "ctrl-interrupt-mode",
        targetNodeId: "node-a",
        dispatchId,
        prompt: "Frame with interrupt mode.",
        mode: "interrupt",
      },
    },
  };

  assert.deepEqual(validateCurrentAgentRuntimeEvent(legacyNoMode), []);
  assert.deepEqual(validateCurrentAgentRuntimeEvent(withAutoMode), []);
  assert.deepEqual(validateCurrentAgentRuntimeEvent(withQueueMode), []);
  assert.deepEqual(validateCurrentAgentRuntimeEvent(withInterruptMode), []);
  assert.equal(extractRemoteControlRequest(legacyNoMode)?.kind, "steer");
  assert.equal((extractRemoteControlRequest(legacyNoMode) as { mode?: string }).mode, undefined);
  assert.equal((extractRemoteControlRequest(withAutoMode) as { mode?: string }).mode, "auto");
  assert.equal((extractRemoteControlRequest(withQueueMode) as { mode?: string }).mode, "queue");
  assert.equal((extractRemoteControlRequest(withInterruptMode) as { mode?: string }).mode, "interrupt");

  openDispatchStream(rootDir, {
    dispatchId,
    runtimeSessionId: sessionId,
    taskId: "task_b10000000000000000000001",
    executionId: "exe_b10000000000000000000001",
    instanceId: "inst-codex",
    kindId: "codex",
    model: "gpt-5.6-sol",
    cwd: rootDir,
    startedAt: "2026-11-27T00:00:00.000Z",
    binding: { actor: steerActor, source: { kind: "node", nodeId: "node-a" } },
  });
  const active = createActiveRuntime({
    process: {
      pid: syntheticStoppedPid(),
      onOutput: () => undefined,
      onErrorOutput: () => undefined,
      onExit: () => undefined,
      terminate: () => undefined,
    },
    dispatchId,
    runtimeSessionId: sessionId,
    dispatchOpId: "op-disp-edge-mode",
    instanceId: "inst-codex",
    kindId: "codex",
    resolvedProviderDirectory: null,
    permissionMode: null,
    agent: null,
    role: "worker",
    delegatedBy: null,
    squadId: null,
    publicationOwner: "runtime",
    parentRuntimeSessionId: null,
    binding: { actor: steerActor, source: { kind: "node", nodeId: "node-a" } },
    task: { taskId: "task_b10000000000000000000001", executionId: "exe_b10000000000000000000001", leaseVersion: 1 },
    decisionReviewTarget: null,
    schedule: null,
    cwd: rootDir,
    prompt: "edge codex worker",
    onExitCommand: null,
    model: "gpt-5.6-sol",
    reasoningEffort: null,
    fast: false,
    tokenLimit: null,
    stallTimeoutMs: 60_000,
    lastProgressAtMs: Date.now(),
    steerReceiptCapable: true,
    startedAt: "2026-11-27T00:00:00.000Z",
    stream: {} as never,
    resumeProviderSessionId: null,
    providerSessionId: "thread-edge-mode-1",
  });
  const edgeContext = {
    input: {
      repoId: "repo-edge-mode",
      rootDir,
      runtimeNode: { nodeId: "node-a" },
      now: () => "2026-11-27T00:05:00.000Z",
      remote: {
        readDispatchLifecycle: async () => ({
          status: "ready",
          watermark: 20,
          sourceRevision: 20,
          rows: [
            {
              attempt: {
                dispatchId,
                runtimeSessionId: sessionId,
                kindId: "codex",
                phase: "running",
                process: "alive",
                stopProof: "none",
                outcome: null,
                fence: { verified: true, owner: "node:node-a" },
              },
              policy: { processAlive: true, canSteer: true, attemptSettled: false, groupSettled: false },
              controlLeafDispatchId: dispatchId,
            },
          ],
        }),
      },
    },
    processes: new Map([[sessionId, active]]),
    runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as unknown as RuntimeSpawnerContext;

  const observedModes: Array<string | undefined> = [];
  const edgeSteerReceipts: Array<{ readonly mode: string | undefined; readonly receipt: Record<string, unknown> }> = [];
  const rejections: Array<{ readonly controlRequestId: string; readonly code: string }> = [];
  const consumer = createFleetEdgeRuntimeControlConsumer({
    nodeId: () => "node-a",
    activeRuntimeSessionIds: () => [sessionId],
    isRuntimeActive: (id) => id === sessionId,
    readControlEventsPage: makePagedReader([legacyNoMode, withAutoMode, withQueueMode, withInterruptMode])
      .readControlEventsPage,
    executeCancel: async () => undefined,
    executeSteer: async (req) => {
      observedModes.push(req.mode);
      const receipt = await steerRuntime(
        edgeContext,
        {
          runtimeSessionId: req.runtimeSessionId,
          prompt: req.prompt,
          ...(req.mode !== undefined ? { mode: req.mode } : {}),
        },
        { actor: steerActor, source: { kind: "node", nodeId: "node-a" } },
        { remoteControlRequestId: req.controlRequestId, remoteControlOpId: req.opId },
      );
      edgeSteerReceipts.push({ mode: req.mode, receipt });
    },
    reportSteerRejection: (req, rejection) => {
      rejections.push({ controlRequestId: req.controlRequestId, code: rejection.code });
    },
    schedule: async (work) => {
      await work();
    },
  });

  await consumer.drain();
  assert.deepEqual(observedModes, [undefined, "auto", "queue", "interrupt"]);
  assert.equal(
    readRuntimeSteerVersion(rootDir, dispatchId),
    3,
    "no-mode, auto, and interrupt append live steers; queue must acknowledge without interrupting",
  );
  assert.deepEqual(rejections, [], "queue steer on consumable edge runtime must acknowledge cleanly without rejection");
  assert.equal(edgeSteerReceipts.length, 4);
  for (const { mode, receipt } of edgeSteerReceipts) {
    assert.equal(
      receipt.outcome,
      "applied",
      `edge ${mode ?? "default auto"} acknowledgement preserves its delivery outcome`,
    );
    assert.equal(receipt.status, "settled_no_write");
    assert.equal(receipt.acceptance, null);
    assert.equal(receipt.visibility, "center");
    assert.doesNotThrow(
      () => serializeSchema(receipt, validateDaemonGuiCommandReceipt),
      `edge ${mode ?? "default auto"} steer receipt must satisfy command-receipt/v2`,
    );
  }
  const replayReceipt = await steerRuntime(
    edgeContext,
    { runtimeSessionId: sessionId, prompt: "Frame with explicit auto mode.", mode: "auto" },
    { actor: steerActor, source: { kind: "node", nodeId: "node-a" } },
    { remoteControlRequestId: "ctrl-auto-mode", remoteControlOpId: "op-auto-mode" },
  );
  assert.equal(replayReceipt.outcome, "no_changes", "a repeated edge steer reuses the original dispatch record");
  assert.equal(replayReceipt.acceptance, null);
  assert.doesNotThrow(
    () => serializeSchema(replayReceipt, validateDaemonGuiCommandReceipt),
    "a replayed edge steer receipt must satisfy command-receipt/v2",
  );
});

test("PR2 Constraint 3: owning Edge consumes Center-written task:<id> queued steers on turn settlement and wrong node refuses", async () => {
  const taskId = "task_edge_queue_1",
    dispatchId = "dispatch_edge_q1",
    sessionId = "runtime_edge_q1";

  const inboxItem = {
    inboxId: `task:${taskId}`,
    itemId: "steer_remote_1",
    source: "runtime_steer" as const,
    sourceRef: `dispatch/${dispatchId}`,
    sourceEpoch: 30,
    dedupeKey: "runtime-steer:remote-1",
    taskId,
    agentId: "sol-worker",
    senderPersonId: "person-owner",
    workId: "task_work_1",
    lane: "steer",
    correlationId: dispatchId,
    minRevision: 30,
    requiredBlobSha256s: [],
    consumerKind: "unattended_dispatch" as const,
    summary: "Remote edge follow-up instruction",
    status: "pending" as const,
    enqueuedAt: "2026-12-03T00:00:00.000Z",
    enqueuedRevision: 30,
    claimId: null,
    claimCount: 0,
    claimedAt: null,
    leaseUntil: null,
    settledAt: null,
    settlementReason: null,
    completedByDispatchId: null,
    observedSourceEpoch: null,
    revision: 30,
  };

  const mockProjection = {
    read: () => ({
      status: "ready" as const,
      watermark: 30,
      sourceRevision: 30,
      snapshot: {
        task: { taskId, status: "active", iteration: 1, title: "Edge task", metadata: {} },
        executions: [],
      },
    }),
    readInbox: () => ({
      status: "ready" as const,
      watermark: 30,
      sourceRevision: 30,
      items: [inboxItem],
      nextCursor: null,
    }),
    readLatestRuntimeDispatchesByTaskIds: () => [
      {
        source: { kind: "node" as const, nodeId: "node-edge-1" },
        payload: {
          dispatchId,
          runtimeSessionId: sessionId,
          taskId,
          kindId: "agy",
          agentId: "sol-worker",
          role: "worker",
          instanceId: "agy-edge",
          definitionSnapshot: { model: "gemini-4-neon", mcpPolicy: "disabled" },
          launchedPermissionMode: "workspace-write",
        },
      },
    ],
    readRuntimeDispatchesByTaskIds: () => [],
    readRuntimeDispatchById: () => null,
    readRuntimeSession: () => ({ runtimeSessionId: sessionId, outcome: "succeeded", providerSessionId: "prov-edge-1" }),
  };

  const trigger = {
    taskId,
    previousDispatchId: dispatchId,
    previousRuntimeSessionId: sessionId,
    previousKindId: "agy",
    previousProviderSessionId: "prov-edge-1",
    previousAgentId: "sol-worker",
    previousRole: "worker",
    previousInstanceId: "agy-edge",
    previousModel: "gemini-4-neon",
    previousPermissionMode: "workspace-write",
    previousMcpPolicy: "disabled",
    previousFinalText: "Turn 1 complete on edge.",
  };

  const wrongNodeEvents: string[] = [];
  const wrongResult = await consumeRemoteQueuedSteersOnEdge({
    nodeId: "node-edge-2",
    now: () => "2026-12-03T00:01:00.000Z",
    inFlight: new Set(),
    isTaskActiveLocally: () => false,
    readProjection: (fn) => fn(mockProjection as never),
    publisher: {
      publishInboxEvent: async (type) => {
        wrongNodeEvents.push(type);
      },
    },
    spawnLocalContinuation: async () => ({ dispatchId: "should-not-spawn" }),
    trigger,
  });
  assert.equal(wrongResult, null);
  assert.deepEqual(wrongNodeEvents, []);

  const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const spawnedPayloads: Array<Record<string, unknown>> = [];
  const edgeResult = await consumeRemoteQueuedSteersOnEdge({
    nodeId: "node-edge-1",
    now: () => "2026-12-03T00:01:00.000Z",
    inFlight: new Set(),
    isTaskActiveLocally: () => false,
    readProjection: (fn) => fn(mockProjection as never),
    publisher: {
      publishInboxEvent: async (type, payload) => {
        published.push({ type, payload: payload as Record<string, unknown> });
      },
    },
    spawnLocalContinuation: async (payload) => {
      spawnedPayloads.push(payload as Record<string, unknown>);
      return { dispatchId: "dispatch_edge_q2" };
    },
    trigger,
  });
  assert.ok(edgeResult);
  assert.equal(edgeResult.targetNodeId, "node-edge-1");
  assert.equal(edgeResult.spawnedDispatchId, "dispatch_edge_q2");
  assert.deepEqual(edgeResult.consumedItemIds, ["steer_remote_1"]);
  assert.deepEqual(
    published.map((e) => e.type),
    ["inbox_item_claimed", "inbox_item_completed"],
  );
  assert.equal(spawnedPayloads.length, 1);
  assert.match(String(spawnedPayloads[0]!.prompt), /Remote edge follow-up instruction/u);

  const discoveredOwner = discoverStoppedEdgeQueuedSteerTriggers(mockProjection as never, "node-edge-1", () => false);
  assert.equal(discoveredOwner.length, 1);
  assert.equal(discoveredOwner[0]!.taskId, taskId);
  const discoveredOther = discoverStoppedEdgeQueuedSteerTriggers(mockProjection as never, "node-edge-2", () => false);
  assert.equal(discoveredOther.length, 0);
});

test("migrateFleetEdgeWorkspace relocates viewRoot across non-canonical path aliases and Windows drive casing", () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "ha-edge-migrate-")));
  try {
    const userRoot = path.join(root, "user"),
      oldRoot = path.join(root, "worker-edge"),
      newRoot = path.join(root, "worker-edge-moved"),
      oldView = `${oldRoot}-view`,
      expectedNewView = `${newRoot}-view`,
      caFile = path.join(userRoot, "center-ca.pem");
    mkdirSync(oldView, { recursive: true });
    mkdirSync(newRoot, { recursive: true });
    mkdirSync(userRoot, { recursive: true });
    writeFileSync(caFile, "fixture-ca\n");
    writeFileSync(path.join(oldView, "marker.txt"), "replica-state\n");

    const aliasedOldView = process.platform === "win32" ? `${oldView[0]!.toLowerCase()}${oldView.slice(1)}` : oldView;
    writeFleetEdgeConfig(userRoot, "migrate-repo", {
      host: "127.0.0.1",
      port: 8443,
      caPath: caFile,
      nodeId: "node-migrate",
      credential: "secret",
      repoId: "migrate-repo",
      viewRoot: aliasedOldView,
      quotaBytes: 1024 * 1024,
    });

    migrateFleetEdgeWorkspace(oldRoot, newRoot, "migrate-repo", userRoot);

    const updated = readFleetEdgeConfig(userRoot, "migrate-repo");
    assert.equal(updated?.viewRoot, expectedNewView);
    assert.equal(existsSync(oldView), false, "old default view directory should be moved");
    assert.equal(existsSync(path.join(expectedNewView, "marker.txt")), true, "moved view should retain replica state");
  } finally {
    removeTempRepository(root);
  }
});

test("reconciling to include_done auto-rebuilds drifted INDEX.md and executions/*.md without reporting dirtyPaths", () => {
  const f = makeSyntheticMirrorFixture(1, 0);
  try {
    const doneId = "task_done_proj";
    const pkgPath = `tasks/${doneId}`;
    const indexPath = `${pkgPath}/INDEX.md`;
    const execPath = `${pkgPath}/executions/exe_1.md`;
    const canonicalIndex = "# Canonical Done Index\n";
    const canonicalExec = "# Canonical Execution exe_1\n";

    // Seed a done task in projection with INDEX.md and executions/exe_1.md.
    f.addTask(doneId, "# done plan\n");
    f.setTaskStatus(doneId, "done");
    const addReadOnlyDoc = (logical: string, body: string) => {
      const sha = sha256Text(body);
      const bytes = Buffer.from(body);
      const objectFile = path.join(
        f.replicaRoot,
        BASE_BACKUP_ARCHIVE_ROOT,
        "store/generations/1/objects/sha256",
        sha.slice(0, 2),
        sha.slice(2),
      );
      mkdirSync(path.dirname(objectFile), { recursive: true });
      writeFileSync(objectFile, bytes);
      const doc = { path: logical, blobSha256: sha, size: bytes.length, mediaType: "text/markdown", policyId: null };
      const existing = f.projection.readDocuments(`${pkgPath}/`).documents;
      existing.push(doc);
    };
    addReadOnlyDoc(indexPath, canonicalIndex);
    addReadOnlyDoc(execPath, canonicalExec);
    const rev = f.advanceRevision();

    // Pre-existing drifted bytes on disk (not in fleet-materialized.json marker).
    mkdirSync(path.join(f.layout.authoredRoot, `${pkgPath}/executions`), { recursive: true });
    writeFileSync(path.join(f.layout.authoredRoot, indexPath), "# Drifted local index\n");
    writeFileSync(path.join(f.layout.authoredRoot, execPath), "# Drifted local execution\n");

    writeFileSync(
      f.layout.settingsLocalPath,
      JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "include_done" })),
    );
    const reconciled = materializeFleetMirrorView(f.workspaceRoot, f.makeView(rev), f.projection, f.generation, {
      request: { reconcileNodePolicy: true },
      previousPolicy: "in_flight",
    });
    assert.deepEqual(reconciled.dirtyPaths, []);
    assert.equal(readFileSync(path.join(f.layout.authoredRoot, indexPath), "utf8"), canonicalIndex);
    assert.equal(readFileSync(path.join(f.layout.authoredRoot, execPath), "utf8"), canonicalExec);
  } finally {
    removeTempRepository(f.tmpRoot);
  }
});
