// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { makeTaskEventReader, openFleetStorage } from "@harness-anything/storage";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { fleetReplicationFixture, replicationRepoId, waitForState } from "./fleet-replication.fixture.ts";
import { runFleetReplicaSync } from "../src/daemon-host/fleet/replica-sync.ts";
import { readReplicaGeneration, replicaQuarantinePresent } from "../src/fleet-sync/fleet/replica-generation.ts";
import {
  applyFleetMirrorCut,
  locateFleetMirrorView,
  revokeFleetMirrorTree,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import { runFleetEdgeTask } from "../src/daemon-host/fleet-edge-task.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

for (const { gitFollower, materialize } of [
  { gitFollower: undefined, materialize: true },
  { gitFollower: { branch: "main" }, materialize: true },
  { gitFollower: undefined, materialize: false },
])
  test(
    `PG daemon replicates, fences two nodes, submits, and withdraws revoked files (Git ${gitFollower ? "configured" : "unconfigured"}, center tree ${materialize ? "enabled" : "disabled"})`,
    { timeout: 240_000 },
    async (t) => {
      const pg = await pgRuntimeFixture();
      const storage = {
        backend: "postgres" as const,
        connectionString: pg.connectionString,
        authorityConnectionString: pg.managementConnectionString,
        ...(gitFollower ? { gitFollower } : {}),
        materialize,
        nodeTaskMaterializationPolicy: "include_done" as const,
        scope: { tenantId: "tenant", projectId: "project", readers: ["person-owner", "person-local"], policyEpoch: 1 },
      };
      const fixture = await fleetReplicationFixture(t, { mode: "remote-center", storage, replicationKeepaliveMs: 100 }),
        projectHead = () => execFileSync("git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        initialHead = gitFollower ? projectHead() : null,
        source = openFleetStorage({ rootDir: fixture.repo, repoId: replicationRepoId, storage }),
        failures: unknown[] = [],
        streams: { stop: () => Promise<void> }[] = [];
      t.after(async () => {
        await pg.pool.end();
        await pg.close();
      });
      if (!materialize) removeTempRepository(path.join(fixture.repo, "harness"));
      const applied = async (action: Record<string, unknown>) => {
        const result = await fixture.centerRun(action);
        assert.equal(result.outcome, "applied", JSON.stringify(result));
        await fixture.host.settleMaterialization(replicationRepoId, "PG fixture publication");
        return result;
      };
      const start = (nodeId: "edge-one" | "edge-two") => {
        const workspaceRoot = path.join(fixture.root, `${nodeId}-workspace`),
          viewRoot = path.join(fixture.root, `${nodeId}-views`),
          viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", nodeId),
          controller = new AbortController();
        if (!existsSync(path.join(viewDir, "current.json"))) {
          mkdirSync(viewDir, { recursive: true });
          writeFileSync(
            path.join(viewDir, "current.json"),
            JSON.stringify({
              id: "old-v2",
              metadata: {
                schema: "fleet-basebackup/v2",
                repoId: replicationRepoId,
                position: { history: "old-history", sequence: 1, revision: 1 },
                ledgerGeneration: 3,
                projectionSchema: 38,
                readerProfile: { personId: "person-owner", nodeId },
              },
            }),
          );
          assert.equal(readReplicaGeneration(viewDir), null, "a frozen v2 cache is refused before resnapshot");
        }
        const running = runFleetReplicaSync({
            hostname: "127.0.0.1",
            port: fixture.centerPort(),
            ca: fixture.cert,
            servername: "localhost",
            nodeId,
            credential: `secret-${nodeId}`,
            readAccessToken: async () => `device-token-${nodeId}`,
            repoId: replicationRepoId,
            viewRoot,
            diskQuotaBytes: 64 * 1024 * 1024,
            signal: controller.signal,
            onConfirmed: (changedPaths) => {
              applyFleetMirrorCut(viewRoot, replicationRepoId, workspaceRoot, "sync", { viewId: nodeId, changedPaths });
            },
            onRevoked: () => revokeFleetMirrorTree(workspaceRoot),
            onFailure: (error) => failures.push(error),
            onConfirmedFailure: (error) => failures.push(error),
          }),
          stop = async () => {
            controller.abort();
            await running;
          };
        streams.push({ stop });
        return { nodeId, workspaceRoot, viewRoot, viewDir, stop };
      };
      const edgeRun = async (
        edge: ReturnType<typeof start>,
        action: Parameters<typeof runFleetEdgeTask>[0]["payload"]["action"],
        expectApplied = true,
      ) => {
        const result = await runFleetEdgeTask(
          {
            payload: {
              host: "127.0.0.1",
              port: fixture.centerPort(),
              caPath: fixture.certFile,
              servername: "localhost",
              nodeId: edge.nodeId,
              credential: `secret-${edge.nodeId}`,
              principalId: "person-owner",
              repoId: replicationRepoId,
              viewRoot: edge.viewRoot,
              workspaceRoot: edge.workspaceRoot,
              quotaBytes: 64 * 1024 * 1024,
              action,
            },
          },
          async () => `device-token-${edge.nodeId}`,
        );
        if (expectApplied) assert.equal(result.outcome, "applied", JSON.stringify(result));
        return result;
      };
      const converge = async (edge: ReturnType<typeof start>) =>
        waitForState(
          () =>
            readReplicaGeneration(edge.viewDir)?.metadata.position.sequence === source.replicationPosition().sequence,
          () => `PG edge convergence; failures=${JSON.stringify(failures.map(String))}`,
          60_000,
        );
      try {
        const created = await applied({
            kind: "task-create",
            taskId: "task-pg-race",
            title: "PG two-node claim",
            presetId: "docs-task",
            riskTier: "low",
          }),
          packagePath = String(created.packagePath);
        await fixture.openCenter();
        const one = start("edge-one"),
          two = start("edge-two");
        await Promise.all([converge(one), converge(two)]);
        await Promise.all(
          [one, two].map((edge) =>
            waitForState(() => {
              const view = locateFleetMirrorView(edge.viewRoot, replicationRepoId);
              return (
                view !== null &&
                [...view.entries].every(([logical]) => existsSync(path.join(edge.workspaceRoot, "harness", logical)))
              );
            }, "every authored file materialized on both PG edges"),
          ),
        );
        const authoritative = makeTaskEventReader({
          rootDir: fixture.repo,
          repoId: replicationRepoId,
          storage,
        });
        try {
          for (const edge of [one, two]) {
            const view = locateFleetMirrorView(edge.viewRoot, replicationRepoId)!;
            assert.equal(view.headDigest, authoritative.currentCut().headDigest);
            assert.equal(view.revision, authoritative.currentCut().revision);
            for (const [logical, blob] of view.entries)
              assert.deepEqual(
                readFileSync(path.join(edge.workspaceRoot, "harness", logical)),
                Buffer.from(authoritative.readContentBlob(blob.sha256)!),
              );
          }
        } finally {
          await authoritative.drain();
        }
        for (const edge of [one, two])
          writeFileSync(
            path.join(edge.workspaceRoot, "harness", packagePath, "task_plan.md"),
            realizedTaskPlan("PG two-node claim"),
          );
        // A planned task's plan rides the plain doc-submit channel: the start gate reads the
        // canonical plan, and a planned task has no execution to name on the task command. Both
        // edges converge before the two-node start race so neither command carries a stale body.
        const submittedPlan = await edgeRun(one, { kind: "doc-submit", taskId: "task-pg-race" }, false);
        assert.equal(submittedPlan.outcome, "applied", JSON.stringify(submittedPlan));
        await converge(two);
        const results = await Promise.all(
          [one, two].map((edge) => edgeRun(edge, { kind: "task-start", taskId: "task-pg-race" }, false)),
        );
        assert.equal(results.filter((result) => result.outcome === "applied").length, 1, JSON.stringify(results));
        assert.equal(results.filter((result) => result.code === "lease_conflict").length, 1, JSON.stringify(results));
        console.log("PG_FLEET_TWO_NODE_CLAIM accepted=1 rejected=1 code=lease_conflict");

        const generationBeforeDisconnect = readReplicaGeneration(one.viewDir)!.id;
        await one.stop();
        const note = Buffer.from("# PG outage catchup\n\nAn edge authored this while the other node was offline.\n"),
          submitted = await fixture.edgeDocSubmit("edge-two", "notes/pg.md", note);
        assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
        const documents = fixture.centerReader();
        try {
          assert.equal(
            documents.withSession((queries) => queries.readDocument("notes/pg.md")).document?.body,
            note.toString(),
          );
        } finally {
          documents.close();
        }
        const restarted = start("edge-one");
        await converge(restarted);
        assert.equal(
          readReplicaGeneration(restarted.viewDir)!.id,
          generationBeforeDisconnect,
          "an in-window restart resumes the existing generation",
        );
        await waitForState(
          () => existsSync(path.join(restarted.workspaceRoot, "harness/notes/pg.md")),
          "offline commit materialized after edge restart",
        );
        assert.equal(readFileSync(path.join(restarted.workspaceRoot, "harness/notes/pg.md"), "utf8"), note.toString());

        const docs = await applied({
            kind: "task-create",
            taskId: "task-pg-docs",
            title: "PG artifact delivery",
            presetId: "docs-task",
            riskTier: "low",
          }),
          docsPackage = String(docs.packagePath);
        await converge(two);
        await waitForState(
          () => existsSync(path.join(two.workspaceRoot, "harness", docsPackage, "task_plan.md")),
          "remote delivery package materialized",
        );
        writeFileSync(
          path.join(two.workspaceRoot, "harness", docsPackage, "task_plan.md"),
          realizedTaskPlan("PG artifact delivery"),
        );
        await edgeRun(two, { kind: "task-start", taskId: "task-pg-docs", executionId: "execution-pg-docs" });
        const artifact = `${docsPackage}/artifacts/report.md`;
        mkdirSync(path.dirname(path.join(two.workspaceRoot, "harness", artifact)), { recursive: true });
        writeFileSync(path.join(two.workspaceRoot, "harness", artifact), "PG artifact delivery evidence.\n");
        writeFileSync(
          path.join(two.workspaceRoot, "harness", docsPackage, "closeout.md"),
          "## Summary\nDelivered an accepted report.\n## Verification\nTrue PG with two TLS nodes.\n## Residual Risk\nNone in the fixture.\n## Same Mechanism Elsewhere\nExisting artifact delivery.\n",
        );
        const cut = await edgeRun(two, {
          kind: "task-submit",
          taskId: "task-pg-docs",
          executionId: "execution-pg-docs",
        });
        assert.equal(cut.commitSha, null);
        const reader = fixture.centerReader();
        try {
          const completion = reader.withSession((queries) => {
            const snapshot = queries.read("task-pg-docs").snapshot;
            assert.equal(snapshot.task?.status, "done");
            assert.equal(snapshot.executions[0]?.submission?.commitSha, null);
            return queries.readTaskCompletion("task-pg-docs", "execution-pg-docs");
          });
          assert.ok(completion, "submit recorded completion before the explicit retry");
          const completed = await edgeRun(two, { kind: "task-complete", taskId: "task-pg-docs" });
          assert.equal(completed.opId, completion.opId, "complete replays the automatic completion");
        } finally {
          reader.close();
        }
        // dec_C68A9B5C29E1A9A4A6190A7830 CH1 also covers a previously configured follower.
        await fixture.host.settleMaterialization(replicationRepoId, "PG worktree settlement");
        const replay = await fixture.centerRun({ kind: "receipt-show", opId: cut.opId });
        assert.equal(replay.commitSha, null);
        assert.equal(replay.status, "accepted_durable");
        assert.equal(Object.hasOwn(replay, "git"), false);
        assert.equal(Object.hasOwn(cut, "git"), false);
        for (const root of [fixture.repo, one.workspaceRoot, two.workspaceRoot])
          assert.equal(existsSync(path.join(root, "harness", ".git")), false);
        assert.equal(existsSync(path.join(fixture.repo, ".git")), gitFollower !== undefined);
        if (gitFollower) assert.equal(projectHead(), initialHead, "no ledger commit in the project repository");
        if (!materialize)
          assert.equal(
            existsSync(path.join(fixture.repo, "harness")),
            false,
            "a thin center needs no resident authored tree",
          );
        for (const root of [fixture.repo, fixture.userRoot, fixture.stateRoot])
          assert.deepEqual(
            existsSync(root)
              ? readdirSync(root, { recursive: true })
                  .map(String)
                  .filter((name) => /\.sqlite(?:$|-)/u.test(name))
              : [],
            [],
          );
        console.log(
          `PG_DAEMON_LIFECYCLE status=done Git=${gitFollower ? "configured" : "unconfigured"} centerTree=${materialize ? "enabled" : "disabled"} submit=remoteRPC ledgerGitDirs=0 gitReceiptField=absent centerSQLiteFiles=0`,
        );

        await converge(restarted);
        // Even a locally edited copy is withdrawn when repository-read is removed.
        const revokedFile = path.join(restarted.workspaceRoot, "harness/notes/pg.md");
        writeFileSync(revokedFile, "local edit of revoked content\n");
        fixture.owners.keycloak.revoke("person-owner", replicationRepoId, ["repository-read"]);
        const reportedDenial = () =>
          failures.some((error) => (error as { code?: string }).code === "authorization_denied");
        await waitForState(
          () => replicaQuarantinePresent(restarted.viewDir) && !existsSync(revokedFile) && reportedDenial(),
          "live permission narrowing locks the generation, withdraws authored files and reports the denial",
          60_000,
        );
        assert.throws(() => readReplicaGeneration(restarted.viewDir), { code: "authorization_denied" });
        assert.ok(reportedDenial());
        console.log("PG_EDGE restart=converged disconnect=chased permissionNarrowing=filesWithdrawn");
      } finally {
        await Promise.all(streams.map((stream) => stream.stop()));
        source.close();
      }
    },
  );

test("SQLite fleet writes materialize without advancing project or ledger Git", async (t) => {
  const fixture = await fleetReplicationFixture(t, {
    mode: "remote-center",
    storage: { backend: "sqlite", nodeTaskMaterializationPolicy: "include_done" },
  });
  const head = () => execFileSync("git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const before = head();
  const ledgerRoot = path.join(fixture.repo, "harness");
  const legacyGit = (...args: string[]) =>
    execFileSync("git", ["-C", ledgerRoot, ...args], { encoding: "utf8" }).trim();
  legacyGit("init", "-q", "-b", "legacy");
  legacyGit(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "archived ledger",
  );
  const legacyHead = legacyGit("rev-parse", "HEAD");
  const receipt = await fixture.centerRun({
    kind: "task-create",
    taskId: "task-sqlite-fleet",
    title: "SQLite fleet write",
    presetId: "docs-task",
    riskTier: "low",
  });
  assert.equal(receipt.status, "accepted_durable", JSON.stringify(receipt));
  assert.equal(Object.hasOwn(receipt, "git"), false);
  await fixture.host.settleMaterialization(replicationRepoId, "SQLite fleet acceptance");
  assert.equal(existsSync(path.join(ledgerRoot, String(receipt.packagePath), "task_plan.md")), true);
  assert.equal(legacyGit("rev-parse", "HEAD"), legacyHead);
  assert.equal(head(), before);
  console.log(
    "SQLITE_FLEET acceptance=accepted_durable projectHEAD=unchanged oldLedgerHEAD=unchanged taskPlan=visible gitReceiptField=absent",
  );
});
