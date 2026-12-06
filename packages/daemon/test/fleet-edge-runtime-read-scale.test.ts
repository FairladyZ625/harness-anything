// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import test from "node:test";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { openDaemonJsonRpcClientAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { applyFleetMirrorCutInWorker } from "../src/daemon-host/fleet-mirror-materialization-worker.ts";
import { registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";
import { sha256Bytes } from "@harness-anything/kernel";
import { installCostProbe, resetCostProbe, snapshotCostProbe } from "./fixtures/g1-cost-probe.mjs";
import {
  activateEmptyCanonicalGeneration,
  makeTaskProjection,
  openSqliteEventStore,
  sqliteLedgerPath,
  startBaseBackup,
} from "@harness-anything/storage";
import { installReplicaGeneration, readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { readEdgeRuntimeRepository } from "../src/daemon-host/fleet-edge-runtime-read.ts";
import {
  applyFleetMirrorCut,
  fleetMirrorTaskPaths,
  locateFleetMirrorView,
  readFleetMirrorTaskIndexDocuments,
  scanFleetMirrorWorktree,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { waitForDurableCondition } from "../../../tools/fixtures/event-arrival.ts";

interface Fixture {
  readonly root: string;
  readonly viewRoot: string;
  readonly repoId: string;
  readonly nodeId: string;
  readonly workspaceRoot: string;
}

async function makeFixture(documentCount: number, packageLookup = false): Promise<Fixture> {
  const root = mkdtempSync(path.join(tmpdir(), "ha-edge-runtime-scale-")),
    repo = path.join(root, "repo"),
    repoId = "scale-repo",
    nodeId = "scale-node",
    viewRoot = path.join(root, "edge"),
    viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId);
  mkdirSync(path.join(repo, "harness"), { recursive: true });
  writeFileSync(
    path.join(repo, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: scale\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Scale Test"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "scale@example.invalid"]);
  execFileSync("git", ["-C", repo, "config", "gc.auto", "0"]);
  execFileSync("git", ["-C", repo, "config", "maintenance.auto", "false"]);
  execFileSync("git", ["-C", repo, "add", "harness"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "base"]);
  activateEmptyCanonicalGeneration({ repoId, rootInput: repo });
  const ledger = openSqliteEventStore({ repoId, rootInput: repo });
  ledger.close();
  const projection = makeTaskProjection({
    rootDir: repo,
    eventStore: {
      readHead: () => null,
      readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
      readContentBlob: () => null,
    },
  });
  projection.catchUp();
  const projectionPath = projection.path;
  projection.close();
  const transfer = await startBaseBackup({
      ledgerPath: sqliteLedgerPath(repo),
      projectionPath,
      directory: path.join(root, "transfer"),
    }),
    archive = await transfer.complete;
  await installReplicaGeneration({
    root: viewDir,
    archive: archive.file,
    metadata: archive.metadata,
    sha256: archive.sha256,
    size: archive.size,
    quotaBytes: 64 * 1024 * 1024,
  });
  const generation = readReplicaGeneration(viewDir)!;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(generation.projectionPath);
  try {
    for (let index = 0; index < documentCount; index += 1) {
      const body = Buffer.from(`# document ${index}\n`),
        digest = sha256Bytes(body);
      const objectDir = path.join(
        generation.rootDir,
        ".harness",
        "store",
        "generations",
        String(generation.metadata.ledgerGeneration),
        "objects",
        "sha256",
        digest.slice(0, 2),
      );
      mkdirSync(objectDir, { recursive: true });
      writeFileSync(path.join(objectDir, digest.slice(2)), body);
      const logicalPath = packageLookup
        ? index === 0
          ? "tasks/task-scale/INDEX.md"
          : `tasks/unrelated/artifacts/doc-${index}.md`
        : `tasks/task-scale/artifacts/doc-${index}.md`;
      db.prepare("INSERT INTO document (path, workspace_revision, value_json) VALUES (?, ?, ?)").run(
        logicalPath,
        0,
        JSON.stringify({
          blobSha256: digest,
          size: body.length,
          mediaType: "text/markdown",
        }),
      );
    }
  } finally {
    db.close();
  }
  writeFileSync(
    path.join(viewDir, "current.json"),
    JSON.stringify({
      id: generation.id,
      metadata: {
        ...generation.metadata,
        readerProfile: { personId: "person-scale", nodeId },
      },
    }),
  );
  return { root, viewRoot, repoId, nodeId, workspaceRoot: repo };
}

function readPackageRows(fixture: Fixture): { readonly rows: number; readonly paths: readonly string[] } {
  resetCostProbe();
  const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, {
    entriesPrefix: "tasks/task-scale",
  });
  assert.ok(view);
  return { rows: snapshotCostProbe().sqlRowsRead, paths: fleetMirrorTaskPaths(view, "task-scale") };
}

function readRows(fixture: Fixture): number {
  resetCostProbe();
  readEdgeRuntimeRepository(
    {
      viewRoot: fixture.viewRoot,
      repoId: fixture.repoId,
      nodeId: fixture.nodeId,
      workspaceRoot: fixture.workspaceRoot,
      principalId: "person-scale",
    },
    "repo.tasks.runtimeContext.read",
    { taskId: "task-scale" },
  );
  return snapshotCostProbe().sqlRowsRead;
}

test("edge runtime task reads keep SQL row access independent of mirror document count", async (t) => {
  installCostProbe();
  const small = await makeFixture(2);
  const large = await makeFixture(20);
  t.after(() => {
    removeTempRepository(small.root);
    removeTempRepository(large.root);
  });
  const smallRows = readRows(small);
  const largeRows = readRows(large);
  t.diagnostic(JSON.stringify({ smallDocuments: 2, largeDocuments: 20, smallRows, largeRows }));
  assert.ok(largeRows - smallRows <= 2, `row access grew with mirror size: ${smallRows} -> ${largeRows}`);
});

test("dispatched task-package lookup keeps SQL row access independent of unrelated documents", async (t) => {
  installCostProbe();
  const small = await makeFixture(2, true);
  const large = await makeFixture(20, true);
  t.after(() => {
    removeTempRepository(small.root);
    removeTempRepository(large.root);
  });
  const smallRead = readPackageRows(small);
  const largeRead = readPackageRows(large);
  t.diagnostic(
    JSON.stringify({
      smallDocuments: 2,
      largeDocuments: 20,
      smallRows: smallRead.rows,
      largeRows: largeRead.rows,
      smallPaths: smallRead.paths,
      largePaths: largeRead.paths,
    }),
  );
  assert.deepEqual(smallRead.paths, ["tasks/task-scale/INDEX.md"]);
  assert.deepEqual(largeRead.paths, smallRead.paths);
  assert.ok(
    largeRead.rows - smallRead.rows <= 2,
    `package lookup grew with unrelated documents: ${smallRead.rows} -> ${largeRead.rows}`,
  );
});

test("worktree reclaim index lookup keeps SQL row access independent of unrelated mirror documents", async (t) => {
  installCostProbe();
  const small = await makeFixture(2, true);
  const large = await makeFixture(20, true);
  t.after(() => {
    removeTempRepository(small.root);
    removeTempRepository(large.root);
  });
  const readIndices = (fixture: Fixture) => {
    resetCostProbe();
    const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, { includeEntries: false });
    assert.ok(view);
    const docs = readFleetMirrorTaskIndexDocuments(view, ["task-scale", "task-absent"]);
    return { rows: snapshotCostProbe().sqlRowsRead, docs };
  };
  const smallRead = readIndices(small);
  const largeRead = readIndices(large);
  assert.equal(smallRead.docs.get("task-scale")?.length, 1);
  assert.equal(smallRead.docs.get("task-absent")?.length, 0);
  assert.equal(largeRead.docs.get("task-scale")?.length, 1);
  assert.ok(
    largeRead.rows - smallRead.rows <= 2,
    `worktree reclaim row access grew with unrelated documents: ${smallRead.rows} -> ${largeRead.rows}`,
  );
});

test("legacy materialization marker without a base does not classify center differences as local edits", async (t) => {
  const fixture = await makeFixture(1);
  t.after(() => removeTempRepository(fixture.root));
  const localPath = path.join(fixture.workspaceRoot, "harness/tasks/task-scale/artifacts/doc-0.md");
  mkdirSync(path.dirname(localPath), { recursive: true });
  writeFileSync(localPath, "legacy local bytes\n");
  const localOnlyPath = path.join(fixture.workspaceRoot, "harness/tasks/task-scale/artifacts/local-only.md");
  writeFileSync(localOnlyPath, "edge-only bytes\n");
  mkdirSync(path.join(fixture.workspaceRoot, ".harness"), { recursive: true });
  writeFileSync(path.join(fixture.workspaceRoot, ".harness/fleet-materialized.json"), JSON.stringify({ revision: 1 }));
  const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId);
  assert.ok(view);
  const scan = scanFleetMirrorWorktree(view, fixture.workspaceRoot);
  t.diagnostic(
    JSON.stringify({ changes: scan.changes.map(({ path: logical }) => logical), cleanPaths: scan.cleanPaths }),
  );
  assert.deepEqual(
    scan.changes.map(({ path: logical }) => logical),
    ["tasks/task-scale/artifacts/local-only.md"],
  );
  assert.deepEqual(scan.cleanPaths, ["tasks/task-scale/artifacts/doc-0.md"]);
  const applied = applyFleetMirrorCut(fixture.viewRoot, fixture.repoId, fixture.workspaceRoot, "pull");
  assert.deepEqual(applied.dirtyPaths, []);
  assert.equal(readFileSync(localPath, "utf8"), "# document 0\n");
});

test("an unmarked worktree does not report unmaterialized center documents as deletions", async (t) => {
  const fixture = await makeFixture(1);
  t.after(() => removeTempRepository(fixture.root));
  const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId);
  assert.ok(view);
  const scan = scanFleetMirrorWorktree(view, fixture.workspaceRoot);
  assert.deepEqual(scan.deletedPaths, []);
});

test(
  "unrelated daemon control reads stay responsive during concurrent multi-repository mirror materialization",
  { timeout: 180_000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-multi-repo-control-p99-")),
      userRoot = path.join(root, "user"),
      repositoryIds = ["control-a", "control-b", "control-c", "control-d", "control-e"];
    mkdirSync(userRoot, { recursive: true });
    for (const repoId of repositoryIds) {
      const repositoryRoot = path.join(root, repoId);
      mkdirSync(path.join(repositoryRoot, "harness"), { recursive: true });
      writeFileSync(
        path.join(repositoryRoot, "harness/harness.yaml"),
        `schema: harness-anything/v1\nname: ${repoId}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
      );
      execFileSync("git", ["-C", repositoryRoot, "init", "-q"]);
      execFileSync("git", ["-C", repositoryRoot, "config", "user.name", "Control latency test"]);
      execFileSync("git", ["-C", repositoryRoot, "config", "user.email", "control-latency@example.invalid"]);
      execFileSync("git", ["-C", repositoryRoot, "config", "gc.auto", "0"]);
      execFileSync("git", ["-C", repositoryRoot, "config", "maintenance.auto", "false"]);
      execFileSync("git", ["-C", repositoryRoot, "add", "harness"]);
      execFileSync("git", ["-C", repositoryRoot, "commit", "-qm", "fixture repository"]);
      registerBootstrappedDaemonRepo({
        canonicalRoot: repositoryRoot,
        repoId,
        userRoot,
        createConvenienceLinks: false,
      });
    }
    const daemon = await startDaemon({ daemonId: "control-latency", userRoot }),
      closers: Array<() => void> = [],
      busyFixtures: Fixture[] = [];
    t.after(async () => {
      for (const close of closers.splice(0).reverse()) close();
      await daemon.stop();
      for (const fixture of busyFixtures) removeTempRepository(fixture.root);
      removeTempRepository(root);
    });
    const client = await openDaemonJsonRpcClientAt(daemon.endpoint, 5_000, 20_000);
    closers.push(() => client.close());
    await waitForDurableCondition(async () => {
      const snapshot = await client.request("daemon.status", {});
      const repos = snapshot.repos as { readonly repoId: string; readonly state: string }[];
      return repos.length === repositoryIds.length && repos.every((repo) => repo.state === "attached");
    });
    const readSamples = async (sampleCount: number) => {
      const hello: number[] = [],
        status: number[] = [];
      for (let sample = 0; sample < sampleCount; sample += 1) {
        let startedAt = performance.now();
        const handshake = await client.request("protocol.hello", { protocolVersion: currentDaemonProtocolVersion });
        hello.push(performance.now() - startedAt);
        assert.equal(handshake.ok, true);
        startedAt = performance.now();
        const snapshot = await client.request("daemon.status", {});
        status.push(performance.now() - startedAt);
        assert.equal((snapshot.repos as { repoId: string }[]).length, repositoryIds.length);
      }
      return { hello, status };
    };
    const baseline = await readSamples(30);
    for (let index = 0; index < 3; index += 1) busyFixtures.push(await makeFixture(900));
    const materializationStartedAt = performance.now(),
      materialization = Promise.all(
        busyFixtures.map((fixture) =>
          applyFleetMirrorCutInWorker({
            viewRoot: fixture.viewRoot,
            repoId: fixture.repoId,
            workspaceRoot: fixture.workspaceRoot,
          }),
        ),
      ).then((outcomes) => ({
        outcomes,
        durationMs: performance.now() - materializationStartedAt,
      })),
      underLoad = await readSamples(50),
      materialized = await materialization;
    const p99 = (samples: readonly number[]) =>
      [...samples].sort((left, right) => left - right)[Math.ceil(samples.length * 0.99) - 1]!;
    const measurements = {
      repositories: repositoryIds.length,
      concurrentlyMaterializedRepositories: busyFixtures.length,
      documentsPerBusyRepository: 900,
      materializationLoadMs: materialized.durationMs,
      baselineP99Ms: { protocolHello: p99(baseline.hello), daemonStatus: p99(baseline.status) },
      underLoadP99Ms: { protocolHello: p99(underLoad.hello), daemonStatus: p99(underLoad.status) },
      materializationOutcomes: materialized.outcomes.map(({ outcome }) => outcome),
    };
    t.diagnostic(JSON.stringify(measurements));
    assert.deepEqual(measurements.materializationOutcomes, ["applied", "applied", "applied"]);
    assert.ok(
      measurements.underLoadP99Ms.protocolHello <
        Math.max(measurements.materializationLoadMs * 0.5, Math.max(1, measurements.baselineP99Ms.protocolHello) * 8),
      JSON.stringify(measurements),
    );
    assert.ok(
      measurements.underLoadP99Ms.daemonStatus <
        Math.max(measurements.materializationLoadMs * 0.5, Math.max(1, measurements.baselineP99Ms.daemonStatus) * 8),
      JSON.stringify(measurements),
    );
  },
);
