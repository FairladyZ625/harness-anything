import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import tls from "node:tls";
import type { TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fleetReplicationFixture, replicationRepoId } from "../../fleet-replication.fixture.ts";
import { catchUpReplica } from "../../replica-catch-up.fixture.ts";
import { readReplicaGeneration } from "../../../src/fleet-sync/fleet/replica-generation.ts";
import { cutProbe, type Entry } from "./probe.ts";

export type Schedule = "stationary" | "after-pinned" | "between-selects";

export async function runCut(t: TestContext, schedule: Schedule): Promise<void> {
  const { config, entries, record, wait, release } = cutProbe(t, schedule);
  const f = await fleetReplicationFixture(t);
  const seeded = await f.centerRun({
    kind: "task-create",
    taskId: "task_cutseed00000000000000000001",
    title: "cut seed",
  });
  assert.equal(seeded.outcome, "applied");
  const center = await f.openCenter();
  const viewRoot = path.join(f.root, "review-view");
  const viewDir = path.join(viewRoot, "repos", replicationRepoId, "views", "edge-one");
  const reader = f.centerReader();
  const projectionPath = reader.path;
  reader.close();
  const readCut = () => {
    const ledger = new DatabaseSync(f.ledgerPath, { readOnly: true });
    const projection = new DatabaseSync(projectionPath, { readOnly: true });
    try {
      return {
        ledger: Number(ledger.prepare("SELECT revision FROM ledger_meta").get()!.revision),
        projection: Number(projection.prepare("SELECT watermark FROM projection_meta").get()!.watermark),
      };
    } finally {
      projection.close();
      ledger.close();
    }
  };
  const initial = readCut();
  assert.equal(initial.ledger, initial.projection);
  record("pre-cut", {
    ...initial,
    phase: "first-review-catchup",
    nodeId: "edge-one",
    repoId: replicationRepoId,
    view: "review-view",
    centerPort: center.port,
  });
  // Socket observations stay in this isolated test process and record no application payloads.
  const nativeConnect = tls.connect,
    nativeDestroy = tls.TLSSocket.prototype.destroy;
  t.mock.method(tls, "connect", (...args: any[]) => {
    const socket = (nativeConnect as any)(...args);
    let localPort: number | undefined, remotePort: number | undefined;
    const write = socket.write;
    socket.write = function (chunk: any, ...rest: any[]) {
      if (typeof chunk === "string")
        for (const line of chunk.split("\n")) {
          if (!line.startsWith('{"type":"replica.')) continue;
          const frame = JSON.parse(line);
          if (["replica.start", "replica.ack"].includes(frame.type))
            record(frame.type, {
              localPort: socket.localPort,
              remotePort: socket.remotePort,
              ...(frame.type === "replica.ack"
                ? { durable: frame.durable, applied: frame.applied }
                : { position: frame.position }),
            });
        }
      return (write as any).call(this, chunk, ...rest);
    };
    socket.once("secureConnect", () => {
      localPort = socket.localPort;
      remotePort = socket.remotePort;
      record("client-connected", { localPort, remotePort });
    });
    socket.once("close", () => record("client-close", { localPort, remotePort }));
    return socket;
  });
  t.mock.method(tls.TLSSocket.prototype, "destroy", function (this: tls.TLSSocket, error?: Error) {
    if (this.localPort === center.port && error)
      record("center-destroy", { localPort: this.localPort, remotePort: this.remotePort, message: error.message });
    return nativeDestroy.call(this, error);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.after(() =>
    record("cleanup-observed", {
      fixtureRootExists: existsSync(f.root),
      tlsConnectRestored: tls.connect === nativeConnect,
    }),
  );
  const replica = catchUpReplica({
    hostname: "127.0.0.1",
    port: center.port,
    ca: f.cert,
    servername: "localhost",
    nodeId: "edge-one",
    credential: "secret-edge-one",
    repoId: replicationRepoId,
    viewRoot,
    diskQuotaBytes: 64 * 1024 * 1024,
    readAccessToken: f.owners.readAccessToken("edge-one"),
  }).then(
    (value) => {
      record("helper-confirmed", { position: value.replica.knownHead });
      return { value, error: null };
    },
    (error: Error) => {
      record("helper-failed", {
        message: error.message,
        generation: readReplicaGeneration(viewDir)?.metadata.position ?? null,
      });
      return { value: null, error };
    },
  );
  record("helper-waiting", {
    waiter: "first applied confirmation (admitted)",
    nodeId: "edge-one",
    view: "review-view",
  });
  const created = await wait("backup-created");
  assert.equal(created.parentThreadId, 0, "backup worker starts outside the repo writer");
  const fromBackup = (entry: Entry) => entry.threadId === created.targetThreadId;
  const firstLedger = await wait("ledger-select", fromBackup);
  const queueDepth = () => f.host.writeQueues().find((row) => row.repoId === replicationRepoId)?.queueDepth;
  assert.equal(queueDepth(), 0, "backup does not own a business write slot");
  const write = async () => {
    record("write-requested", { taskId: config.taskId });
    const receipt = await f.centerRun({ kind: "task-create", taskId: config.taskId, title: "one real center write" });
    record("write-receipt", { opId: receipt.opId, outcome: receipt.outcome, cut: readCut() });
    assert.equal(receipt.outcome, "applied");
    const cut = readCut();
    assert.equal(cut.ledger, initial.ledger + 1);
    assert.equal(cut.projection, cut.ledger);
  };
  if (schedule === "between-selects") {
    await write();
    assert.equal(queueDepth(), 0, "the concurrent write settled while the backup worker was held");
  }
  release();
  if (schedule === "after-pinned") {
    await wait("pinned");
    await wait("archive-held");
    await write();
    // The worker cannot produce an archive until this explicit release, after the applied write.
    assert.equal(
      entries.some((e) => e.event === "archive-complete"),
      false,
    );
    record("write-completed-while-archive-held");
    release(2);
  }
  const result = await replica;
  const pin = await wait("pinned", (e) => e.targetThreadId === created.targetThreadId);
  const complete = await wait("archive-complete", (e) => e.targetThreadId === created.targetThreadId);
  const exit = await wait("backup-exit", (e) => e.targetThreadId === created.targetThreadId);
  assert.equal(exit.code, 0);
  record("center-observed", {
    failures: f.transportErrors.map(({ nodeId, error }) => ({ nodeId, message: String(error) })),
    replica: center.status().replicas,
    currentCut: readCut(),
    generation: readReplicaGeneration(viewDir)?.metadata.position ?? null,
  });
  record("assertions-start", {
    centerAlive: f.host.status().repos.some((r) => r.repoId === replicationRepoId && r.state === "attached"),
  });
  try {
    assert.equal(result.error, null, "first replica must receive its initial applied confirmation");
    const firstProjection = await wait("projection-select", fromBackup);
    const retried = schedule === "between-selects";
    const ledger = retried
      ? await wait("ledger-select", (e) => fromBackup(e) && e.order > firstProjection.order)
      : firstLedger;
    const projection = retried
      ? await wait("projection-select", (e) => fromBackup(e) && e.order > ledger.order)
      : firstProjection;
    assert.equal(ledger.row.revision, projection.row.watermark, "backup uses one accepted and projected cut");
    assert.equal(ledger.row.revision, initial.ledger + Number(retried));
    assert.ok(ledger.order < projection.order && projection.order < pin.order);
    assert.deepEqual(pin.position, {
      history: ledger.row.history,
      sequence: ledger.row.sequence,
      revision: ledger.row.revision,
    });
    assert.deepEqual(complete.position, pin.position);
    assert.equal(f.transportErrors.length, 0);
    assert.ok(f.host.status().repos.some((r) => r.repoId === replicationRepoId && r.state === "attached"));
    assert.equal(entries.filter((e) => e.event === "pinned").length, 1);
    const ack = entries.find((e) => e.event === "replica.ack");
    assert.deepEqual(ack?.applied, pin.position, "receiver ACKed the pinned cut");
    if (retried) {
      const written = await wait("write-receipt");
      assert.equal(firstLedger.row.revision, initial.ledger);
      assert.equal(firstProjection.row.watermark, initial.ledger + 1);
      assert.ok(firstLedger.order < written.order && written.order < firstProjection.order);
      assert.deepEqual(result.value?.replica.knownHead, pin.position);
    }
  } finally {
    record("assertions-end");
    record("teardown-authorized");
  }
}
