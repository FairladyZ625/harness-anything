// harness-test-tier: integration
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { PeerRequestEventV1, PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import { canonicalEventWritePlan } from "@harness-anything/kernel/internal/ports/canonical-event-store.ts";
import { createPgStorageBackend } from "../../src/pg/backend.ts";
import { getPgProjectionValue } from "../../src/pg/pg-projection-values.ts";
import { makeTaskEventStore } from "../../src/store/task-event-store.ts";
import { makeTaskProjection } from "../../src/projection/rebuildable-task-projection.ts";
import { withPostgresTransaction } from "../../src/postgres/transaction.ts";
import { pgRuntimeFixture } from "./pg-runtime.fixture.ts";

const start = "2026-11-22T11:00:00.000Z";
const expiry = "2026-11-22T11:05:00.000Z";

function peerEvents(): readonly PeerRequestEventV1[] {
  return [
    {
      schema: "peer-request-event/v1",
      eventId: "event-pg-peer-1",
      workspaceRevision: 1,
      opId: "op_pg_peer_1",
      type: "peer_request_opened",
      actor: { principal: { personId: "person_alice" }, executor: null },
      source: "remote_direct",
      occurredAt: start,
      payload: {
        requestRevision: 1,
        request: {
          requestId: "peer_pg_1",
          from: { personId: "person_alice", nodeId: "node-a" },
          to: { personId: "person_bob", workId: "work_alpha", lane: "ops" },
          kind: "handoff",
          summary: "Handoff work_alpha to Bob",
          structuredBody: { claim: "WIP pushed.", requestedAction: "Continue verification." },
          attachments: [],
          continuationPacket: {
            anchorRef: "task/task_alpha",
            wipCommitSha: "1234567890abcdef",
            verifiedReceipts: ["colab_run_1"],
            inFlightDispatches: [],
            blockingGate: null,
            nextAction: "Run preflight.",
          },
        },
      },
    },
    {
      schema: "peer-request-event/v1",
      eventId: "event-pg-peer-2",
      workspaceRevision: 2,
      opId: "op_pg_peer_2",
      type: "peer_request_claimed",
      actor: { principal: { personId: "person_bob" }, executor: null },
      source: "remote_direct",
      occurredAt: start,
      payload: { requestId: "peer_pg_1", requestRevision: 2, expiresAt: expiry },
    },
    {
      schema: "peer-request-event/v1",
      eventId: "event-pg-peer-3",
      workspaceRevision: 3,
      opId: "op_pg_peer_3",
      type: "peer_request_done",
      actor: { principal: { personId: "person_bob" }, executor: null },
      source: "remote_direct",
      occurredAt: start,
      payload: { requestId: "peer_pg_1", requestRevision: 3, claimId: "event-pg-peer-2" },
    },
  ];
}

test("PostgreSQL matches SQLite parity, enforces dual-principal readers, and backfills stale versions", async () => {
  const fixture = await pgRuntimeFixture();
  const rootDir = join(fixture.root, "workspace"),
    repoId = "pg-peer",
    scope = { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [] },
    storage = {
      backend: "postgres" as const,
      connectionString: fixture.connectionString,
      scope,
    },
    events = peerEvents();

  const sqliteRoot = join(fixture.root, "sqlite-parity");
  const sqliteStore = makeTaskEventStore({ rootDir: sqliteRoot, repoId });
  const sqliteProj = makeTaskProjection({ rootDir: sqliteRoot, eventStore: sqliteStore });
  const pgStore = makeTaskEventStore({ rootDir, repoId, storage });
  const pgProj = makeTaskProjection({ rootDir, eventStore: pgStore, storage });
  try {
    try {
      for (const event of events) {
        const reqId = event.type === "peer_request_opened" ? event.payload.request.requestId : event.payload.requestId;
        const plan = canonicalEventWritePlan(event, "peer-request", reqId);
        sqliteStore.append({ event, plan, blobs: [] });
        sqliteProj.apply(event, plan);
        pgStore.append({ event, plan, blobs: [] });
      }

      for (const query of [
        { by: "id" as const, requestId: "peer_pg_1" },
        { by: "list" as const, recipientPersonId: "person_bob", state: "DONE" as const },
        { by: "list" as const, senderPersonId: "person_alice", kind: "handoff" as const },
      ]) {
        assert.deepEqual(pgProj.readPeerRequests(query), sqliteProj.readPeerRequests(query));
      }
    } finally {
      sqliteProj.close();
      await sqliteStore.drain();
      pgProj.close();
      await pgStore.drain();
    }

    const readersRow = (
      await fixture.adminPool.query<{ readonly readers: string[] }>(
        `SELECT readers FROM ha_projection_values
         WHERE tenant_id='t' AND project_id='p' AND policy_epoch=1
           AND model='peer-request' AND owner_id='peer' AND entity_id='peer_pg_1'`,
      )
    ).rows[0];
    assert.ok(readersRow?.readers.includes("person_alice"), "sender principal is in readers");
    assert.ok(readersRow?.readers.includes("person_bob"), "recipient principal is in readers");
    assert.ok(!readersRow?.readers.includes("person_carol"), "unrelated principal is excluded");

    for (const personId of ["person_alice", "person_bob"]) {
      const value = await withPostgresTransaction(
        fixture.pool,
        (client) =>
          getPgProjectionValue<{ readonly request: PeerRequestV1 }>(
            client,
            { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [personId] },
            "peer-request",
            "peer_pg_1",
            "peer",
          ),
        { tenantId: "t", projectId: "p", policyEpoch: 1, readers: [personId] },
      );
      assert.equal(value?.request.requestId, "peer_pg_1");
    }
    const denied = await withPostgresTransaction(
      fixture.pool,
      (client) =>
        getPgProjectionValue<{ readonly request: PeerRequestV1 }>(
          client,
          { tenantId: "t", projectId: "p", policyEpoch: 1, readers: ["person_carol"] },
          "peer-request",
          "peer_pg_1",
          "peer",
        ),
      { tenantId: "t", projectId: "p", policyEpoch: 1, readers: ["person_carol"] },
    );
    assert.equal(denied, null, "unrelated principal cannot read peer request");

    const backend = createPgStorageBackend({ pool: fixture.pool, repoId, scope });
    await fixture.adminPool.query(
      "DELETE FROM ha_projection_values WHERE model IN ('peer-request', 'peer-request-list')",
    );
    await fixture.adminPool.query("UPDATE ha_projection_meta SET peer_request_version=0");
    assert.equal((await backend.projection.readPeerRequests({ by: "id", requestId: "peer_pg_1" })).status, "pending");

    const reopenedStore = makeTaskEventStore({ rootDir, repoId, storage });
    const reopenedProj = makeTaskProjection({ rootDir, eventStore: reopenedStore, storage });
    try {
      const backfilled = reopenedProj.readPeerRequests({ by: "id", requestId: "peer_pg_1" });
      assert.equal(backfilled.status, "ready");
      if (backfilled.status === "ready") {
        assert.equal(backfilled.requests.length, 1);
        assert.equal(backfilled.requests[0]!.state, "DONE");
      }
    } finally {
      reopenedProj.close();
      await reopenedStore.drain();
    }
  } finally {
    await fixture.pool.end();
    await fixture.close();
  }
});
