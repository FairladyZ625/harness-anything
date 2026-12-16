// Consolidated test case bodies for edge-task-worktree.integration.test.ts (Wave 11).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { sha256Bytes } from "@harness-anything/kernel";
import { runtimeEventContentClaims } from "@harness-anything/kernel/internal/domain/agent-runtime.ts";
import {
  activateEmptyCanonicalGeneration,
  canonicalEventWritePlan,
  makeTaskEventStore,
  makeTaskProjection,
  makeTaskProjectionReader,
  sqliteLedgerPath,
  startBaseBackup,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { type FleetEdgeConfig, writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { edgeReplicaDoctor } from "../src/daemon-host/edge-replica-doctor.ts";
import {
  applyFleetMirrorCut,
  closeFleetMirrorCaches,
  fleetMirrorViewAtProjection,
  hasFleetMirrorView,
  locateFleetMirrorView,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import { readEdgeRepository, waitForMinimumCut, withEdgeReadModel } from "../src/daemon-host/fleet-edge-task-read.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { makeRepoReadRuntime } from "../src/daemon-host/repo-read-runtime.ts";
import { readEdgeRuntimeResult } from "../src/daemon-host/runtime-result-read.ts";
import {
  installReplicaGeneration,
  readReplicaGeneration,
  replicaGenerationReaders,
  replicaObjectRoots,
} from "../src/fleet-sync/fleet/replica-generation.ts";
import { installCostProbe, resetCostProbe, snapshotCostProbe } from "./fixtures/g1-cost-probe.mjs";
import { seedSettingsEvent } from "./repo-settings.fixture.ts";

type Wave11CaseFn = (t: TestContext) => void | Promise<void>;

export function createEdgeReplicaReadEntriesScaleCases() {
  let case0!: Wave11CaseFn;
  let case1!: Wave11CaseFn;
  let case2!: Wave11CaseFn;
  interface EdgeScaleFixture {
    readonly root: string;
    readonly userRoot: string;
    readonly viewRoot: string;
    readonly viewDir: string;
    readonly repoId: string;
    readonly nodeId: string;
    readonly workspaceRoot: string;
    readonly principalId: string;
    readonly config: FleetEdgeConfig;
    readonly runtimeResultRef: string;
    readonly taskDocPath: string;
  }

  const DOC_BODY = "# Scale notes\n";
  const RUNTIME_RESULT_BODY = "runtime result payload";

  async function makeFixture(documentCount: number): Promise<EdgeScaleFixture> {
    const root = mkdtempSync(path.join(tmpdir(), "ha-edge-entries-scale-")),
      userRoot = path.join(root, "user"),
      repo = path.join(root, "repo"),
      repoId = "scale-repo",
      nodeId = "scale-node",
      principalId = "person-scale",
      viewRoot = path.join(root, "edge"),
      viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId),
      taskDocPath = "context/notes.md";
    mkdirSync(path.join(repo, "harness/context"), { recursive: true });
    writeFileSync(
      path.join(repo, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: scale\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    writeFileSync(path.join(repo, "harness", taskDocPath), DOC_BODY);
    execFileSync("git", ["-C", repo, "init", "-q"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Scale Test"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "scale@example.invalid"]);
    execFileSync("git", ["-C", repo, "add", "harness"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "base"]);
    activateEmptyCanonicalGeneration({ repoId, rootInput: repo });
    const eventStore = seedSettingsEvent({ repoId, rootDir: repo, keepOpen: true })!;
    const runtimeResultBytes = Buffer.from(RUNTIME_RESULT_BODY, "utf8");
    const runtimeResultSha = sha256Bytes(runtimeResultBytes);

    const projection = makeTaskProjection({
      rootDir: repo,
      eventStore,
    });
    projection.catchUp();
    const projectionPath = projection.path;
    projection.close();
    await eventStore.drain();

    const transfer = await startBaseBackup({
      ledgerPath: sqliteLedgerPath(repo),
      projectionPath,
      directory: path.join(root, "transfer"),
    });
    const archive = await transfer.complete;
    await installReplicaGeneration({
      root: viewDir,
      archive: archive.file,
      metadata: archive.metadata,
      sha256: archive.sha256,
      size: archive.size,
      quotaBytes: 64 * 1024 * 1024,
    });
    const generation = readReplicaGeneration(viewDir)!;
    const runtimeObjectDir = path.join(
      generation.rootDir,
      ".harness",
      "store",
      "generations",
      String(generation.metadata.ledgerGeneration),
      "objects",
      "sha256",
      runtimeResultSha.slice(0, 2),
    );
    mkdirSync(runtimeObjectDir, { recursive: true });
    writeFileSync(path.join(runtimeObjectDir, runtimeResultSha.slice(2)), runtimeResultBytes);
    const db = new DatabaseSync(generation.projectionPath);
    try {
      for (let index = 0; index < documentCount; index += 1) {
        const logicalPath = index === 0 ? taskDocPath : `tasks/unrelated/artifacts/doc-${index}.md`,
          body = Buffer.from(index === 0 ? DOC_BODY : `# document ${index}\n`, "utf8"),
          digest = sha256Bytes(body),
          objectDir = path.join(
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
        db.prepare("INSERT INTO document (path, workspace_revision, value_json) VALUES (?, ?, ?)").run(
          logicalPath,
          0,
          JSON.stringify({
            blobSha256: digest,
            size: body.length,
            mediaType: "text/markdown",
            policyId: "canonical-prose",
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
          readerProfile: { personId: principalId, nodeId },
        },
      }),
    );
    const config: FleetEdgeConfig = {
      repoId,
      host: "127.0.0.1",
      port: 0,
      caPath: path.join(root, "tls.crt"),
      nodeId,
      credential: "secret",
      viewRoot,
      quotaBytes: 64 * 1024 * 1024,
    };
    writeFleetEdgeConfig(userRoot, repoId, config);
    return {
      root,
      userRoot,
      viewRoot,
      viewDir,
      repoId,
      nodeId,
      workspaceRoot: repo,
      principalId,
      config,
      runtimeResultRef: `artifact:runtime-result/sha256/${runtimeResultSha}`,
      taskDocPath,
    };
  }

  function measureSqlRows(action: () => unknown): { readonly rows: number; readonly result: unknown } {
    resetCostProbe();
    const result = action();
    return { rows: snapshotCostProbe().sqlRowsRead, result };
  }

  case0 = async (t) => {
    installCostProbe();
    const small = await makeFixture(2);
    const large = await makeFixture(80);
    t.after(() => {
      removeTempRepository(small.root);
      removeTempRepository(large.root);
    });

    const bindingFor = (fixture: EdgeScaleFixture): RepoCellBinding => ({
      actor: { principal: { personId: fixture.principalId }, executor: null },
      source: "local",
    });
    const openRuntime = (fixture: EdgeScaleFixture) =>
      makeRepoReadRuntime({
        repoId: fixture.repoId,
        rootDir: fixture.workspaceRoot,
        mode: "remote-edge",
        edgeConfig: () => fixture.config,
      });

    const smallRuntime = openRuntime(small);
    const largeRuntime = openRuntime(large);
    t.after(async () => {
      await smallRuntime.close();
      await largeRuntime.close();
    });

    const nonEntryReads: readonly {
      readonly name: string;
      readonly run: (fixture: EdgeScaleFixture, runtime: ReturnType<typeof makeRepoReadRuntime>) => unknown;
    }[] = [
      {
        name: "repo.tasks.list",
        run: (f, r) => r.read("repo.tasks.list", {}, bindingFor(f)),
      },
      {
        name: "repo.decisions.list",
        run: (f, r) => r.read("repo.decisions.list", {}, bindingFor(f)),
      },
      {
        name: "repo.workspace.summary.read",
        run: (f, r) => r.read("repo.workspace.summary.read", {}, bindingFor(f)),
      },
      {
        name: "repo.agentRuntime.events.read",
        run: (f, r) =>
          r.read(
            "repo.agentRuntime.events.read",
            { runtimeSessionId: "runtime-missing", afterCursor: "lifecycle:0" },
            bindingFor(f),
          ),
      },
      {
        name: "repo.task.read(task-list)",
        run: (f, r) => r.run({ kind: "task-list" }, bindingFor(f)),
      },
      {
        name: "repo.task.read(decision-list)",
        run: (f, r) => r.run({ kind: "decision-list" }, bindingFor(f)),
      },
      {
        name: "observe.tail(events)",
        run: (f, r) => r.observeTail({ kind: "events", direction: "history" }, undefined, bindingFor(f)),
      },
      {
        name: "explainBasis",
        run: (f, r) => r.explainBasis({}, bindingFor(f)),
      },
      {
        name: "readNodeAutoClaimAssignments",
        run: (f, r) => r.readNodeAutoClaimAssignments(bindingFor(f)),
      },
      {
        name: "edgeReplicaDoctor",
        run: (f) => edgeReplicaDoctor(f.workspaceRoot, f.repoId, undefined, f.userRoot),
      },
      {
        name: "readEdgeRuntimeResult",
        run: (f) => readEdgeRuntimeResult(f.viewRoot, f.repoId, f.nodeId, f.runtimeResultRef),
      },
    ];

    for (const probe of nonEntryReads) {
      const smallMeasure = measureSqlRows(() => probe.run(small, smallRuntime));
      const largeMeasure = measureSqlRows(() => probe.run(large, largeRuntime));
      const delta = largeMeasure.rows - smallMeasure.rows;
      t.diagnostic(
        JSON.stringify({
          read: probe.name,
          smallRows: smallMeasure.rows,
          largeRows: largeMeasure.rows,
          delta,
        }),
      );
      assert.ok(
        delta <= 2,
        `${probe.name} SQL row access grew with mirror document count (2 -> 80): ${smallMeasure.rows} -> ${largeMeasure.rows}`,
      );
    }

    assert.equal(
      readEdgeRuntimeResult(large.viewRoot, large.repoId, large.nodeId, large.runtimeResultRef),
      RUNTIME_RESULT_BODY,
    );
    assert.equal(
      edgeReplicaDoctor(large.workspaceRoot, large.repoId, undefined, large.userRoot).currentCut?.revision,
      1,
    );

    // Default withEdgeReadModel must not load mirror entries into view.entries.
    const defaultEntriesSmall = measureSqlRows(() =>
      withEdgeReadModel(
        { viewRoot: small.viewRoot, repoId: small.repoId, nodeId: small.nodeId, principalId: small.principalId },
        (_projection, _frame, view) => view.entries.size,
      ),
    );
    const defaultEntriesLarge = measureSqlRows(() =>
      withEdgeReadModel(
        { viewRoot: large.viewRoot, repoId: large.repoId, nodeId: large.nodeId, principalId: large.principalId },
        (_projection, _frame, view) => view.entries.size,
      ),
    );
    assert.equal(defaultEntriesSmall.result, 0);
    assert.equal(defaultEntriesLarge.result, 0);
    assert.ok(defaultEntriesLarge.rows - defaultEntriesSmall.rows <= 2);

    // readEdgeRepository & waitForMinimumCut must also avoid mirror-entry scans.
    resetCostProbe();
    await readEdgeRepository(
      {
        viewRoot: small.viewRoot,
        repoId: small.repoId,
        nodeId: small.nodeId,
        minCut: { revision: 1, headDigest: "" },
        action: { kind: "task-list" },
      },
      async () => undefined,
      async () => ({ outcome: "applied" }),
    );
    const repoReadSmall = snapshotCostProbe().sqlRowsRead;
    resetCostProbe();
    await readEdgeRepository(
      {
        viewRoot: large.viewRoot,
        repoId: large.repoId,
        nodeId: large.nodeId,
        minCut: { revision: 1, headDigest: "" },
        action: { kind: "task-list" },
      },
      async () => undefined,
      async () => ({ outcome: "applied" }),
    );
    const repoReadLarge = snapshotCostProbe().sqlRowsRead;
    assert.ok(repoReadLarge - repoReadSmall <= 2);
    assert.equal(
      await waitForMinimumCut({
        viewRoot: large.viewRoot,
        repoId: large.repoId,
        nodeId: large.nodeId,
        minCut: { revision: 1, headDigest: "" },
        action: { kind: "task-list" },
      }),
      true,
    );

    // Negative control: reverting includeEntries to true immediately fails the O(1) scan & empty-entries gate.
    const eagerSmall = measureSqlRows(() =>
      withEdgeReadModel(
        {
          viewRoot: small.viewRoot,
          repoId: small.repoId,
          nodeId: small.nodeId,
          principalId: small.principalId,
          includeEntries: true,
        },
        (_projection, _frame, view) => view.entries.size,
      ),
    );
    const eagerLarge = measureSqlRows(() =>
      withEdgeReadModel(
        {
          viewRoot: large.viewRoot,
          repoId: large.repoId,
          nodeId: large.nodeId,
          principalId: large.principalId,
          includeEntries: true,
        },
        (_projection, _frame, view) => view.entries.size,
      ),
    );
    assert.equal(eagerSmall.result, 3);
    assert.equal(eagerLarge.result, 81);
    assert.ok(
      eagerLarge.rows - eagerSmall.rows >= 78,
      `negative control expected O(N) scan with includeEntries:true, got ${eagerSmall.rows} -> ${eagerLarge.rows}`,
    );
    assert.throws(
      () => assert.ok(eagerLarge.rows - eagerSmall.rows <= 2),
      { name: "AssertionError" },
      "negative control: eager includeEntries:true must fail the O(1) mirror scan gate",
    );

    // Document workspace previews (doc-status / doc-dry-run) must still populate view.entries and behave identically.
    const docStatus = (await largeRuntime.run(
      { kind: "doc-status", paths: [large.taskDocPath] },
      bindingFor(large),
    )) as unknown as {
      readonly outcome: string;
      readonly evidence: string;
      readonly rows: readonly { path: string; state: string }[];
    };
    assert.equal(docStatus.outcome, "applied");
    const statusRows = (
      JSON.parse(docStatus.evidence.replace(/^doc-scan:/u, "")) as {
        readonly rows: readonly { path: string; state: string }[];
      }
    ).rows;
    assert.deepEqual(
      statusRows.map(({ path: p, state }) => [p, state]),
      [[large.taskDocPath, "clean"]],
    );
    assert.deepEqual(
      docStatus.rows.map(({ path: p, state }) => [p, state]),
      [[large.taskDocPath, "clean"]],
    );

    writeFileSync(path.join(large.workspaceRoot, "harness", large.taskDocPath), `${DOC_BODY}\nEdited locally.\n`);
    const docDryRun = (await largeRuntime.run(
      { kind: "doc-dry-run", paths: [large.taskDocPath] },
      bindingFor(large),
    )) as unknown as {
      readonly outcome: string;
      readonly evidence: string;
      readonly rows: readonly { path: string; state: string }[];
    };
    assert.equal(docDryRun.outcome, "applied");
    const dryRows = (
      JSON.parse(docDryRun.evidence.replace(/^doc-scan:/u, "")) as {
        readonly rows: readonly { path: string; state: string }[];
      }
    ).rows;
    assert.deepEqual(
      dryRows.map(({ path: p, state }) => [p, state]),
      [[large.taskDocPath, "eligible"]],
    );
    assert.deepEqual(
      docDryRun.rows.map(({ path: p, state }) => [p, state]),
      [[large.taskDocPath, "eligible"]],
    );

    // Close runtimes and confirm generation pins are cleanly released so old generations can be unlinked on Windows.
    await smallRuntime.close();
    await largeRuntime.close();
    closeFleetMirrorCaches(large.viewDir);
    const before = readReplicaGeneration(large.viewDir)!;
    const pointer = path.join(large.viewDir, "current.json");
    const next = { ...JSON.parse(readFileSync(pointer, "utf8")), id: "replacement-gen" };
    cpSync(before.rootDir, path.join(large.viewDir, "generations", next.id), { recursive: true });
    writeFileSync(pointer, JSON.stringify(next));
    replicaGenerationReaders(large.viewDir).collect();
    assert.equal(
      existsSync(before.rootDir),
      false,
      "superseded replica generation must be unlinked cleanly after edge reads complete",
    );
  };

  case1 = async (t) => {
    closeFleetMirrorCaches();
    const fixture = await makeFixture(2);
    t.after(() => {
      closeFleetMirrorCaches(fixture.viewDir);
      removeTempRepository(fixture.root);
    });

    let projectionOpens = 0,
      ledgerOpens = 0,
      projectionSessionPrepares = 0,
      sqliteCloses = 0;
    const observedDatabases = new WeakSet<object>();
    const originalExec = DatabaseSync.prototype.exec,
      originalPrepare = DatabaseSync.prototype.prepare,
      originalClose = DatabaseSync.prototype.close;
    t.mock.method(DatabaseSync.prototype, "exec", function (sql: string) {
      if (!observedDatabases.has(this)) {
        observedDatabases.add(this);
        if (sql.includes("PRAGMA query_only = ON; BEGIN")) projectionOpens += 1;
        else if (
          sql.includes("PRAGMA query_only = ON") ||
          /^PRAGMA busy_timeout=\d+; PRAGMA foreign_keys=ON$/u.test(sql)
        )
          ledgerOpens += 1;
      }
      return originalExec.call(this, sql);
    });
    t.mock.method(DatabaseSync.prototype, "prepare", function (sql: string) {
      if (sql.includes("SELECT meta.schema_version, meta.watermark")) projectionSessionPrepares += 1;
      return originalPrepare.call(this, sql);
    });
    t.mock.method(DatabaseSync.prototype, "close", function () {
      sqliteCloses += 1;
      return originalClose.call(this);
    });

    assert.equal(
      applyFleetMirrorCut(fixture.viewRoot, fixture.repoId, fixture.workspaceRoot, "pull", {
        viewId: fixture.nodeId,
      }).outcome,
      "applied",
    );
    t.diagnostic(`cold apply open counts: projection=${projectionOpens}, ledger=${ledgerOpens}`);
    assert.equal(projectionOpens, 1);
    assert.equal(ledgerOpens, 0, "applyFleetMirrorCut must not open ledger.sqlite for an unused headDigest");
    const initial = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, { includeEntries: false });
    assert.ok(initial);
    assert.ok(ledgerOpens > 0, "locateFleetMirrorView must populate headDigest from ledger.sqlite");
    const warmedProjectionOpens = projectionOpens,
      warmedLedgerOpens = ledgerOpens,
      warmedSessionPrepares = projectionSessionPrepares;
    for (let index = 0; index < 10; index += 1)
      assert.deepEqual(
        locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, { includeEntries: false }),
        initial,
      );
    assert.equal(projectionOpens, warmedProjectionOpens, "a warm cut reopened the projection database");
    assert.equal(ledgerOpens, warmedLedgerOpens, "a warm cut reopened the ledger database");
    assert.equal(
      projectionSessionPrepares,
      warmedSessionPrepares + 10,
      "a warm cut did not read the live projection watermark on every call",
    );

    const opensBeforePresence = projectionOpens + ledgerOpens;
    for (let index = 0; index < 10; index += 1)
      assert.equal(hasFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId), true);
    assert.equal(projectionOpens + ledgerOpens, opensBeforePresence, "presence checks opened SQLite");

    for (let index = 0; index < 10; index += 1) {
      const frame = withEdgeReadModel(
        {
          viewRoot: fixture.viewRoot,
          repoId: fixture.repoId,
          nodeId: fixture.nodeId,
          principalId: fixture.principalId,
        },
        (_projection, readFrame) => readFrame,
      );
      assert.equal(frame.cut.revision, initial.revision);
    }
    assert.equal(projectionOpens, warmedProjectionOpens, "a repeated edge read reopened the projection database");
    assert.equal(ledgerOpens, warmedLedgerOpens, "a repeated edge read reopened the ledger database");
    const opensBeforeApply = projectionOpens + ledgerOpens;
    assert.equal(
      applyFleetMirrorCut(fixture.viewRoot, fixture.repoId, fixture.workspaceRoot, "pull", {
        viewId: fixture.nodeId,
      }).outcome,
      "applied",
    );
    assert.equal(
      projectionOpens + ledgerOpens,
      opensBeforeApply,
      "applyFleetMirrorCut reopened SQLite at the same cut",
    );

    // Negative control: the former per-call implementation opens both databases on every call.
    const generation = readReplicaGeneration(fixture.viewDir)!,
      naiveProjectionStart = projectionOpens,
      naiveLedgerStart = ledgerOpens;
    for (let index = 0; index < 10; index += 1) {
      closeFleetMirrorCaches(fixture.viewDir);
      const reader = makeTaskProjectionReader({
        rootDir: generation.rootDir,
        projectionPath: generation.projectionPath,
        contentObjectRoots: replicaObjectRoots(generation),
      });
      reader.withSession((projection) => {
        const view = fleetMirrorViewAtProjection(fixture.viewDir, fixture.repoId, generation, projection);
        assert.equal(view.revision, initial.revision);
      });
      reader.close();
    }
    const naiveProjectionDelta = projectionOpens - naiveProjectionStart,
      naiveLedgerDelta = ledgerOpens - naiveLedgerStart,
      naiveOpenDelta = naiveProjectionDelta + naiveLedgerDelta;
    t.diagnostic(
      `negative control repeated 10 times: projection=${naiveProjectionDelta}, ledger=${naiveLedgerDelta}, total=${naiveOpenDelta}`,
    );
    assert.equal(naiveProjectionDelta, 10);
    assert.equal(naiveLedgerDelta, 20);
    assert.throws(() => assert.ok(naiveOpenDelta <= 1), { name: "AssertionError" });

    const database = new DatabaseSync(generation.projectionPath),
      previousDocument = database
        .prepare("SELECT value_json FROM document WHERE path = ?")
        .get(fixture.taskDocPath) as {
        readonly value_json: string;
      };
    const changedMediaType = "text/plain";
    try {
      const document = JSON.parse(previousDocument.value_json) as Record<string, unknown>;
      document.mediaType = changedMediaType;
      database
        .prepare("UPDATE document SET value_json = ? WHERE path = ?")
        .run(JSON.stringify(document), fixture.taskDocPath);
    } finally {
      database.close();
    }
    const beforeWalRefresh = projectionSessionPrepares,
      afterWal = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, { includeEntries: false });
    assert.ok(afterWal);
    assert.equal(afterWal.revision, initial.revision);
    assert.equal(afterWal.headDigest, initial.headDigest);
    assert.equal(
      projectionSessionPrepares,
      beforeWalRefresh + 1,
      "the WAL stat change did not invalidate cut metadata",
    );
    assert.equal(
      withEdgeReadModel(
        {
          viewRoot: fixture.viewRoot,
          repoId: fixture.repoId,
          nodeId: fixture.nodeId,
          principalId: fixture.principalId,
        },
        (projection) => projection.readDocument(fixture.taskDocPath).document?.mediaType,
      ),
      changedMediaType,
      "the retained reader did not observe the appended WAL row",
    );

    const sourceStore = makeTaskEventStore({ repoId: fixture.repoId, rootDir: fixture.workspaceRoot }),
      sourceRevision = sourceStore.read().revision,
      opId = `op-mirror-cache-${randomUUID()}`,
      event = {
        schema: "agent-runtime-event/v1",
        eventId: `event-mirror-cache-${randomUUID()}`,
        workspaceRevision: sourceRevision + 1,
        opId,
        actor: { principal: { personId: fixture.principalId }, executor: null },
        source: "local",
        occurredAt: new Date().toISOString(),
        type: "runtime_session_started",
        payload: {
          runtimeSessionId: "runtime-mirror-cache",
          instanceId: "mirror-cache",
          installationId: "installation-mirror-cache",
          kindId: "mirror-cache",
          definitionSnapshotRef: "artifact:runtime-definitions/mirror-cache/v1",
          launchGeneration: 1,
          attachable: false,
        },
      } as const;
    sourceStore.append({
      event,
      plan: canonicalEventWritePlan(event, "agent-runtime/v1", opId),
      blobs: runtimeEventContentClaims(event).map((claim) => ({ ...claim, body: "mirror cache test event" })),
    });
    const sourceProjection = makeTaskProjection({ rootDir: fixture.workspaceRoot, eventStore: sourceStore });
    sourceProjection.catchUp();
    const nextProjectionPath = sourceProjection.path;
    sourceProjection.close();
    await sourceStore.drain();
    const backup = await startBaseBackup({
        ledgerPath: sqliteLedgerPath(fixture.workspaceRoot),
        projectionPath: nextProjectionPath,
        directory: path.join(fixture.root, "transfer-next"),
      }),
      archive = await backup.complete;
    const closesBeforeRotation = sqliteCloses;
    await installReplicaGeneration({
      root: fixture.viewDir,
      archive: archive.file,
      metadata: archive.metadata,
      sha256: archive.sha256,
      size: archive.size,
      quotaBytes: 64 * 1024 * 1024,
    });
    assert.ok(sqliteCloses > closesBeforeRotation, "generation publication did not close the cached SQLite reader");
    const installed = readReplicaGeneration(fixture.viewDir)!;
    writeFileSync(
      path.join(fixture.viewDir, "current.json"),
      JSON.stringify({
        id: installed.id,
        metadata: { ...installed.metadata, readerProfile: { personId: fixture.principalId, nodeId: fixture.nodeId } },
      }),
    );
    await replicaGenerationReaders(fixture.viewDir).collect();
    const afterRotation = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, {
      includeEntries: false,
    });
    assert.ok(afterRotation);
    assert.equal(afterRotation.revision, initial.revision + 1);
    assert.notEqual(afterRotation.headDigest, initial.headDigest);
    assert.equal(existsSync(generation.rootDir), false, "the retired generation remained pinned by a cached reader");

    const rotatedGeneration = readReplicaGeneration(fixture.viewDir)!,
      closesBeforeCleanup = sqliteCloses;
    locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, { includeEntries: false });
    closeFleetMirrorCaches(fixture.viewDir);
    assert.ok(sqliteCloses > closesBeforeCleanup, "cache cleanup did not close the retained projection reader");
    assert.equal(existsSync(rotatedGeneration.rootDir), true);
  };

  case2 = async (t) => {
    closeFleetMirrorCaches();
    const fixture = await makeFixture(2);
    t.after(() => {
      closeFleetMirrorCaches(fixture.viewDir);
      removeTempRepository(fixture.root);
    });

    const initial = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, { includeEntries: false });
    assert.ok(initial);
    const generation = readReplicaGeneration(fixture.viewDir)!,
      database = new DatabaseSync(generation.projectionPath);
    try {
      const head = database.prepare("SELECT head_digest FROM projection_meta WHERE singleton = 1").get() as {
        readonly head_digest: string;
      };
      database
        .prepare(
          "UPDATE projection_meta SET watermark = ?, scan_cursor = NULL, scanned_revision = ?, head_digest = ? WHERE singleton = 1",
        )
        .run(initial.revision + 1, initial.revision + 1, head.head_digest);
    } finally {
      database.close();
    }

    const updated = locateFleetMirrorView(fixture.viewRoot, fixture.repoId, fixture.nodeId, { includeEntries: false });
    assert.ok(updated);
    assert.equal(updated.revision, initial.revision + 1, "the next read returned the cached pre-WAL cut");
    assert.notEqual(updated.headDigest, initial.headDigest, "the next read returned the cached pre-WAL digest");
  };
  return { case0, case1, case2 };
}
