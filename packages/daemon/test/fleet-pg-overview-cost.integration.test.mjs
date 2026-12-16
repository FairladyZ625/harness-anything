// harness-test-tier: integration
import assert from "node:assert/strict";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { withPgProjectionReadSession } from "@harness-anything/storage/pg/read-only";
import { readFleetLeasesAsync } from "@harness-anything/application/queries";
import { validateFleetOverview } from "../src/daemon-host/fleet/fleet-overview-read.ts";
import { runtimeDefinitionSnapshotArtifact } from "@harness-anything/kernel";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { pgReadinessCount } from "../../storage/test/postgres/pg-explain.fixture.ts";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { runFleetUploadClient } from "../src/daemon-host/fleet/peer.ts";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { definition } from "./fixtures/runtime-ingress.ts";
import { fleetReplicationFixture, replicationNodes, replicationRepoId as repoId } from "./fleet-replication.fixture.ts";
import { rawPeer } from "./fleet-tls-session.fixture.ts";
import { installOverviewProbe } from "./fixtures/fleet-overview-probe.mjs";

async function seed(f) {
  const center = await f.openCenter(),
    ids = [];
  for (let i = 0; i < 4; ++i) {
    const taskId = `task_${String(i + 1).padStart(26, "0")}`,
      nodeId = replicationNodes[i % replicationNodes.length],
      credential = "secret-" + nodeId,
      peer = await rawPeer(f.track, center.port, f.cert, nodeId, credential),
      { writerEpoch } = await peer.request({ schema: "fleet.repo.metadata.get/v1", messageId: "metadata", repoId }),
      request = (label, frame) =>
        peer.request({ ...frame, repoId, writerEpoch, messageId: label + i, opId: label + i }),
      task = (label, action) =>
        request(label, {
          schema: "fleet.task.command/v1",
          taskId,
          action: { ...action, taskId },
          docChanges: null,
          mirrorBaseCut: null,
        }),
      title = "Overview profile " + i,
      created = await task("create", {
        kind: "task-create",
        presetId: "docs-task",
        title,
        plan: realizedTaskPlan(title),
      });
    assert.equal(created.outcome, "applied", created.code);
    const started = await task("start", { kind: "task-start", executionId: "exe-cost-" + i });
    assert.equal(started.outcome, "applied", started.code);
    const executionId = started.receipt.executionId;
    for (let n = 0; n < 4; n++) {
      const progress = await task("progress-" + n, { kind: "task-progress-append", executionId, text: "History " + n });
      assert.equal(progress.outcome, "applied", progress.code);
    }
    const dispatchKey = "overview-cost-" + i,
      snapshot = { ...definition, instanceId: "worker-" + i },
      artifact = runtimeDefinitionSnapshotArtifact(snapshot),
      [result] = await runFleetUploadClient({
        port: center.port,
        ca: f.cert,
        nodeId,
        credential,
        repoId,
        readAccessToken: f.owners.readAccessToken(nodeId),
        changes: [{ path: "definition.txt", body: artifact.body, mediaType: "text/plain; charset=utf-8" }],
      }),
      scope = { taskId, executionId, role: "implementer" },
      applied = await request("dispatch", {
        schema: "fleet.runtime.event/v1",
        eventType: "runtime_dispatch_requested",
        result,
        payload: {
          ...runtimeDispatchIdentity(repoId, dispatchKey),
          ...scope,
          dispatchKey,
          instanceId: snapshot.instanceId,
          installationId: snapshot.installationId,
          kindId: snapshot.kindId,
          definitionSnapshotRef: artifact.ref,
          definitionSnapshot: snapshot,
        },
        dispatchContext: { ...scope, launchGeneration: 1 },
      });
    assert.equal(applied.schema, "fleet.runtime.event.result/v1", applied.code);
    ids.push(taskId);
    peer.close();
  }
  return ids;
}

// Bracket the host call with server log markers. Only report normalized statement shapes.
function readSample(fd, offset, length) {
  const bytes = Buffer.alloc(length);
  assert.equal(readSync(fd, bytes, 0, length, offset), length);
  const entries = [
    ...bytes
      .toString()
      .matchAll(
        /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+) .*?LOG:\s+(?:statement|execute [^:]+): ([\s\S]*?)(?=^\d{4}-\d\d-\d\d |(?![\s\S]))/gmu,
      ),
  ];
  const first = entries.findIndex((m) => m[2].includes("wave9_start"));
  const last = entries.findIndex((m) => m[2].includes("wave9_end"));
  assert.ok(first >= 0 && last > first + 1, `missing PG markers (${entries.length} entries)`);
  const sql = entries.slice(first + 1, last).map((m) =>
    m[2]
      .replace(/'[^']*'/gu, "?")
      .replace(/ha_read_\d+/gu, "ha_read_N")
      .replace(/\s+/gu, " ")
      .trim(),
  );
  const time = (index) => Date.parse(entries[index][1].replace(" ", "T") + "Z");
  return {
    sql: sql.length,
    readiness: pgReadinessCount(
      entries
        .slice(first + 1, last)
        .map((m) => m[0])
        .join(""),
    ),
    begin: sql.filter((q) => q.startsWith("BEGIN")).length,
    cuts: sql.filter((q) => q.includes("watermark::text")).length,
    ms: time(last) - time(first),
    templates: sql,
  };
}

test("Fleet overview and latest dispatches bound PostgreSQL reads per page", { timeout: 120_000 }, async (t) => {
  const pg = await pgRuntimeFixture();
  const version = (await pg.adminPool.query("SHOW server_version")).rows[0].server_version;
  assert.match(version, /^18\.3\b/u);
  await pg.adminPool.query("ALTER DATABASE postgres SET log_parameter_max_length = 0");
  await pg.adminPool.query("ALTER DATABASE postgres SET log_statement = 'all'");
  const probe = installOverviewProbe(t);
  probe.reset();
  execFileSync("git", ["--version"]);
  assert.ok(probe.snapshot().git > 0);
  const storage = {
    backend: "postgres",
    connectionString: pg.connectionString,
    authorityConnectionString: pg.managementConnectionString,
    materialize: false,
    scope: { tenantId: "tenant", projectId: "project", readers: ["person-owner", "person-local"], policyEpoch: 1 },
  };
  const f = await fleetReplicationFixture(t, { storage, replicationSnapshotWarmEnabled: false });
  t.after(async () => {
    await pg.pool.end();
    await pg.close();
  });
  const taskIds = await seed(f);
  const log = join(pg.root, "postgres.log"),
    fd = openSync(log, "r");
  t.after(() => closeSync(fd));
  const overview = () => f.host.read(repoId, "repo.fleet.overview.read", {}, f.localAuth);
  const latest = (ids) => f.host.read(repoId, "repo.task.dispatches", { taskIds: ids, latestOnly: true }, f.localAuth);
  const warm = await overview();
  assert.equal(warm.nodes.length, 4);
  assert.equal(warm.nodes.flatMap((n) => n.leases).length, 4);
  assert.equal((await latest(taskIds)).dispatches.length, 4);
  const samples = [];
  async function measure(name, read) {
    const offset = statSync(log).size;
    await pg.pool.query("SELECT 1 AS wave9_start");
    probe.reset();
    const start = performance.now();
    const result = await read();
    const elapsed = performance.now() - start,
      probes = probe.snapshot();
    await pg.pool.query("SELECT 1 AS wave9_end");
    const { templates, ...metrics } = readSample(fd, offset, statSync(log).size - offset);
    if (!samples.some((s) => s.name === name)) {
      const shapes = [...new Set(templates)];
      t.diagnostic("sequence " + name + " " + JSON.stringify(templates.map((q) => shapes.indexOf(q))));
      for (const [i, shape] of shapes.entries()) t.diagnostic("shape " + name + " " + i + " " + JSON.stringify(shape));
    }
    samples.push({ name, ...metrics, ...probes, hostMs: +elapsed.toFixed(3) });
    t.diagnostic("sample " + JSON.stringify(samples.at(-1)));
    return result;
  }
  t.diagnostic("server " + version);
  for (let i = 0; i < 3; i++) {
    const result = await measure("overview", overview);
    assert.equal(result.nodes.flatMap((n) => n.leases).filter((l) => l.dispatchId).length, 4);
    await measure("latest", () => latest(taskIds));
  }
  await measure("one", () => latest(taskIds.slice(0, 1)));
  for (const row of samples) {
    assert.equal(row.git, 0);
    assert.equal(row.annotations, 0);
    const fleet = row.name === "overview";
    assert.equal(row.begin, fleet ? 1 : 2);
    assert.equal(row.cuts, row.begin);
    assert.equal(row.readiness, 1, row.name);
    assert.ok(row.sql <= (fleet ? 17 : 20), `${row.name}: ${row.sql} statements`);
    assert.equal(row.readerIPC, fleet ? 0 : 2);
    assert.equal(row.pgIPC, fleet ? 0 : 8);
  }
  assert.equal(samples.find((row) => row.name === "latest").sql, samples.at(-1).sql);
  assert.deepEqual(validateFleetOverview(warm), []);
  await verifyIsolation(pg, storage.scope, taskIds);
  await verifyBlockingLabels(f, taskIds);
  const device = f.owners.keycloak.nodeClients.get("harness-node-edge-three").attributes;
  device.harness_device = JSON.stringify({ ...JSON.parse(device.harness_device), state: "removed" });
  const retired = await overview();
  assert.ok(retired.nodes.every((row) => row.nodeId !== "edge-three"));
  assert.equal(retired.nodes.flatMap((row) => row.leases).length, 3);

  // Clone a real materialized lease to cross the page boundary without increasing broker capacity.
  await pg.adminPool.query(
    `INSERT INTO ha_task_snapshots
    (tenant_id, project_id, policy_epoch, readers, task_id, workspace_revision, snapshot, raw_lease)
    SELECT tenant_id, project_id, policy_epoch, readers, id, workspace_revision,
      jsonb_set(snapshot,'{task,taskId}',to_jsonb(id)), jsonb_set(raw_lease,'{taskId}',to_jsonb(id))
    FROM ha_task_snapshots CROSS JOIN (SELECT 'task_' || lpad(n::text,26,'0') AS id FROM generate_series(5,504) n) ids
    WHERE task_id=$1`,
    [taskIds[0]],
  );
  const many = await overview(),
    leases = many.nodes.flatMap((n) => n.leases);
  assert.equal(leases.length, 503);
  assert.equal(new Set(leases.map((l) => l.taskId)).size, 503);
  assert.ok(leases.some((l) => l.taskId === "task_" + "504".padStart(26, "0")));

  f.owners.keycloak.revoke("person-local", repoId, ["repository-read"]);
  const denied = await overview();
  for (const node of denied.nodes) {
    for (const field of ["leases", "recentTasks", "recentDispatches", "recentEvents"])
      assert.equal(node[field].redacted, "authorization_denied");
  }
  f.owners.keycloak.revoke("person-local", repoId, ["fleet-overview-read"]);
  await assert.rejects(overview(), { code: "authorization_denied" });
});

async function verifyBlockingLabels(f, ids) {
  const declaration = await f.centerRun({ kind: "vertical-declaration-migrate" });
  assert.equal(declaration.outcome, "applied", declaration.code);
  for (const [taskId, relationType, targetRef] of [
    [ids[0], "depends-on", "task/" + ids[1]],
    [ids[3], "awaits", "person/person-local"],
  ]) {
    const result = await f.edgeTaskCommand("edge-one", {
      kind: "relation-relate",
      sourceRef: "task/" + taskId,
      targetRef,
      relationType,
      rationale: "acceptance: confirm prerequisite",
      expectedVersion: 0,
    });
    assert.equal(result.outcome, "applied", result.code);
  }
  const overview = await f.host.read(repoId, "repo.fleet.overview.read", {}, f.localAuth);
  const statuses = new Map(overview.nodes.flatMap((node) => node.leases.map((l) => [l.taskId, l.coordinationStatus])));
  assert.deepEqual(
    ids.map((id) => statuses.get(id)),
    ["blocked", "active", "active", "blocked"],
  );
}

async function verifyIsolation(pg, scope, ids) {
  const read = (changes, fn) =>
    withPgProjectionReadSession(
      pg.pool,
      {
        scope: { ...scope, ...changes },
        repoId,
        signal: AbortSignal.timeout(10_000),
        deadlineAt: Date.now() + 10_000,
        pinCut: true,
      },
      fn,
    );
  const filter = { status: "active", leaseOnly: true, limit: 500 };
  const hidden = async (projection) => {
    assert.deepEqual(await readFleetLeasesAsync(projection, filter), { leases: [], dispatches: [] });
    assert.deepEqual(await projection.readLatestRuntimeDispatchesByTaskIds(ids, true), []);
    const tail = await projection.readEventSummaries(0, 20, { fleetNodeIds: ["center", ...replicationNodes] });
    assert.deepEqual(tail.events, []);
    for (const node of tail.fleetActivity ?? []) {
      assert.deepEqual(node.recentTasks, []);
      assert.deepEqual(node.recentDispatches, []);
      assert.deepEqual(node.recentEvents, []);
    }
  };
  for (const changes of [{ tenantId: "different" }, { projectId: "different" }, { policyEpoch: 2 }])
    await read(changes, hidden);
  // Keep the repository head readable while hiding every task, dispatch and event.
  await pg.adminPool.query("UPDATE ha_repo_heads SET readers=array_append(readers,$1)", ["other"]);
  await read({ readers: ["other"] }, hidden);
  // A separate commit must be invisible to the in-progress cut and visible on the next request.
  const changeReaders = (readers) =>
    pg.adminPool.query("UPDATE ha_task_snapshots SET readers=$1 WHERE task_id=$2", [readers, ids[0]]);
  await read({}, async (projection) => {
    assert.equal((await readFleetLeasesAsync(projection, filter)).leases.length, 4);
    await changeReaders(["other"]);
    assert.equal((await readFleetLeasesAsync(projection, filter)).leases.length, 4);
    assert.equal((await projection.readLatestRuntimeDispatchesByTaskIds(ids, true)).length, 4);
  });
  await read({}, async (projection) => {
    const page = await readFleetLeasesAsync(projection, filter);
    assert.equal(page.leases.length, 3);
    assert.ok(!page.dispatches.some((d) => d.taskId === ids[0]));
  });
  await changeReaders(scope.readers);
}

test("SQLite overview leases match the latest dispatch read on a real reader", { timeout: 120_000 }, async (t) => {
  const probe = installOverviewProbe(t);
  const f = await fleetReplicationFixture(t, { replicationSnapshotWarmEnabled: false });
  const taskIds = await seed(f);
  const latest = await f.host.read(repoId, "repo.task.dispatches", { taskIds, latestOnly: true }, f.localAuth);
  assert.equal(latest.dispatches.length, taskIds.length);
  await f.host.read(repoId, "repo.fleet.overview.read", {}, f.localAuth);
  probe.reset();
  const overview = await f.host.read(repoId, "repo.fleet.overview.read", {}, f.localAuth);
  const cost = probe.snapshot();
  t.diagnostic("SQLite reader calls " + JSON.stringify(cost.readerMethods));
  assert.deepEqual(
    cost.readerMethods.filter((method) => ["read", "readFleetLeases", "observeTail"].includes(method)),
    ["readFleetLeases", "observeTail"],
  );
  assert.equal(cost.git, 0);
  assert.equal(cost.annotations, 0);
  assert.deepEqual(validateFleetOverview(overview), []);
  const leases = overview.nodes.flatMap((node) => node.leases);
  assert.equal(leases.length, taskIds.length);
  for (const row of latest.dispatches) {
    const node = overview.nodes.find((node) => node.nodeId === row.nodeId);
    const lease = node?.leases.find((lease) => lease.taskId === row.taskId);
    assert.equal(lease?.dispatchId, row.dispatchId);
    assert.equal(lease.dispatchStatus, row.status);
    assert.equal(lease.title, "Overview profile " + taskIds.indexOf(row.taskId));
  }
  await verifyBlockingLabels(f, taskIds);
});
