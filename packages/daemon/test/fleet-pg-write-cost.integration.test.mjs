// harness-test-tier: integration
import assert from "node:assert/strict";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runtimeDefinitionSnapshotArtifact } from "@harness-anything/kernel";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { pgReadinessCount } from "../../storage/test/postgres/pg-explain.fixture.ts";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { withDaemonObservation } from "../src/daemon-host/daemon-operation.ts";
import { runFleetUploadClient } from "../src/daemon-host/fleet/peer.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { definition } from "./fixtures/runtime-ingress.ts";
import { fleetReplicationFixture, replicationRepoId as repoId } from "./fleet-replication.fixture.ts";
import { rawPeer } from "./fleet-tls-session.fixture.ts";

// Count at the server so worker threads, the epoch authority and transaction control are included.
// The isolated cluster logs statement text only. Never print the log or parameter values.
test(
  "Fleet writes bound projection round trips and reauthorize each frame on PostgreSQL",
  { timeout: 120_000 },
  async (t) => {
    const pg = await pgRuntimeFixture();
    t.diagnostic((await pg.adminPool.query("SHOW server_version")).rows[0].server_version);
    await pg.adminPool.query("ALTER DATABASE postgres SET log_parameter_max_length = 0");
    await pg.adminPool.query("ALTER DATABASE postgres SET log_statement = 'all'");
    const log = join(pg.root, "postgres.log"),
      traffic = [];
    const f = await fleetReplicationFixture(t, {
      storage: {
        backend: "postgres",
        connectionString: pg.connectionString,
        authorityConnectionString: pg.managementConnectionString,
        materialize: false,
        scope: { tenantId: "tenant", projectId: "project", readers: ["person-owner", "person-local"], policyEpoch: 1 },
      },
      replicationSnapshotWarmEnabled: false,
    });
    t.after(async () => {
      await pg.pool.end();
      await pg.close();
    });
    const verify = t.mock.method(f.owners, "verifyHuman");
    let admissionEnd;
    for (const name of ["run", "runtimeIngress"]) {
      const invoke = f.host[name];
      t.mock.method(f.host, name, (...args) => {
        admissionEnd ??= statSync(log).size;
        return invoke(...args);
      });
    }
    const center = await withDaemonObservation(
        {
          begin: ({ method }) => ({
            update() {},
            end(trace) {
              if (method.startsWith("fleet.")) traffic.push({ method, ...trace });
            },
          }),
        },
        f.openCenter,
      ),
      nodeId = "edge-one",
      credential = "secret-edge-one",
      peer = await rawPeer(f.track, center.port, f.cert, nodeId, credential),
      metadata = () => peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "metadata", repoId }),
      { writerEpoch } = await metadata(),
      upload = async (path, body, mediaType) =>
        (
          await runFleetUploadClient({
            port: center.port,
            ca: f.cert,
            nodeId,
            credential,
            repoId,
            readAccessToken: f.owners.readAccessToken(nodeId),
            changes: [{ path, body, mediaType }],
          })
        )[0];
    const fd = openSync(log, "r");
    t.after(() => closeSync(fd));
    const samples = [];
    async function measure(label, frame) {
      const calls = verify.mock.callCount(),
        offset = statSync(log).size;
      admissionEnd = undefined;
      const start = performance.now();
      const reply = await peer.request({ ...frame, repoId, messageId: label, opId: label, writerEpoch });
      const elapsed = performance.now() - start;
      assert.ok(admissionEnd !== undefined, label);
      const bytes = Buffer.alloc(statSync(log).size - offset);
      assert.equal(readSync(fd, bytes, 0, bytes.length, offset), bytes.length);
      const statements = (end) =>
        [
          ...bytes
            .subarray(0, end)
            .toString()
            .matchAll(/LOG:\s+(?:statement|execute [^:]+): (\w[^\n]*)/gu),
        ].map((m) => m[1]);
      const queries = statements(bytes.length);
      assert.equal(traffic.at(-1)?.method, frame.schema, reply.code);
      const spans = traffic.at(-1).phases.map(({ name, startedAtMs, endedAtMs }) => [name, endedAtMs - startedAtMs]);
      const row = {
        label,
        sql: queries.length,
        readiness: pgReadinessCount(bytes.toString()),
        authSQL: statements(admissionEnd - offset).length,
        verifies: verify.mock.callCount() - calls,
        saves: queries.filter((q) => q.startsWith("SAVEPOINT")).length,
        cuts: queries.filter((q) => q.includes("watermark::text")).length,
        begin: queries.filter((q) => q.startsWith("BEGIN")).length,
        ms: Number(elapsed.toFixed(2)),
        spans,
        result: reply.code ?? reply.outcome ?? reply.schema,
      };
      t.diagnostic(JSON.stringify(row));
      samples.push(row);
      assert.ok(queries.length > 0);
      return reply;
    }
    for (let i = 0; i < 4; ++i) {
      const taskId = `task_${String(i + 1).padStart(26, "0")}`,
        title = `Write profile ${i}`,
        task = (action) => ({
          schema: "fleet.task.command/v1",
          taskId,
          action: { ...action, taskId },
          docChanges: null,
          mirrorBaseCut: null,
        });
      const created = await measure(
        `create-${i}`,
        task({ kind: "task-create", presetId: "docs-task", title, plan: realizedTaskPlan(title) }),
      );
      assert.equal(created.outcome, "applied", created.code);
      const started = await measure(`start-${i}`, task({ kind: "task-start", executionId: "exe-cost-" + i }));
      assert.equal(started.outcome, "applied", started.receipt?.rejectionExplanation ?? started.code);
      const executionId = started.receipt.executionId;
      assert.ok(executionId);
      const path = created.receipt.packagePath.replace(/^harness\//u, "") + "/artifacts/note.md",
        candidate = await upload(path, "A note " + i, "text/markdown");
      const submit = {
        schema: "fleet.doc.submit/v1",
        taskId,
        executionId: null,
        baseLedgerSha: (await metadata()).baseLedgerSha,
        changes: [{ path, baseBlobSha256: null, policyId: "markdown-body-replaceable/v1", candidate }],
      };
      if (i === 0) {
        const count = f.eventCount();
        f.owners.keycloak.revoke("person-owner", repoId, ["repository-read"]);
        const denied = await peer.request({
          ...submit,
          repoId,
          messageId: "deny-read",
          opId: "deny-read",
          writerEpoch,
        });
        assert.equal(denied.code, "task_read_failed");
        assert.equal(f.eventCount(), count);
        f.owners.keycloak.permit("person-owner", repoId, ["repository-read"]);
      }
      const doc = await measure(`doc-${i}`, submit);
      assert.equal(doc.outcome, "applied", doc.receipt?.rejectionExplanation ?? doc.code);
      const dispatchKey = `write-cost-${i}`,
        identity = runtimeDispatchIdentity(repoId, dispatchKey),
        snapshot = { ...definition, instanceId: "worker-" + i },
        artifact = runtimeDefinitionSnapshotArtifact(snapshot),
        result = await upload("definition.txt", artifact.body, "text/plain; charset=utf-8"),
        scope = { taskId, executionId, role: "implementer" };
      const dispatch = {
        schema: "fleet.runtime.event/v1",
        eventType: "runtime_dispatch_requested",
        result,
        payload: {
          ...identity,
          ...scope,
          dispatchKey,
          instanceId: snapshot.instanceId,
          installationId: snapshot.installationId,
          kindId: snapshot.kindId,
          definitionSnapshotRef: artifact.ref,
          definitionSnapshot: snapshot,
        },
        dispatchContext: { ...scope, launchGeneration: 1 },
      };
      const applied = await measure(`dispatch-${i}`, dispatch);
      assert.equal(applied.schema, "fleet.runtime.event.result/v1", applied.message ?? applied.code);
      const before = f.eventCount();
      const denied = await measure(`rejected-${i}`, {
        schema: "fleet.runtime.event/v1",
        eventType: "runtime_session_exited",
        result: null,
        dispatchContext: null,
        payload: { ...identity, dispatchId: runtimeDispatchIdentity(repoId, "unrelated").dispatchId },
      });
      assert.equal(denied.code, "execution_credential_rejected");
      assert.equal(f.eventCount(), before);
      if (i === 3) {
        const wrongKey = "wrong-lease",
          wrong = await peer.request({
            ...dispatch,
            repoId,
            messageId: wrongKey,
            opId: wrongKey,
            writerEpoch,
            result: await upload("definition.txt", artifact.body, "text/plain; charset=utf-8"),
            payload: {
              ...dispatch.payload,
              ...runtimeDispatchIdentity(repoId, wrongKey),
              dispatchKey: wrongKey,
              executionId: "other",
            },
            dispatchContext: { ...dispatch.dispatchContext, executionId: "other" },
          });
        assert.equal(wrong.code, "runtime_task_lease_required");
        assert.equal(f.eventCount(), before);
        const frame = {
          ...task({ kind: "task-create", presetId: "docs-task", title, plan: realizedTaskPlan(title) }),
          repoId,
          writerEpoch,
        };
        const stale = await peer.request({ ...frame, messageId: "stale", opId: "stale", writerEpoch: writerEpoch + 1 });
        assert.equal(stale.code, "writer_epoch_stale");
        assert.equal(f.eventCount(), before);
        f.owners.keycloak.revoke("person-owner", repoId, ["task-create"]);
        const revoked = await peer.request({ ...frame, messageId: "revoked", opId: "revoked" });
        assert.equal(revoked.code, "authorization_denied");
        assert.equal(f.eventCount(), before);
      }
    }
    // Three warm passes must each fit the combined 650-statement budget.
    const budgets = {
      create: { sql: 154, begin: 14, cuts: 5 },
      start: { sql: 213, begin: 14, cuts: 8 },
      doc: { sql: 112, begin: 9, cuts: 6 },
      dispatch: { sql: 144, begin: 10, cuts: 4 },
      rejected: { sql: 27, begin: 3, cuts: 2 },
    };
    for (let i = 1; i < 4; i++) {
      const warm = samples.filter((row) => row.label.endsWith("-" + i));
      assert.equal(warm.length, Object.keys(budgets).length);
      const total = warm.reduce((sum, row) => sum + row.sql, 0);
      assert.ok(warm.reduce((sum, row) => sum + row.readiness, 0) <= 3, "redundant event readiness probes");
      assert.ok(total <= 650, `warm iteration ${i} used ${total} statements`);
    }
    for (const row of samples) {
      const [kind, iteration] = row.label.split("-");
      assert.equal(row.verifies, kind === "doc" ? 2 : 1, row.label);
      if (iteration === "0") continue;
      assert.equal(row.authSQL, 1, row.label);
      for (const [key, limit] of Object.entries(budgets[kind]))
        assert.ok(row[key] <= limit, `${row.label} used ${row[key]} ${key}, budget ${limit}`);
      assert.ok(row.saves <= (kind === "doc" ? 2 : 0), row.label);
    }
  },
);
