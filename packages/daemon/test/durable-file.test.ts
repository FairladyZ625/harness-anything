// harness-test-tier: fast
import assert from "node:assert/strict";
import fs, {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveHarnessLayout, sha256Text } from "@harness-anything/kernel";
import { isDurableTempFilePath, syncFile, writeFileDurably, writeFileDurablyFrom } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { scanDocCandidates } from "../src/daemon-host/doc-sync-candidate-scanner.ts";
import { scanFleetMirrorWorktree, type FleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { taskWorktreeCandidateInventory } from "../src/daemon-host/task-worktree-candidates.ts";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../storage/src");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : entry.name.endsWith(".ts") ? [full] : [];
  });
}

test("a durable write lands the whole body and leaves no temporary behind", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "durable-file-"));
  t.after(() => removeTempRepository(root));
  const target = path.join(root, "nested", "state.json");
  writeFileDurably(target, `${JSON.stringify({ revision: 1 })}\n`);
  assert.equal(readFileSync(target, "utf8"), '{"revision":1}\n');
  assert.deepEqual(readdirSync(path.dirname(target)), ["state.json"]);
  writeFileDurably(target, `${JSON.stringify({ revision: 2 })}\n`, 0o600);
  assert.equal(readFileSync(target, "utf8"), '{"revision":2}\n');
  assert.deepEqual(readdirSync(path.dirname(target)), ["state.json"]);
  if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o600);
});

test("an interrupted incremental durable write leaves the original target intact", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "durable-file-"));
  t.after(() => removeTempRepository(root));
  const target = path.join(root, "archive.jsonl");
  writeFileSync(target, "original archive\n");
  assert.throws(
    () =>
      writeFileDurablyFrom(target, {
        write: (descriptor) => {
          writeSync(descriptor, "partial replacement\n");
          throw new Error("simulated interruption before publish");
        },
      }),
    /simulated interruption/u,
  );
  assert.equal(readFileSync(target, "utf8"), "original archive\n");
  assert.deepEqual(readdirSync(root), ["archive.jsonl"]);
});

test("takeover after byte preparation refuses publication and removes the staged file", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "durable-file-fenced-"));
  t.after(() => removeTempRepository(root));
  const target = path.join(root, "state.json"),
    stale = new Error("writer epoch changed");
  let prepared = false;
  writeFileSync(target, "successor");
  assert.throws(
    () =>
      writeFileDurablyFrom(
        target,
        {
          write: (descriptor) => {
            writeSync(descriptor, "old owner");
            prepared = true;
          },
        },
        undefined,
        () => {
          assert.equal(prepared, true, "byte preparation precedes the ownership transaction");
          throw stale;
        },
      ),
    (error) => error === stale,
  );
  assert.equal(readFileSync(target, "utf8"), "successor");
  assert.deepEqual(readdirSync(root), ["state.json"]);
});

// The temporary is named after this process, so nothing else will ever reclaim it: a write
// that throws between the open and the rename leaves an orphan that outlives its owner
// (F-FAED015B: one such file survived 7h46m under a fleet edge .staging/, its pid long gone).
// Occupying the destination with a non-empty directory makes renameSync fail after the
// temporary is already on disk, which is the same shape as a failing write.
test("a durable write that cannot rename takes its own temporary with it", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "durable-file-"));
  t.after(() => removeTempRepository(root));
  const target = path.join(root, "state.json");
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, "occupant"), "x");
  assert.throws(
    () => writeFileDurably(target, "{}\n"),
    (error: NodeJS.ErrnoException) => ["EISDIR", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code ?? ""),
  );
  assert.deepEqual(readdirSync(root), ["state.json"]);
  assert.deepEqual(
    readdirSync(root).filter((name) => name.includes(String(process.pid))),
    [],
  );
});

// #1586 was one defect repeated in six modules and fixed in three of them, because each module
// restated the flush sequence itself. Windows rejects fsync on a read-only handle, so a bare
// `openSync(target, "r")` anywhere in this package is that defect coming back; the one module
// allowed to hold such a handle is the durable-file port itself — the flush path skips
// directories on win32, and the windowed replay read never flushes at all.
test("#1586: a read-only handle is opened for flushing in exactly one module", () => {
  const offenders = sourceFiles(sourceRoot)
    .filter((file) => /openSync\([^)]*, "r"\)/u.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(sourceRoot, file));
  assert.deepEqual(offenders, ["durable-file.ts"]);
});

test("#1586: flushing a file uses a writable handle, which Windows requires", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "durable-file-"));
  t.after(() => removeTempRepository(root));
  const target = path.join(root, "chunk.bin");
  writeFileDurably(target, new Uint8Array([1, 2, 3]));
  syncFile(target);
  assert.deepEqual([...readFileSync(target)], [1, 2, 3]);
});

test("isDurableTempFilePath matches durable-file staging names and rejects ordinary .tmp files", () => {
  const uuid = "8832ab73-5e20-4f24-808f-5bdd9d1e1073";
  const matched = [
    `review-edge-cli.md.4692.${uuid}.tmp`,
    `tasks/task_1/reviews/review-edge-cli.md.4692.${uuid}.tmp`,
    `tasks/task_1/closeout.md.${uuid}.tmp`,
    `C:\\workspace\\harness\\tasks\\task_1\\closeout.md.4692.${uuid}.tmp`,
    `.gitignore.${uuid}.tmp`,
    `tasks/task_1/closeout.md.4692.${uuid.toUpperCase()}.tmp`,
  ];
  for (const sample of matched) {
    assert.equal(isDurableTempFilePath(sample), true, `expected durable temp match: ${sample}`);
  }

  const rejected = [
    "",
    "notes.tmp",
    "tasks/task_1/notes.tmp",
    "tasks/task_1/notes.4692.tmp",
    `${uuid}.tmp`,
    `tasks/task_1/${uuid}.tmp`,
    `.${uuid}.tmp`,
    `tasks/task_1/.${uuid}.tmp`,
    `tasks/task_1/closeout.md.not-a-uuid.tmp`,
    `tasks/task_1/closeout.md.${uuid}.tmp.bak`,
    `tasks/task_1/closeout.md.${uuid}.tmp/nested.md`,
    `tasks/task_1/closeout.md.4692.${uuid}.TMP`,
  ];
  for (const sample of rejected) {
    assert.equal(isDurableTempFilePath(sample), false, `expected ordinary path rejection: ${sample}`);
  }
});

function withUnlinkAfterReaddir<T>(targetFile: string, fn: () => T): T {
  const targetDir = path.resolve(path.dirname(targetFile));
  const originalReaddirSync = fs.readdirSync;
  let unlinked = false;
  fs.readdirSync = function racyReaddirSync(dirPath: fs.PathLike, ...rest: unknown[]) {
    const entries = (originalReaddirSync as (...args: unknown[]) => unknown).call(this, dirPath, ...rest);
    if (!unlinked && typeof dirPath === "string" && path.resolve(dirPath) === targetDir) {
      unlinked = true;
      unlinkSync(targetFile);
    }
    return entries as ReturnType<typeof fs.readdirSync>;
  } as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    fs.readdirSync = originalReaddirSync;
    syncBuiltinESMExports();
  }
}

test("scanFleetMirrorWorktree skips durable temp files and keeps ordinary .tmp", (t) => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "ha-mirror-durable-tmp-"));
  t.after(() => removeTempRepository(workspaceRoot));
  const layout = resolveHarnessLayout(workspaceRoot);
  const packageDir = path.join(layout.authoredRoot, "tasks", "task_1");
  const reviewsDir = path.join(packageDir, "reviews");
  mkdirSync(reviewsDir, { recursive: true });
  mkdirSync(layout.localRoot, { recursive: true });

  const trackedPath = "tasks/task_1/closeout.md";
  const trackedBody = "# Closeout\n";
  const trackedSha = sha256Text(trackedBody);
  writeFileSync(path.join(layout.authoredRoot, trackedPath), trackedBody);
  writeFileSync(
    path.join(reviewsDir, "review-edge-cli.md.4692.8832ab73-5e20-4f24-808f-5bdd9d1e1073.tmp"),
    "staging with pid\n",
  );
  writeFileSync(path.join(packageDir, "closeout.md.8832ab73-5e20-4f24-808f-5bdd9d1e1073.tmp"), "staging without pid\n");
  writeFileSync(path.join(packageDir, "notes.tmp"), "ordinary user temp\n");

  const view: FleetMirrorView = {
    repoId: "repo-durable-tmp",
    viewId: "node-edge",
    viewDir: path.join(workspaceRoot, ".view"),
    revision: 1,
    schemaGeneration: 1,
    headDigest: `sha256:${sha256Text("rev-1")}`,
    manifestDigest: "sha256:1:1",
    ledgerGeneration: 1,
    readerProfile: null,
    authorizationShapeDigest: "",
    entries: new Map([
      [
        trackedPath,
        { sha256: trackedSha, size: Buffer.byteLength(trackedBody), mediaType: "text/markdown", policyId: null },
      ],
    ]),
  };

  const scan = scanFleetMirrorWorktree(view, workspaceRoot);
  assert.deepEqual(
    scan.changes.map((change) => change.path),
    ["tasks/task_1/notes.tmp"],
  );
  assert.deepEqual(scan.blocked, []);
  assert.deepEqual(scan.cleanPaths, [trackedPath]);
  assert.deepEqual(scan.inapplicablePaths, []);
});

test("scanFleetMirrorWorktree tolerates concurrent file disappearance without throwing ENOENT", (t) => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "ha-mirror-racy-enoent-"));
  t.after(() => removeTempRepository(workspaceRoot));
  const layout = resolveHarnessLayout(workspaceRoot);
  const reviewsDir = path.join(layout.authoredRoot, "tasks", "task_1", "reviews");
  mkdirSync(reviewsDir, { recursive: true });
  mkdirSync(layout.localRoot, { recursive: true });

  const trackedPath = "tasks/task_1/closeout.md";
  const trackedBody = "# Closeout\n";
  writeFileSync(path.join(layout.authoredRoot, trackedPath), trackedBody);
  const transientFile = path.join(reviewsDir, "transient.md");
  writeFileSync(transientFile, "# Transient\n");

  const view: FleetMirrorView = {
    repoId: "repo-durable-tmp",
    viewId: "node-edge",
    viewDir: path.join(workspaceRoot, ".view"),
    revision: 1,
    schemaGeneration: 1,
    headDigest: `sha256:${sha256Text("rev-1")}`,
    manifestDigest: "sha256:1:1",
    ledgerGeneration: 1,
    readerProfile: null,
    authorizationShapeDigest: "",
    entries: new Map([
      [
        trackedPath,
        {
          sha256: sha256Text(trackedBody),
          size: Buffer.byteLength(trackedBody),
          mediaType: "text/markdown",
          policyId: null,
        },
      ],
    ]),
  };

  const racyScan = withUnlinkAfterReaddir(transientFile, () => scanFleetMirrorWorktree(view, workspaceRoot));
  assert.deepEqual(racyScan.changes, []);
  assert.deepEqual(racyScan.blocked, []);
  assert.deepEqual(racyScan.cleanPaths, [trackedPath]);
});

test("scanDocCandidates skips durable temp files, keeps ordinary .tmp, and tolerates concurrent ENOENT", (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "ha-doc-scan-durable-tmp-"));
  t.after(() => removeTempRepository(rootDir));
  const layout = resolveHarnessLayout(rootDir);
  const packageDir = path.join(layout.authoredRoot, "tasks", "task_1");
  const reviewsDir = path.join(packageDir, "reviews");
  mkdirSync(reviewsDir, { recursive: true });

  writeFileSync(
    path.join(reviewsDir, "review-edge-cli.md.4692.8832ab73-5e20-4f24-808f-5bdd9d1e1073.tmp"),
    "staging with pid\n",
  );
  writeFileSync(path.join(packageDir, "closeout.md.8832ab73-5e20-4f24-808f-5bdd9d1e1073.tmp"), "staging without pid\n");
  writeFileSync(path.join(packageDir, "notes.tmp"), "ordinary user temp\n");

  const store = {
    currentCut: () => ({ repoId: "repo-durable-tmp", revision: 1, headDigest: `sha256:${sha256Text("rev-1")}` }),
    ledgerMetadata: () => ({ generation: 1 }),
    readHead: () => ({ revision: 1 }),
  };
  const projection = {
    read: () => ({ snapshot: { task: { id: "task_1" } }, packagePath: "tasks/task_1" }),
    readDocument: () => ({ document: null, watermark: 1, sourceRevision: 1 }),
    taskIdForDocumentPath: () => "task_1",
    readTaskStatuses: () => ({ rows: [] }),
    currentLease: () => null,
    currentLeaseForExecution: () => null,
    readRuntimeSession: () => null,
  };
  const scanInput = {
    rootDir,
    workspaceId: "repo-durable-tmp",
    store: store as never,
    projection: projection as never,
    actor: { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "neon" } } as const,
    source: "local" as const,
    now: "2026-12-15T00:00:00.000Z",
    taskId: "task_1",
    observedGitPaths: null,
  };

  const scan = scanDocCandidates(scanInput);
  assert.deepEqual(
    scan.rows.map((row) => row.path),
    ["tasks/task_1/notes.tmp"],
  );

  const transientFile = path.join(packageDir, "transient.md");
  writeFileSync(transientFile, "# Transient\n");
  const racyScan = withUnlinkAfterReaddir(transientFile, () => scanDocCandidates(scanInput));
  assert.equal(
    racyScan.rows.some((row) => row.path === "tasks/task_1/transient.md" && row.state === "clean"),
    true,
  );
});

test("taskWorktreeCandidateInventory skips durable temp files and tolerates concurrent ENOENT", (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "ha-wt-cand-durable-tmp-"));
  t.after(() => removeTempRepository(rootDir));
  const taskRoot = path.join(rootDir, ".worktrees", "task_1");
  const artifactsDir = path.join(taskRoot, "harness", "tasks", "task_1", "artifacts");
  mkdirSync(path.join(taskRoot, ".git"), { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });

  writeFileSync(path.join(artifactsDir, "report.md"), "# Report\n");
  writeFileSync(
    path.join(artifactsDir, "report.md.4692.8832ab73-5e20-4f24-808f-5bdd9d1e1073.tmp"),
    "staging with pid\n",
  );
  writeFileSync(path.join(artifactsDir, "report.md.8832ab73-5e20-4f24-808f-5bdd9d1e1073.tmp"), "staging without pid\n");
  const transientFile = path.join(artifactsDir, "transient.md");
  writeFileSync(transientFile, "# Transient\n");

  const inventory = withUnlinkAfterReaddir(transientFile, () =>
    taskWorktreeCandidateInventory(rootDir, taskRoot, "tasks/task_1", {
      repoId: "repo-durable-tmp",
      revision: 1,
      headDigest: `sha256:${sha256Text("rev-1")}`,
    }),
  );
  assert.ok(inventory);
  assert.deepEqual(
    inventory.rows.map((row) => row.path),
    ["tasks/task_1/artifacts/report.md"],
  );
});
