import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { TestContext } from "node:test";
import { runFleetReplicaSync } from "../src/daemon-host/fleet/replica-sync.ts";
import { readReplicaHealth } from "../src/fleet-sync/fleet/replica-health.ts";
import { replicationRepoId, type FleetReplicationFixture } from "./fleet-replication.fixture.ts";

export const seededTask = {
  taskId: "task_resident0000000000000000001",
  executionId: "exe_resident",
  title: "Resident",
};
let pressureCounter = 0;

export async function pressure(fixture: FleetReplicationFixture, count = 1): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const appended = await fixture.centerRun({
      kind: "task-create",
      taskId: `task_rs${String(++pressureCounter).padStart(6, "0")}00000000000000000000`,
      title: "resident pressure",
    });
    assert.equal(appended.outcome, "applied", JSON.stringify(appended));
  }
}

export const readOne = <T>(file: string, sql: string, params: readonly (string | number)[] = []): T => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    return db.prepare(sql).get(...params) as T;
  } finally {
    db.close();
  }
};

export const centerSequence = (fixture: FleetReplicationFixture): number =>
  readOne<{ sequence: number }>(fixture.ledgerPath, "SELECT sequence FROM replication_state").sequence;

export const centerLogFloor = (fixture: FleetReplicationFixture): number =>
  readOne<{ floor: number }>(fixture.ledgerPath, "SELECT MIN(sequence) AS floor FROM replication_log").floor;

export const slotFence = (fixture: FleetReplicationFixture): number =>
  readOne<{ fence: number }>(
    path.join(fixture.stateRoot, "replication-slots.sqlite"),
    "SELECT fence FROM replication_slot WHERE repo=? AND node=?",
    [replicationRepoId, "edge-one"],
  ).fence;

/** Starts the production resident stream for edge-one, optionally through a cuttable TCP relay. */
export function startStream(
  t: TestContext,
  fixture: FleetReplicationFixture,
  viewRoot: string,
  port: number,
  diskQuotaBytes = 64 * 1024 * 1024,
  nodeId = "edge-one",
  accessToken: string | (() => Promise<string>) = `device-token-${nodeId}`,
) {
  const controller = new AbortController(),
    failures: unknown[] = [],
    // What `ha doctor` on the edge read when each failure was reported.
    healthAtFailure: ReturnType<typeof readReplicaHealth>[] = [];
  const running = runFleetReplicaSync({
    hostname: "127.0.0.1",
    port,
    ca: fixture.cert,
    servername: "localhost",
    nodeId,
    credential: `secret-${nodeId}`,
    readAccessToken: async () => (typeof accessToken === "string" ? accessToken : accessToken()),
    repoId: replicationRepoId,
    viewRoot,
    diskQuotaBytes,
    signal: controller.signal,
    onFailure: (error) => {
      failures.push(error);
      healthAtFailure.push(readReplicaHealth(path.join(viewRoot, "repos", replicationRepoId, "views", nodeId)));
    },
  });
  const stop = async () => {
    controller.abort();
    await running;
  };
  t.after(stop);
  return { stop, failures, healthAtFailure };
}
