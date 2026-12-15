// harness-test-tier: integration
import test, { describe } from "node:test";
import {
  makeDaemonCommandReceipt,
  validateDaemonGuiCommandReceipt,
} from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  INITIAL_SETTINGS_V1,
  localSettings,
  resolveHarnessLayout,
  serializeLocalSettings,
  taskLifecycleWritePlan,
  compileEntityDocumentRematerialization,
  compileRelationCreatedEvent,
  relationEventWritePlan,
} from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection, openPersistentWriterEpoch } from "@harness-anything/storage";
import { taskCreated, relation } from "../../storage/test/store/relation-graph-projection.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell, seedSettingsEvent } from "./repo-settings.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { nodeMaterializationStorage } from "../src/daemon-host/node-materialization-settings.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import {
  applyFleetMirrorCut,
  fleetMirrorCutFile,
  locateFleetMirrorView,
  scanFleetMirrorWorktree,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import { readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { fleetNodeOwners } from "./fleet-store.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { waitForState } from "./fleet-replication.fixture.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";

describe("node-materialization-settings.integration.test.ts", () => {
  const actor = { principal: { personId: "materialization-owner" }, executor: null } as const;

  test("local policy changes reconcile done packages without canonical writes and reads see the new policy", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-node-policy-"));
    mkdirSync(path.join(root, "harness"));
    execFileSync("git", ["init", "--initial-branch=main"], { cwd: root, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
    execFileSync("git", ["config", "user.email", "fixture@example.test"], { cwd: root });
    execFileSync("git", ["commit", "--allow-empty", "-m", "fixture"], { cwd: root });
    const rootDir = canonicalRoot(root),
      repoId = workspaceId("node-policy-settings"),
      seed = seedSettingsEvent({ rootDir, repoId, keepOpen: true })!,
      projection = makeTaskProjection({ rootDir, eventStore: seed });
    const packages: string[] = [];
    try {
      for (const [id, status] of [
        ["task_done_policy", "done"],
        ["task_active_policy", "planned"],
        ["task_held_policy", "done"],
      ] as const) {
        const base = taskCreated(seed.currentCut().revision + 1, id),
          event = {
            ...base,
            payload: { ...base.payload, task: { ...base.payload.task, status, packageDisposition: "active" as const } },
          },
          bundle = { event, plan: taskLifecycleWritePlan(event), blobs: [] };
        seed.append(bundle);
        projection.apply(event, bundle.plan);
        const packagePath = projection.read(id).packagePath!;
        packages.push(packagePath);
        const documents = compileEntityDocumentRematerialization({
          opId: `docs-${id}`,
          workspaceRevision: seed.currentCut().revision + 1,
          actor,
          source: "local",
          occurredAt: "2026-11-15T00:00:00.000Z",
          entityRefs: [`task/${id}`],
          rationale: "fixture documents",
          updates: [
            {
              path: `${packagePath}/task_plan.md`,
              body: `# ${id}\n`,
              mediaType: "text/markdown",
              policyId: "markdown-body-replaceable/v1",
            },
          ],
        });
        seed.append(documents);
        projection.apply(documents.event, documents.plan);
      }
      const { strength: _strength, ...record } = relation({
          source: "task/task_active_policy",
          target: "task/task_held_policy",
          type: "depends-on",
        }),
        held = compileRelationCreatedEvent({
          record: { ...record, targetObservedVersion: null },
          actor,
          source: "local",
          opId: "held-policy",
          workspaceRevision: seed.currentCut().revision + 1,
          occurredAt: "2026-11-15T00:00:00.000Z",
        }),
        heldPlan = relationEventWritePlan(held);
      seed.append({ event: held, plan: heldPlan, blobs: [] });
      projection.apply(held, heldPlan);
      seed.materialize();
    } finally {
      projection.close();
      await seed.drain();
    }
    let queueDepth = 0;
    const cell = await openBootstrappedRepoCell({
        repoId,
        rootDir,
        ownerId: "node-policy-settings",
        onQueueDepthChange: (depth) => {
          queueDepth = depth;
        },
        killpoint: (point) => {
          if (point === "before_worktree_rename")
            assert.equal(queueDepth, 0, "follower IO stays outside the write queue");
        },
      }),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      viewer = withPolicyGroup(
        { actor: { principal: { personId: "materialization-viewer" }, executor: null }, source: "local" as const },
        "viewer",
      ),
      reader = makeTaskEventReader({ rootDir, repoId });
    const beforeInitialization = reader.currentCut();
    const localBeforeSettings = await cell.run(
      { kind: "settings-update", taskMaterializationPolicy: "include_done" },
      binding,
    );
    assert.equal(localBeforeSettings.outcome, "applied", JSON.stringify(localBeforeSettings));
    assert.deepEqual(reader.currentCut(), beforeInitialization, "node settings never mint missing shared Settings");
    // Explicit repository Settings initialization is fixture setup, before freezing the no-write baseline.
    const initialized = await cell.run({ kind: "settings-update", locale: "en-US" }, binding);
    assert.ok(["applied", "no_changes"].includes(initialized.outcome), JSON.stringify(initialized));
    const beforeCut = reader.currentCut(),
      beforeYaml = readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8");
    try {
      assert.ok(existsSync(path.join(rootDir, "harness", packages[0]!, "task_plan.md")));
      for (const taskMaterializationPolicy of ["in_flight", "include_done", "none", "include_done"] as const) {
        const receipt = await cell.run({ kind: "settings-update", taskMaterializationPolicy }, binding);
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        assert.equal(
          execFileSync("git", ["status", "--porcelain", "--", "harness"], { cwd: rootDir, encoding: "utf8" }),
          "",
          "the certified Git cut, index and policy-filtered worktree have no spurious changes",
        );
        assert.deepEqual(
          reader.currentCut(),
          beforeCut,
          `a node preference must not publish a canonical event: ${JSON.stringify(reader.readEventAtRevision(beforeCut.revision + 1))}`,
        );
        assert.equal(readFileSync(path.join(rootDir, "harness/harness.yaml"), "utf8"), beforeYaml);
        const settings = await cell.run({ kind: "settings-read" }, binding);
        assert.equal(
          (settings.settings as { nodeTaskMaterializationPolicy: string }).nodeTaskMaterializationPolicy,
          taskMaterializationPolicy,
        );
        assert.equal(
          existsSync(path.join(rootDir, "harness", packages[0]!, "task_plan.md")),
          taskMaterializationPolicy === "include_done",
        );
        assert.equal(
          existsSync(path.join(rootDir, "harness", packages[1]!, "task_plan.md")),
          true,
          "switching to none preserves existing in-flight context",
        );
        assert.equal(
          existsSync(path.join(rootDir, "harness", packages[0]!)),
          taskMaterializationPolicy === "include_done",
          "unheld done directories are pruned",
        );
        assert.ok(
          existsSync(path.join(rootDir, "harness", packages[2]!, "task_plan.md")),
          "active dependency anchors remain local",
        );
        const shown = await cell.run({ kind: "task-show", taskId: "task_done_policy" }, binding);
        assert.equal(
          JSON.parse(String(shown.evidence)).materializationState,
          taskMaterializationPolicy === "include_done" ? "materialized" : "skipped_by_node_policy",
        );
      }
      for (const action of [
        { kind: "settings-update", taskMaterializationPolicy: "none" },
        { kind: "doc-materialize", taskId: "task_done_policy" },
      ]) {
        const denied = await cell.run(action, viewer);
        assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
        assert.equal(denied.authorizationDecision?.outcome, "denied");
      }
      const availability = await cell.read(
        "repo.entity.actions.explain",
        {
          schema: "entity-action-explain-request/v1",
          mode: "object",
          entityKind: null,
          refs: ["task/task_done_policy"],
        },
        viewer,
      );
      const materializeAction = availability.subjects[0]?.actions.find(({ action }) => action.id === "materialize");
      assert.equal(materializeAction?.available, false);
      assert.equal(materializeAction?.authorizationDecision?.outcome, "denied");
      assert.deepEqual(reader.currentCut(), beforeCut);
      await cell.run({ kind: "settings-update", taskMaterializationPolicy: "in_flight" }, binding);
      const restored = await cell.run({ kind: "doc-materialize", taskId: "task_done_policy" }, binding);
      assert.equal(restored.outcome, "applied", JSON.stringify(restored));
      assert.ok(existsSync(path.join(rootDir, "harness", packages[0]!, "task_plan.md")));
      assert.deepEqual(reader.currentCut(), beforeCut);
      const edited = path.join(rootDir, "harness", packages[0]!, "task_plan.md");
      writeFileSync(edited, "operator edit\n");
      for (let attempt = 0; attempt < 2; attempt++) {
        const conflict = await cell.run({ kind: "settings-update", taskMaterializationPolicy: "none" }, binding);
        assert.equal(conflict.outcome, "pending", JSON.stringify(conflict));
        assert.equal(conflict.status, "unknown");
        assert.deepEqual(validateDaemonGuiCommandReceipt(makeDaemonCommandReceipt("settings-update", conflict)), []);
        assert.equal(readFileSync(edited, "utf8"), "operator edit\n");
        assert.deepEqual(reader.currentCut(), beforeCut);
      }
    } finally {
      await cell.close();
      await reader.drain();
      removeTempRepository(root);
    }
  });

  test("a live storage policy observes independent preference replacements and deletion", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-live-node-policy-")),
      rootDir = canonicalRoot(root),
      localPath = resolveHarnessLayout(rootDir).settingsLocalPath,
      storage = nodeMaterializationStorage({ rootDir, mode: "remote-edge" });
    try {
      assert.equal(storage.nodeTaskMaterializationPolicy, "in_flight");
      for (const policy of ["none", "include_done", "in_flight"] as const) {
        const body = serializeLocalSettings(
          localSettings({ ...INITIAL_SETTINGS_V1, nodeTaskMaterializationPolicy: policy }),
        );
        execFileSync(process.execPath, [
          "--input-type=module",
          "-e",
          `
          import { mkdirSync, writeFileSync, renameSync, utimesSync } from "node:fs";
          import path from "node:path";
          const target = process.argv[1];
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target + ".replacement", process.argv[2].padEnd(256));
          renameSync(target + ".replacement", target);
          utimesSync(target, 1, 1);
        `,
          localPath,
          body,
        ]);
        assert.equal(
          storage.nodeTaskMaterializationPolicy,
          policy,
          "same size and mtime must not hide a durable replacement",
        );
        assert.equal(storage.nodeTaskMaterializationPolicy, policy);
      }
      rmSync(localPath);
      assert.equal(storage.nodeTaskMaterializationPolicy, "in_flight", "deletion restores this node's role default");
    } finally {
      removeTempRepository(root);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/init-scaffold-mirror.integration.test.ts
describe("init-scaffold-mirror.integration.test.ts", () => {
  const repoId = "scaffold-mirror",
    nodeId = "node-one",
    replicaQuota = 64 * 1024 * 1024,
    standard = "governance/standards/decision-writing.md";

  async function initializedCenterWithEdge() {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-init-scaffold-mirror-"))),
      repo = path.join(root, "repo"),
      userRoot = path.join(root, "user"),
      keyFile = path.join(root, "tls.key"),
      certFile = path.join(root, "tls.crt"),
      viewRoot = path.join(root, "edge-view"),
      workspace = path.join(root, "edge-workspace"),
      auth = {
        transportKind: "unix-socket" as const,
        unixSocketOwnerBoundary: {
          ownerUid: process.getuid?.() ?? 0,
          source: "unix-socket-filesystem-owner-boundary" as const,
        },
      };
    mkdirSync(repo);
    mkdirSync(workspace);
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Scaffold Mirror Test"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "scaffold-mirror@example.invalid"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-qm", "project base"]);
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyFile,
        "-out",
        certFile,
        "-subj",
        "/CN=localhost",
        "-days",
        "1",
        "-addext",
        "subjectAltName=DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    const owners = await fleetNodeOwners({ userRoot, owners: { [nodeId]: "person-node-one" }, repoIds: [repoId] });
    signInAt(userRoot, "person-node-one");
    const host = await openDaemonHost({ daemonId: "scaffold-mirror-center", userRoot });
    // The full `ha init` shape: nothing but the bootstrap command touches the ledger.
    const initialized = await host.bootstrap({ rootDir: repo, repoId, personId: "owner", displayName: "Owner" }, auth);
    assert.equal(initialized.outcome, "applied", JSON.stringify(initialized));
    const seeds = async () =>
      (await host.run(repoId, { kind: "schedule-list" }, auth)) as {
        schedules: readonly { scheduleId: string; createdBy: { principal: { personId: string } } }[];
      };
    const beforeSeeds = (await seeds()).schedules;
    assert.equal(
      beforeSeeds.some((s) => s.scheduleId === "builtin-ci-observe"),
      false,
    );
    const configured = await host.bootstrap({ rootDir: repo, configureOnly: true }, auth);
    assert.equal(configured.ok, true, JSON.stringify(configured));
    const reconfigured = await host.bootstrap({ rootDir: repo, configureOnly: true }, auth);
    assert.equal(reconfigured.ok, true, JSON.stringify(reconfigured));
    assert.deepEqual(
      (await seeds()).schedules.map((s) => [s.scheduleId, s.createdBy]),
      beforeSeeds.map((s) => [s.scheduleId, s.createdBy]),
      "authenticated configure is idempotent and preserves the seed principal",
    );
    // Bootstrap accepts the builtin schedules in SQLite before its Git follower publishes them.
    // Sample Git only after that accepted cut is materialized, matching the replica's read cut.
    await host.settleMaterialization(repoId, "scaffold mirror baseline");
    const writerEpochStateRoot = path.join(userRoot, "fleet"),
      writerAuthority = openPersistentWriterEpoch({ stateRoot: writerEpochStateRoot }),
      hostLease = writerAuthority.current(repoId);
    writerAuthority.close();
    assert.ok(hostLease);
    const center = await listenFleetTls({
      host,
      stateRoot: path.join(root, "state"),
      writerEpochStateRoot,
      writerEpochLease: () => hostLease,
      key: readFileSync(keyFile),
      cert: readFileSync(certFile),
      replicaDiskQuotaBytes: replicaQuota,
      authenticate: (candidate, credential) => candidate === nodeId && credential === "secret-node-one",
      nodeOwner: owners.nodeOwner,
      verifyHuman: owners.verifyHuman,
    });
    // One sync round of the edge: the resident replication stream's single-round control, then
    // the mirror materializes the registered workspace paths.
    const edgeSync = (changedPaths?: readonly string[]): Promise<Record<string, unknown>> =>
      catchUpReplica({
        hostname: "127.0.0.1",
        port: center.port,
        ca: readFileSync(certFile),
        servername: "localhost",
        nodeId,
        credential: "secret-node-one",
        repoId,
        viewRoot,
        diskQuotaBytes: replicaQuota,
        readAccessToken: owners.readAccessToken(nodeId),
      }).then((pulled) => {
        applyFleetMirrorCut(viewRoot, repoId, workspace, "pull", {
          viewId: pulled.replica.viewId,
          ...(changedPaths === undefined ? {} : { changedPaths }),
        });
        return { ok: true } as Record<string, unknown>;
      });
    const centerSubmit = async (logical: string, body: string): Promise<void> => {
      mkdirSync(path.dirname(path.join(repo, "harness", ...logical.split("/"))), { recursive: true });
      writeFileSync(path.join(repo, "harness", ...logical.split("/")), body);
      const submitted = await host.run(repoId, { kind: "doc-submit", paths: [logical] } as never, auth);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    };
    return {
      repo,
      root,
      owners,
      workspace,
      edgeSync,
      centerSubmit,
      centerRetire: async (logical: string): Promise<void> => {
        const retired = await host.run(
          repoId,
          { kind: "doc-retire", paths: [logical], reason: "mirror incremental deletion test" } as never,
          auth,
        );
        assert.equal(retired.outcome, "applied", JSON.stringify(retired));
      },
      viewRoot,
      repoId,
      centerPort: center.port,
      certificate: readFileSync(certFile),
      readAccessToken: owners.readAccessToken(nodeId),
      edgeRevision: () => locateFleetMirrorView(viewRoot, repoId)?.revision ?? null,
      // The shared projection exposes documents; replica databases are generation-local.
      mirroredPaths: () => [...(locateFleetMirrorView(viewRoot, repoId)?.entries.keys() ?? [])].sort(),
      mirrorBytes: (logical: string): Buffer | null => {
        const view = locateFleetMirrorView(viewRoot, repoId);
        return view === null ? null : fleetMirrorCutFile(view, logical);
      },
      close: async () => {
        await center.close();
        await host.close();
        await owners.close();
        removeTempRepository(root);
      },
    };
  }

  function ledgerFiles(repo: string): string[] {
    return execFileSync("git", ["-C", path.join(repo, "harness"), "ls-files"], { encoding: "utf8" })
      .split("\n")
      .filter((file) => file !== "" && !file.startsWith("events/"))
      .sort();
  }

  test("init publishes every scaffold document it writes under the authored root", { timeout: 60_000 }, async (t) => {
    const fixture = await initializedCenterWithEdge();
    t.after(() => fixture.close());
    const written = ledgerFiles(fixture.repo);
    assert.ok(written.includes(standard), `init must scaffold ${standard}; saw ${written.join(",")}`);
    assert.ok(written.includes("context/architecture/README.md"));
    assert.ok(written.includes("schedules/builtin-ledger-backup.json"));
    assert.ok(written.includes("schedules/builtin-nightly-reckoning.json"));
    assert.equal((await fixture.edgeSync()).ok, true);
    // Whatever init committed to the ledger repository is a ledger document the replica cut carries:
    // no file is on the center's disk only.
    assert.deepEqual(fixture.mirroredPaths(), written);
    // The generation carries the shared projection database outside the authored workspace.
    const generation = readReplicaGeneration(path.join(fixture.viewRoot, "repos", fixture.repoId, "views", nodeId));
    assert.ok(generation);
    assert.equal(existsSync(generation.projectionPath), true);
    assert.equal(existsSync(path.join(fixture.workspace, "harness", "context", "README.md")), true);
    assert.equal(existsSync(path.join(fixture.workspace, "harness", ".read-model")), false);
  });

  test(
    "an edge node reaches every ledger path the generated agent entry names once it has synced",
    { timeout: 60_000 },
    async (t) => {
      const fixture = await initializedCenterWithEdge();
      t.after(() => fixture.close());
      const named = [
        ...new Set(
          [...readFileSync(path.join(fixture.repo, "AGENTS.md"), "utf8").matchAll(/`(harness\/[^`\s]*)`/gu)].map(
            (match) => match[1]!,
          ),
        ),
      ]
        // The entry also names entity directories (tasks, decisions, facts) that exist only once
        // the ledger holds such an entity; a fresh init has none on either side.
        .filter((ledgerPath) => existsSync(path.join(fixture.repo, ledgerPath)));
      for (const expected of [
        "harness/context/",
        "harness/context/architecture/",
        "harness/governance/standards/",
        "harness/governance/standards/repository-governance.md",
        "harness/governance/standards/decision-writing.md",
      ])
        assert.ok(named.includes(expected), `the agent entry must name ${expected}; named ${named.join(",")}`);
      const synced = await fixture.edgeSync();
      assert.equal(synced.ok, true, JSON.stringify(synced).slice(0, 500));
      assert.deepEqual(
        named.filter((ledgerPath) => !existsSync(path.join(fixture.workspace, ledgerPath))),
        [],
        "every named ledger path the center has must exist on the edge",
      );
      assert.equal(
        readFileSync(path.join(fixture.workspace, "harness", standard), "utf8"),
        readFileSync(path.join(fixture.repo, "harness", standard), "utf8"),
      );
    },
  );

  test(
    "a standard the center revises reaches the edge on its next sync, and a local edit remains a candidate",
    { timeout: 60_000 },
    async (t) => {
      const fixture = await initializedCenterWithEdge();
      t.after(() => fixture.close());
      assert.equal((await fixture.edgeSync()).ok, true);
      const baseline = readFileSync(path.join(fixture.repo, "harness", standard), "utf8"),
        baseRevision = fixture.edgeRevision(),
        revised = `${baseline.trimEnd()}\n\nRevised at the center.\n`;
      await fixture.centerSubmit(standard, revised);
      assert.equal(readFileSync(path.join(fixture.workspace, "harness", standard), "utf8"), baseline);
      const synced = await fixture.edgeSync([standard]);
      assert.equal(synced.ok, true, JSON.stringify(synced).slice(0, 500));
      assert.equal(readFileSync(path.join(fixture.workspace, "harness", standard), "utf8"), revised);
      assert.ok((fixture.edgeRevision() ?? 0) > (baseRevision ?? 0), "the mirror revision names the newer version");
      // The standards are outside this edge's write scope, so a local edit is a working-copy
      // candidate the mirror never overwrites; the center's newer revision still lands on the
      // next sync and the scan names the local candidate (retired: three-way conflict staging,
      // dec_9284BD61 / owner ruling 2026-10-14).
      const local = `${revised.trimEnd()}\n\nEdited on the edge.\n`;
      writeFileSync(path.join(fixture.workspace, "harness", standard), local);
      await fixture.centerSubmit(standard, `${revised.trimEnd()}\n\nRevised at the center again.\n`);
      assert.equal(readFileSync(path.join(fixture.workspace, "harness", standard), "utf8"), local);
      const again = await fixture.edgeSync();
      assert.equal(again.ok, true, JSON.stringify(again).slice(0, 500));
      assert.equal(
        readFileSync(path.join(fixture.workspace, "harness", standard), "utf8"),
        local,
        "the mirror never overwrites a local working-copy candidate",
      );
      const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId)!,
        scan = scanFleetMirrorWorktree(view, fixture.workspace, [standard]);
      assert.deepEqual(
        scan.changes.map((change) => ({ path: change.path, base: change.baseBlobSha256 !== null })),
        [{ path: standard, base: true }],
        "the scan names the local edit as a candidate against its mirrored base",
      );
      assert.equal(fixture.mirrorBytes(standard) !== null, true, "the center's newer bytes are in the mirror");
    },
  );

  test("a center retirement removes only its selected materialized edge path", { timeout: 60_000 }, async (t) => {
    const fixture = await initializedCenterWithEdge();
    t.after(() => fixture.close());
    assert.equal((await fixture.edgeSync()).ok, true);
    const target = path.join(fixture.workspace, "harness", standard);
    assert.equal(existsSync(target), true);
    await fixture.centerRetire(standard);
    assert.equal((await fixture.edgeSync([standard])).ok, true);
    assert.equal(existsSync(target), false, "a confirmed center retirement deletes the mirrored file");
    assert.equal(
      existsSync(path.join(fixture.workspace, "harness", "context", "README.md")),
      true,
      "unselected materialized files remain in place",
    );
  });

  test(
    "scan ignores center documents that were never materialized but reports deletion of a materialized document",
    { timeout: 60_000 },
    async (t) => {
      const fixture = await initializedCenterWithEdge();
      t.after(() => fixture.close());
      assert.equal((await fixture.edgeSync()).ok, true);
      const view = locateFleetMirrorView(fixture.viewRoot, fixture.repoId)!;
      const centerOnly = "tasks/task-center/artifacts/dispatch-report.md";
      const withCenterOnly = {
        ...view,
        entries: new Map([...view.entries, [centerOnly, view.entries.get(standard)!]]),
      };
      const centerOnlyScan = scanFleetMirrorWorktree(withCenterOnly, fixture.workspace, [centerOnly]);
      assert.deepEqual(centerOnlyScan.deletedPaths, [], "a center-only document is not an edge deletion");

      rmSync(path.join(fixture.workspace, "harness", standard));
      const deletionScan = scanFleetMirrorWorktree(view, fixture.workspace, [standard]);
      assert.deepEqual(deletionScan.deletedPaths, [standard]);
      assert.equal(deletionScan.blocked[0]?.path, standard);
    },
  );

  test(
    "a document added at the center reaches the edge through openDaemonHost's resident stream",
    { timeout: 60_000 },
    async (t) => {
      const fixture = await initializedCenterWithEdge();
      t.after(() => fixture.close());
      const edge = await fleetEdgeHostFixture(
        t,
        { root: fixture.root, repo: fixture.repo, center: { port: fixture.centerPort }, owners: fixture.owners },
        { repoId, waitForAttachments: true },
      );
      const logical = "skills/worker-handbook/SKILL.md",
        body = "# Worker handbook\n\nAdded after the edge baseline.\n";
      await waitForState(
        () => readReplicaGeneration(path.join(edge.viewRoot, "repos", repoId, "views", nodeId)) !== null,
        "the production resident stream to establish its initial replica generation",
      );
      await fixture.centerSubmit(logical, body);
      assert.equal(existsSync(path.join(edge.edgeRoot, "harness", ...logical.split("/"))), false);
      await waitForState(
        () => existsSync(path.join(edge.edgeRoot, "harness", ...logical.split("/"))),
        "openDaemonHost resident confirmation applies the newly replicated document",
      );
      assert.equal(readFileSync(path.join(edge.edgeRoot, "harness", ...logical.split("/")), "utf8"), body);
    },
  );
});
