import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { runFleetReplicaSync, type ReplicaSyncOptions } from "../src/daemon-host/fleet/replica-sync.ts";
import { replicationRepoId, type FleetReplicationFixture } from "./fleet-replication.fixture.ts";

export const seededTask = { taskId: "task_harden00000000000000000000001", executionId: "exe_harden", title: "Harden" };
let pressureCounter = 0;

export async function pressure(fixture: FleetReplicationFixture, count = 1): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const appended = await fixture.centerRun({
      kind: "task-create",
      taskId: `task_hd${String(++pressureCounter).padStart(6, "0")}00000000000000000000`,
      title: "hardening pressure",
    });
    assert.equal(appended.outcome, "applied", JSON.stringify(appended));
  }
}

export function centerSequence(fixture: FleetReplicationFixture): number {
  const db = new DatabaseSync(fixture.ledgerPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    return (db.prepare("SELECT sequence FROM replication_state").get() as { sequence: number }).sequence;
  } finally {
    db.close();
  }
}

export const viewKey = (viewRoot: string) => ({ viewRoot, repoId: replicationRepoId, nodeId: "edge-one" });

export function startHardeningStream(
  t: TestContext,
  fixture: FleetReplicationFixture,
  viewRoot: string,
  extra: Partial<ReplicaSyncOptions> = {},
) {
  const controller = new AbortController(),
    failures: unknown[] = [];
  const running = runFleetReplicaSync({
    hostname: "127.0.0.1",
    port: fixture.centerPort(),
    ca: fixture.cert,
    servername: "localhost",
    nodeId: "edge-one",
    credential: "secret-edge-one",
    readAccessToken: async () => "device-token-edge-one",
    repoId: replicationRepoId,
    viewRoot,
    diskQuotaBytes: 64 * 1024 * 1024,
    signal: controller.signal,
    onFailure: (error) => failures.push(error),
    ...extra,
  });
  const stop = async () => {
    controller.abort();
    await running;
  };
  t.after(stop);
  return { stop, failures };
}
