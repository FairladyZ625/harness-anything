// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  actionDeclarations,
  compileEntityDocumentRematerialization,
  compileRelationCreatedEvent,
  relationEventWritePlan,
  resolveHarnessLayout,
  sha256Text,
  taskLifecycleWritePlan,
} from "@harness-anything/kernel";
import {
  enterCenterMigrating,
  makeTaskProjectionReader,
  makeTaskEventStore,
  makeTaskProjection,
  readNodeMaterializationPolicyDelta,
  writeCenterSwitchoverFence,
  writeWriterEpochRetirementSeal,
} from "@harness-anything/storage";
import { taskCreated, relation } from "../../storage/test/store/relation-graph-projection.fixtures.ts";
import { fleetNodeClaimFixture } from "./fleet-node-claim.fixtures.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { withReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { openFencedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import * as fleetEdgeDispatchContextDedupeCases from "./fleet-edge-dispatch-context-dedupe.cases.ts";
import * as fleetOperationalBusinessReadCases from "./fleet-operational-business-read.cases.ts";
import * as fleetGuiReplicaScopeCases from "./fleet-gui-replica-scope.cases.ts";

const actor = { principal: { personId: "person-one" }, executor: null } as const;

async function fixture(t: TestContext, options?: { readonly includeDoneProjections?: boolean }) {
  const plans = new Map<string, string>();
  const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true, {}, async (rootDir) => {
    const store = makeTaskEventStore({ rootDir, repoId: "lease-repo" }),
      projection = makeTaskProjection({ rootDir, eventStore: store });
    try {
      projection.catchUp();
      for (const [taskId, status] of [
        ["task_done_mirror", "done"],
        ["task_active_mirror", "planned"],
        ["task_held_mirror", "done"],
      ] as const) {
        const base = taskCreated(store.currentCut().revision + 1, taskId),
          event = {
            ...base,
            payload: { ...base.payload, task: { ...base.payload.task, status, packageDisposition: "active" as const } },
          },
          plan = taskLifecycleWritePlan(event);
        store.append({ event, plan, blobs: [] });
        projection.apply(event, plan);
        const packagePath = projection.read(taskId).packagePath!,
          logical = `${packagePath}/task_plan.md`;
        plans.set(taskId, logical);
        const docs = compileEntityDocumentRematerialization({
          actor,
          source: "local",
          occurredAt: "2026-11-15T00:00:00.000Z",
          opId: `docs-${taskId}`,
          workspaceRevision: store.currentCut().revision + 1,
          entityRefs: [`task/${taskId}`],
          rationale: "mirror fixture",
          updates: [
            {
              path: logical,
              body: realizedTaskPlan(taskId),
              mediaType: "text/markdown",
              policyId: "markdown-body-replaceable/v1",
            },
            ...(taskId === "task_done_mirror" && options?.includeDoneProjections
              ? [
                  {
                    path: `${packagePath}/INDEX.md`,
                    body: "# Canonical task_done_mirror INDEX\n",
                    mediaType: "text/markdown",
                    policyId: "markdown-body-replaceable/v1",
                  },
                  {
                    path: `${packagePath}/executions/exe_done.md`,
                    body: "# Canonical task_done_mirror execution\n",
                    mediaType: "text/markdown",
                    policyId: "markdown-body-replaceable/v1",
                  },
                ]
              : []),
            ...(taskId === "task_held_mirror"
              ? [
                  {
                    path: `${packagePath}/task-notes.md`,
                    body: "Held package body\n",
                    mediaType: "text/markdown",
                    policyId: "markdown-body-replaceable/v1",
                  },
                ]
              : []),
          ],
        });
        store.append(docs);
        projection.apply(docs.event, docs.plan);
      }
      const { strength: _strength, ...record } = relation({
          source: "task/task_active_mirror",
          target: "task/task_held_mirror",
          type: "depends-on",
        }),
        event = compileRelationCreatedEvent({
          record: { ...record, targetObservedVersion: null },
          actor,
          source: "local",
          occurredAt: "2026-11-15T00:00:00.000Z",
          opId: "mirror-held",
          workspaceRevision: store.currentCut().revision + 1,
        }),
        plan = relationEventWritePlan(event);
      store.append({ event, plan, blobs: [] });
      projection.apply(event, plan);
      store.materialize();
    } finally {
      projection.close();
      await store.drain();
    }
  });
  const edge = async (nodeId: "node-one" | "node-two", options: Parameters<typeof fleetEdgeHostFixture>[2] = {}) => {
    const viewRoot = path.join(f.root, nodeId);
    await catchUpReplica({ ...f.peer(nodeId), viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
    const e = await fleetEdgeHostFixture(t, f, { ...options, viewRoot, nodeId, name: nodeId });
    const file = (taskId: string) => path.join(resolveHarnessLayout(e.edgeRoot).authoredRoot, plans.get(taskId)!);
    return { ...e, file };
  };
  return { f, edge, plans };
}

test(
  "real replica mirrors reconcile node policy and subsequent pulls preserve that policy and other nodes",
  { timeout: 180_000 },
  async (t) => {
    const { f, edge } = await fixture(t),
      one = await edge("node-one"),
      two = await edge("node-two");
    for (const e of [one, two]) {
      const receipt = await e.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    }
    const done = one.file("task_done_mirror"),
      backupSettingsFile = resolveHarnessLayout(one.edgeRoot).settingsLocalPath;
    const retention = await one.command({ kind: "settings-update", fleetBackupRetentionCount: 5 });
    assert.equal(retention.outcome, "applied", JSON.stringify(retention));
    const beforeBackup = readFileSync(backupSettingsFile, "utf8");
    assert.equal(JSON.parse(beforeBackup).fleetBackup.retentionCount, 5);
    const initialCenterYaml = readFileSync(path.join(f.repo, "harness/harness.yaml"), "utf8"),
      twoSettings = readFileSync(resolveHarnessLayout(two.edgeRoot).settingsLocalPath, "utf8"),
      initialRevision = f.eventCount();
    const noKey = await one.command({ kind: "settings-update", fleetBackupEnabled: true });
    assert.equal(noKey.outcome, "op_rejected", JSON.stringify(noKey));
    assert.equal(noKey.code, "invalid_field", JSON.stringify(noKey));
    assert.equal(readFileSync(backupSettingsFile, "utf8"), beforeBackup);
    const mixed = await one.command({
      kind: "settings-update",
      fleetBackupRetentionCount: 6,
      wipLimit: 61,
    });
    assert.equal(mixed.outcome, "op_rejected");
    assert.equal(mixed.code, "invalid_field");
    assert.equal(readFileSync(backupSettingsFile, "utf8"), beforeBackup);
    const backup = await one.command({
      kind: "settings-update",
      fleetBackupEnabled: true,
      fleetBackupEncryptionKeyEnv: "HA_TEST_FLEET_BACKUP_KEY",
    });
    assert.equal(backup.outcome, "applied", JSON.stringify(backup));
    const expectedBackup = { enabled: true, retentionCount: 5, encryptionKeyEnv: "HA_TEST_FLEET_BACKUP_KEY" };
    assert.deepEqual(JSON.parse(readFileSync(backupSettingsFile, "utf8")).fleetBackup, expectedBackup);
    assert.ok(existsSync(done));
    assert.ok(existsSync(two.file("task_done_mirror")));
    assert.equal(
      (await one.command({ kind: "settings-update", taskMaterializationPolicy: "in_flight" })).outcome,
      "applied",
    );
    assert.equal(existsSync(done), false, "unheld done files must be withdrawn from the actual mirror");
    assert.equal(existsSync(path.dirname(done)), false, "an empty managed done package is withdrawn");
    assert.ok(existsSync(one.file("task_active_mirror")));
    assert.ok(existsSync(one.file("task_held_mirror")));
    assert.equal(f.eventCount(), initialRevision, "policy changes must not append center events");
    assert.equal(readFileSync(path.join(f.repo, "harness/harness.yaml"), "utf8"), initialCenterYaml);
    // An unrelated center settings event advances the live stream without creating another
    // connection for this node. Node policy must hold on both that callback and a full pull.
    const added = await f.command("node-one", { kind: "settings-update", reviewReturnBudget: 3 });
    assert.equal(added.outcome, "applied", JSON.stringify(added));
    await f.host.settleMaterialization("lease-repo", "fixture center advance");
    const revision = f.eventCount(),
      nextView = one.viewRoot,
      centerYaml = readFileSync(path.join(f.repo, "harness/harness.yaml"), "utf8");
    await catchUpReplica({ ...f.peer("node-one"), viewRoot: nextView, diskQuotaBytes: 64 * 1024 * 1024 });
    applyFleetMirrorCut(nextView, "lease-repo", one.edgeRoot, "pull");
    assert.deepEqual(JSON.parse(readFileSync(backupSettingsFile, "utf8")).fleetBackup, expectedBackup);
    assert.equal(existsSync(done), false, "a later full replica pull must not restore skipped done files");
    const markerPath = path.join(resolveHarnessLayout(one.edgeRoot).localRoot, "fleet-materialized.json");
    const legacyMarker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    delete legacyMarker.nodeTaskMaterializationPolicy;
    writeFileSync(markerPath, JSON.stringify(legacyMarker));
    assert.equal(
      (await one.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" })).outcome,
      "applied",
    );
    assert.ok(existsSync(done));
    assert.ok(
      existsSync(path.join(path.dirname(one.file("task_held_mirror")), "task-notes.md")),
      "a legacy marker must use the previously stored in_flight policy to hydrate a held package",
    );
    const unowned = path.join(path.dirname(done), "personal-notes.txt");
    writeFileSync(unowned, "Keep this local file\n");
    const includeDoneMarker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    delete includeDoneMarker.nodeTaskMaterializationPolicy;
    writeFileSync(markerPath, JSON.stringify(includeDoneMarker));
    const original = readFileSync(done, "utf8");
    writeFileSync(done, original + "\nLocal edit\n");
    const conflict = await one.command({ kind: "settings-update", taskMaterializationPolicy: "in_flight" });
    assert.equal(conflict.outcome, "pending", JSON.stringify(conflict));
    assert.equal(readFileSync(done, "utf8"), original + "\nLocal edit\n");
    writeFileSync(done, original);
    const retry = await one.command({ kind: "settings-update", taskMaterializationPolicy: "in_flight" });
    assert.equal(retry.outcome, "no_changes", JSON.stringify(retry));
    assert.equal(existsSync(done), false, "retry must finish withdrawing the legacy marker's terminal package");
    assert.equal(readFileSync(unowned, "utf8"), "Keep this local file\n");
    const authoredRoot = resolveHarnessLayout(one.edgeRoot).authoredRoot,
      heldDirectory = path.dirname(one.file("task_held_mirror")),
      staleHeldPath = path.join(heldDirectory, "stale-held.md"),
      staleHeldLogical = path.relative(authoredRoot, staleHeldPath).split(path.sep).join("/"),
      marker = JSON.parse(readFileSync(markerPath, "utf8")) as {
        entries: Record<string, string>;
        generation: number;
        revision: number;
        [key: string]: unknown;
      };
    assert.equal(
      JSON.parse(readFileSync(resolveHarnessLayout(one.edgeRoot).settingsLocalPath, "utf8"))
        .nodeTaskMaterializationPolicy,
      "in_flight",
    );
    writeFileSync(staleHeldPath, "Obsolete held document\n");
    marker.entries[staleHeldLogical] = sha256Text("Obsolete held document\n");
    writeFileSync(markerPath, JSON.stringify(marker));
    const selectedPaths = withReplicaGeneration(
      path.join(one.viewRoot, "repos", "lease-repo", "views", "node-one"),
      (generation) => {
        assert.ok(generation);
        assert.equal(marker.generation, generation.metadata.ledgerGeneration);
        const reader = makeTaskProjectionReader({
          rootDir: generation.rootDir,
          projectionPath: generation.projectionPath,
        });
        try {
          return reader.withSession(
            (projection) =>
              readNodeMaterializationPolicyDelta(
                projection,
                "include_done",
                Object.keys(marker.entries),
                "in_flight",
                marker.revision,
              ).selectedPaths,
          );
        } finally {
          reader.close();
        }
      },
    );
    assert.ok(selectedPaths.includes(staleHeldLogical), "policy delta selects stale owned paths for a full package");
    const restored = await one.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" });
    assert.equal(restored.outcome, "applied", JSON.stringify(restored));
    const restoredMarker = JSON.parse(readFileSync(markerPath, "utf8")) as { entries: Record<string, string> };
    assert.equal(Object.hasOwn(restoredMarker.entries, staleHeldLogical), false, "reconcile updates marker ownership");
    assert.ok(
      existsSync(path.join(path.dirname(one.file("task_held_mirror")), "task-notes.md")),
      "restoring include_done must hydrate a previously held partial task package",
    );
    assert.equal(
      existsSync(staleHeldPath),
      false,
      `restoring a full package must remove stale owned path ${staleHeldLogical}`,
    );
    unlinkSync(unowned);
    const fullOriginal = readFileSync(done, "utf8");
    writeFileSync(done, fullOriginal + "\nLocal edit\n");
    const pending = await one.command({ kind: "settings-update", taskMaterializationPolicy: "none" });
    assert.equal(pending.outcome, "pending");
    assert.match(JSON.stringify(pending.warnings), /task_done_mirror/u);
    assert.equal(readFileSync(done, "utf8"), fullOriginal + "\nLocal edit\n");
    writeFileSync(done, fullOriginal);
    assert.equal(
      (await one.command({ kind: "settings-update", taskMaterializationPolicy: "none" })).outcome,
      "no_changes",
    );
    assert.equal(existsSync(done), false);
    assert.equal(existsSync(path.dirname(done)), false);
    assert.ok(existsSync(one.file("task_active_mirror")));
    assert.ok(existsSync(one.file("task_held_mirror")));
    applyFleetMirrorCut(nextView, "lease-repo", one.edgeRoot, "pull");
    assert.equal(existsSync(done), false);
    assert.equal(f.eventCount(), revision, "node filtering must not append canonical retirements or settings");
    assert.equal(readFileSync(path.join(f.repo, "harness/harness.yaml"), "utf8"), centerYaml);
    assert.equal(readFileSync(resolveHarnessLayout(two.edgeRoot).settingsLocalPath, "utf8"), twoSettings);
    assert.ok(existsSync(two.file("task_done_mirror")));
  },
);

test("edge WIP update accepts unchanged Fleet backup values", { timeout: 180_000 }, async (t) => {
  const { edge } = await fixture(t),
    one = await edge("node-one"),
    retention = await one.command({ kind: "settings-update", fleetBackupRetentionCount: 5 });
  assert.equal(retention.outcome, "applied", JSON.stringify(retention));
  const backupSettingsFile = resolveHarnessLayout(one.edgeRoot).settingsLocalPath,
    beforeBackup = readFileSync(backupSettingsFile, "utf8"),
    backup = JSON.parse(beforeBackup).fleetBackup,
    fullSettingsUpdate = await one.command({
      kind: "settings-update",
      wipLimit: 60,
      fleetBackupEnabled: backup.enabled,
      fleetBackupRetentionCount: backup.retentionCount,
      fleetBackupEncryptionKeyEnv: backup.encryptionKeyEnv,
    });

  assert.equal(fullSettingsUpdate.outcome, "applied", JSON.stringify(fullSettingsUpdate));
  assert.equal(readFileSync(backupSettingsFile, "utf8"), beforeBackup);
  assert.equal(JSON.parse(String(fullSettingsUpdate.evidence)).settings.tasks.wipLimit, 60);
});

test(
  "retrying a partial include_done restore materializes the formerly conflicting file",
  { timeout: 180_000 },
  async (t) => {
    const { edge } = await fixture(t),
      one = await edge("node-one"),
      heldNotes = path.join(path.dirname(one.file("task_held_mirror")), "task-notes.md");
    assert.equal(
      (await one.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" })).outcome,
      "applied",
    );
    assert.equal(
      (await one.command({ kind: "settings-update", taskMaterializationPolicy: "in_flight" })).outcome,
      "applied",
    );
    assert.equal(existsSync(heldNotes), false, "in_flight leaves the held terminal task's full body absent");
    writeFileSync(heldNotes, "local candidate\n");

    const conflicted = await one.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" });
    assert.equal(conflicted.outcome, "pending", JSON.stringify(conflicted));
    assert.ok(existsSync(heldNotes), "a conflicting local candidate remains untouched");
    unlinkSync(heldNotes);

    const retried = await one.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" });
    assert.equal(retried.outcome, "no_changes", JSON.stringify(retried));
    assert.equal(readFileSync(heldNotes, "utf8"), "Held package body\n");
  },
);

test(
  "switching remote-edge policy to include_done auto-rebuilds drifted INDEX.md and executions/*.md without local conflicts",
  { timeout: 180_000 },
  async (t) => {
    const { edge } = await fixture(t, { includeDoneProjections: true }),
      one = await edge("node-one"),
      donePlan = one.file("task_done_mirror"),
      doneDir = path.dirname(donePlan),
      doneIndex = path.join(doneDir, "INDEX.md"),
      doneExec = path.join(doneDir, "executions", "exe_done.md");
    assert.equal(existsSync(doneIndex), false, "in_flight starts without terminal projections");

    mkdirSync(path.dirname(doneExec), { recursive: true });
    writeFileSync(doneIndex, "# Drifted local INDEX\n");
    writeFileSync(doneExec, "# Drifted local execution\n");

    const reconciled = await one.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" });
    assert.equal(reconciled.outcome, "applied", JSON.stringify(reconciled));
    assert.equal(reconciled.warnings ?? undefined, undefined, JSON.stringify(reconciled));
    assert.equal(readFileSync(doneIndex, "utf8"), "# Canonical task_done_mirror INDEX\n");
    assert.equal(readFileSync(doneExec, "utf8"), "# Canonical task_done_mirror execution\n");

    // Negative check: drifting both INDEX.md and authored task_plan.md on prune still protects task_plan.md.
    const canonicalPlan = readFileSync(donePlan, "utf8");
    writeFileSync(doneIndex, "# Drifted before in_flight\n");
    writeFileSync(donePlan, canonicalPlan + "\nLocal authored edit\n");
    const conflict = await one.command({ kind: "settings-update", taskMaterializationPolicy: "in_flight" });
    assert.equal(conflict.outcome, "pending", JSON.stringify(conflict));
    assert.match(JSON.stringify(conflict.warnings), /task_plan\.md/u);
    assert.doesNotMatch(JSON.stringify(conflict.warnings), /INDEX\.md/u);
    assert.equal(readFileSync(donePlan, "utf8"), canonicalPlan + "\nLocal authored edit\n");
  },
);

test(
  "remote-edge policy changes reconcile the replica when authored-tree materialization is disabled",
  { timeout: 180_000 },
  async (t) => {
    const { edge } = await fixture(t),
      pg = await pgRuntimeFixture();
    t.after(async () => {
      await pg.pool.end();
      await pg.close();
    });
    const edgeStorage = {
        backend: "postgres" as const,
        connectionString: pg.connectionString,
        authorityConnectionString: pg.managementConnectionString,
        materialize: false,
        scope: { tenantId: "edge-test", projectId: "edge-test", readers: [], policyEpoch: 1 },
      },
      postgresCell = (input: Parameters<typeof openRepoCell>[0]) =>
        openRepoCell({
          ...input,
          storage: edgeStorage,
        }),
      one = await edge("node-one", { openCell: postgresCell }),
      two = await edge("node-two"),
      done = one.file("task_done_mirror");

    const authoredTreePublisher = makeTaskEventStore({
      rootDir: one.edgeRoot,
      repoId: "lease-repo",
      mode: "remote-edge",
      storage: edgeStorage,
    });
    try {
      assert.throws(
        () => authoredTreePublisher.materialize({ reconcileNodePolicy: true }),
        (error: unknown) => {
          assert.equal((error as { readonly code?: string }).code, "materialization_failed");
          assert.match((error as Error).message, /Authored tree materialization is disabled/u);
          return true;
        },
      );
    } finally {
      await authoredTreePublisher.drain();
    }

    for (const e of [one, two]) {
      const receipt = await e.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" });
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    }
    assert.ok(existsSync(done));

    const inFlight = await one.command({ kind: "settings-update", taskMaterializationPolicy: "in_flight" });
    assert.equal(inFlight.outcome, "applied", JSON.stringify(inFlight));
    assert.equal(existsSync(done), false, "the edge replica removes terminal task documents");
    assert.ok(existsSync(one.file("task_active_mirror")), "the edge replica keeps in-flight task documents");
    assert.ok(existsSync(two.file("task_done_mirror")), "another edge keeps its own materialization policy");

    const includeDone = await one.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" });
    assert.equal(includeDone.outcome, "applied", JSON.stringify(includeDone));
    assert.ok(existsSync(done), "switching back re-materializes terminal task documents");
  },
);

test(
  "a demoted remote-edge materializes via its replica with a retired writer epoch and stale migration marker",
  { timeout: 180_000 },
  async (t) => {
    const { f, edge } = await fixture(t),
      e = await edge("node-one"),
      repoId = "lease-repo",
      oldEpoch = 1,
      fencedAt = "2026-11-15T00:00:00.000Z",
      fence = {
        schema: "center-switchover-fence/v1",
        switchoverId: "materialize-cutover",
        repoId,
        state: "fenced_ceded",
        oldEpoch,
        cededEpoch: oldEpoch + 1,
        newEpoch: oldEpoch + 1,
        sourceNodeId: "old-center",
        targetNodeId: "new-center",
        finalRevision: f.eventCount(),
        tipHash: `sha256:${"a".repeat(64)}`,
        newExternalUrl: "https://new-center.example.invalid",
        newLoginUrl: "https://login.example.invalid",
        spkiSha256: `sha256:${"b".repeat(64)}`,
        fencedAt,
      } as const,
      materialize = () => e.command({ kind: "doc-materialize", taskId: "task_done_mirror", paths: [] });
    writeWriterEpochRetirementSeal(e.edgeUser, {
      schema: "writer-epoch-retirement-seal/v1",
      repoId,
      retiredEpoch: oldEpoch,
      newEpoch: oldEpoch + 1,
      retiredAt: fencedAt,
    });
    writeCenterSwitchoverFence(e.edgeUser, fence);
    assert.equal((await materialize()).code, "CENTER_MOVED");
    writeCenterSwitchoverFence(e.edgeUser, { ...fence, state: "demoted_edge", demotedAt: fencedAt });

    const revision = f.eventCount(),
      done = e.file("task_done_mirror");
    const verifyRestore = async () => {
      if (existsSync(done)) unlinkSync(done);
      const receipt = await materialize();
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.match(readFileSync(done, "utf8"), /task_done_mirror/u);
      assert.equal(f.eventCount(), revision);
    };
    await t.test("the retired writer epoch is never consulted", verifyRestore);
    enterCenterMigrating(e.edgeUser, repoId, oldEpoch);
    await t.test("a stale center migration marker does not block host-local commands", verifyRestore);
  },
);

test(
  "the real edge GUI materialize route uses replica bytes, preserves edits and reauthorizes viewer refusal",
  { timeout: 180_000 },
  async (t) => {
    const { f, edge } = await fixture(t),
      e = await edge("node-one"),
      done = e.file("task_done_mirror");
    await e.command({ kind: "settings-update", taskMaterializationPolicy: "none" });
    if (existsSync(done)) unlinkSync(done);
    const skipped = await e.command({ kind: "task-show", taskId: "task_done_mirror" });
    assert.equal(JSON.parse(String(skipped.evidence)).materializationState, "skipped_by_node_policy");
    const active = e.file("task_active_mirror");
    if (existsSync(active)) unlinkSync(active);
    const marker = path.join(resolveHarnessLayout(e.edgeRoot).localRoot, "fleet-materialized.json");
    if (existsSync(marker)) unlinkSync(marker);
    mkdirSync(path.dirname(done), { recursive: true });
    writeFileSync(done, "Unowned local notes\n");
    const initialConflict = await e.command({ kind: "doc-materialize", taskId: "task_done_mirror", paths: [] });
    assert.equal(initialConflict.outcome, "pending", JSON.stringify(initialConflict));
    assert.equal(readFileSync(done, "utf8"), "Unowned local notes\n");
    unlinkSync(done);
    const explain = () =>
      e.host.read(
        "lease-repo",
        "repo.entity.actions.explain",
        {
          schema: "entity-action-explain-request/v1",
          mode: "object",
          entityKind: null,
          refs: ["task/task_done_mirror"],
        },
        { transportKind: "unix-socket" },
      );
    const available = await explain();
    assert.equal(available.subjects[0]?.actions.find(({ action }) => action.id === "materialize")?.available, true);
    const revision = f.eventCount();
    const response = await e.rpc.handle({
      jsonrpc: "2.0",
      id: 400,
      method: "repo.task.materialize",
      params: { repo: { repoId: "lease-repo" }, payload: { taskId: "task_done_mirror" } },
    });
    assert.ok(response && !Array.isArray(response) && "result" in response);
    const receipt = response.result as Record<string, unknown>;
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(receipt.proof, undefined);
    assert.match(readFileSync(done, "utf8"), /task_done_mirror/u);
    assert.equal(existsSync(active), false, "a named restore must not materialize unrelated tasks");
    const restored = await e.command({ kind: "task-show", taskId: "task_done_mirror" });
    assert.equal(JSON.parse(String(restored.evidence)).materializationState, "materialized");
    const original = readFileSync(done, "utf8");
    writeFileSync(done, original + "\nKeep my bytes\n");
    const pending = await e.command({ kind: "doc-materialize", taskId: "task_done_mirror", paths: [] });
    assert.equal(pending.outcome, "pending");
    assert.match(JSON.stringify(pending.warnings), /task_done_mirror/u);
    assert.match(JSON.stringify(pending.guidance), /ha doc status/u);
    assert.equal(readFileSync(done, "utf8"), original + "\nKeep my bytes\n");
    const writes = actionDeclarations
      .filter(({ executionClass }) => executionClass !== "repo-read")
      .map(({ policyAction }) => policyAction);
    f.owners.keycloak.revoke("person-one", "lease-repo", writes);
    const refused = await e.command({ kind: "doc-materialize", taskId: "task_done_mirror", paths: [] });
    assert.equal(refused.code, "authorization_denied", JSON.stringify(refused));
    const policyRefused = await e.command({ kind: "settings-update", taskMaterializationPolicy: "include_done" });
    assert.equal(policyRefused.code, "authorization_denied", JSON.stringify(policyRefused));
    const unavailable = await explain();
    assert.equal(unavailable.subjects[0]?.actions.find(({ action }) => action.id === "materialize")?.available, false);
    assert.equal(f.eventCount(), revision);
    assert.equal(readFileSync(done, "utf8"), original + "\nKeep my bytes\n");
  },
);

test(
  "a replica advancing during materialization authorization requires a fresh decision",
  { timeout: 180_000 },
  async (t) => {
    const { f, edge } = await fixture(t);
    let enter!: () => void,
      release!: () => void,
      hold = false;
    const entered = new Promise<void>((resolve) => (enter = resolve)),
      released = new Promise<void>((resolve) => (release = resolve)),
      answer = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (
        hold &&
        (String(url).endsWith("/authz/resource-server/policy/evaluate") ||
          String(url).endsWith("/protocol/openid-connect/token")) &&
        String(init?.body).includes("doc-materialize")
      ) {
        enter();
        await released;
      }
      return answer(url, init);
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = answer;
      release();
    });
    const e = await edge("node-one"),
      done = e.file("task_done_mirror");
    await e.command({ kind: "settings-update", taskMaterializationPolicy: "none" });
    assert.equal(existsSync(done), false);
    hold = true;
    const restoring = e.command({ kind: "doc-materialize", taskId: "task_done_mirror", paths: [] });
    try {
      const reached = await Promise.race([
        entered.then(() => null),
        restoring.then((receipt) => ({ settled: receipt })),
      ]);
      assert.equal(reached, null, JSON.stringify(reached));
      const advanced = await f.command("node-one", { kind: "settings-update", reviewReturnBudget: 3 });
      assert.equal(advanced.outcome, "applied", JSON.stringify(advanced));
      await f.host.settleMaterialization("lease-repo", "fixture authorization cut advance");
      await catchUpReplica({ ...f.peer("node-one"), viewRoot: e.viewRoot, diskQuotaBytes: 64 * 1024 * 1024 });
    } finally {
      hold = false;
      release();
    }
    const refused = await restoring;
    assert.equal(refused.code, "revision_conflict", JSON.stringify(refused));
    assert.equal(existsSync(done), false);
    assert.equal(
      (await e.command({ kind: "doc-materialize", taskId: "task_done_mirror", paths: [] })).outcome,
      "applied",
    );
    assert.ok(existsSync(done));
  },
);

test(
  "edge doc materialize --all under in_flight restores missing in-flight docs without inflating done tasks or triggering pull-back deletions",
  { timeout: 180_000 },
  async (t) => {
    const { edge } = await fixture(t),
      e = await edge("node-one"),
      done = e.file("task_done_mirror"),
      active = e.file("task_active_mirror"),
      held = e.file("task_held_mirror");
    assert.equal(
      (await e.command({ kind: "settings-update", taskMaterializationPolicy: "in_flight" })).outcome,
      "applied",
    );
    assert.equal(existsSync(done), false);
    assert.ok(existsSync(active));
    assert.ok(existsSync(held));

    // Delete an in-flight document locally and verify bare preview + --all only restore the in-flight cut.
    unlinkSync(active);
    const preview = await e.command({ kind: "doc-materialize", paths: [] });
    // The resident replication stream may restore the deleted file after unlinkSync and before
    // this command reaches the mirror. In that case the preview has nothing left to confirm.
    if (existsSync(active)) {
      assert.equal(preview.outcome, "applied", JSON.stringify(preview));
      assert.equal(preview.status, "settled_no_write", JSON.stringify(preview));
    } else {
      assert.equal(preview.outcome, "op_rejected", JSON.stringify(preview));
      assert.equal(preview.code, "doc_materialize_confirmation_required");
      assert.match(String(preview.summary), /task_active_mirror/u);
    }
    assert.doesNotMatch(String(preview.summary), /task_done_mirror/u);

    const applied = await e.command({ kind: "doc-materialize", paths: [], all: true });
    assert.equal(applied.outcome, "applied", JSON.stringify(applied));
    assert.ok(existsSync(active), "missing in-flight document must be restored by --all");
    assert.equal(existsSync(done), false, "in_flight --all must never materialize unheld done tasks");

    const marker = JSON.parse(
      readFileSync(path.join(resolveHarnessLayout(e.edgeRoot).localRoot, "fleet-materialized.json"), "utf8"),
    ) as { entries: Record<string, string> };
    assert.equal(
      Object.keys(marker.entries).some((logical) => logical.includes("task_done_mirror")),
      false,
      "fleet-materialized.json must remain free of unheld done tasks",
    );

    // Subsequent automatic pull must remain a zero-settlement no-op.
    const pull = applyFleetMirrorCut(e.viewRoot, "lease-repo", e.edgeRoot, "pull");
    assert.equal(pull.outcome, "applied");
    assert.equal(existsSync(done), false);
    assert.ok(existsSync(active));

    // Explicit --task restore still materializes a requested historical done task.
    assert.equal(
      (await e.command({ kind: "doc-materialize", taskId: "task_done_mirror", paths: [] })).outcome,
      "applied",
    );
    assert.ok(existsSync(done));
  },
);

// Consolidated from fleet-edge-dispatch-context-dedupe.integration.test.ts
test(
  "edge dispatch issues 1 WAN runtimeContext.read across center_task_start and caches workspace_preflight until git mutates",
  { timeout: 120_000 },
  fleetEdgeDispatchContextDedupeCases.case_1,
);
test(
  "edge review dispatch issues 1 WAN runtimeContext.read per spawn and reads fresh context on subsequent dispatches",
  { timeout: 120_000 },
  fleetEdgeDispatchContextDedupeCases.case_2,
);

// Consolidated from fleet-operational-business-read.integration.test.ts
test(
  "fleet.operational.read/v1 serves all 9 business read methods with cursor incremental follow and chunked >96KiB transfer",
  { timeout: 60_000 },
  fleetOperationalBusinessReadCases.case_1,
);
test(
  "fleet.operational.read/v1 denies unauthorized users, cross-repo reads, host-wide tails, write actions, and invalid payloads",
  { timeout: 60_000 },
  fleetOperationalBusinessReadCases.case_2,
);
test(
  "fleet.operational.read/v1 admits registered node service-account tokens, enforces repo/agenda boundaries, counts edge-settled token usage, and rejects local-only diagnostics",
  { timeout: 60_000 },
  fleetOperationalBusinessReadCases.case_3,
);
test(
  "fleet.operational.read/v1 paginates large repo.agentRuntime.tokenUsageDetail sets across Fleet transfer memory budgets (F9)",
  { timeout: 60_000 },
  fleetOperationalBusinessReadCases.case_4,
);

// Consolidated from fleet-gui-replica-scope.integration.test.ts
test(
  "GUI reads bind the configured node view and doc previews bind each edge workspace while offline",
  { timeout: 120_000 },
  fleetGuiReplicaScopeCases.case_1,
);
