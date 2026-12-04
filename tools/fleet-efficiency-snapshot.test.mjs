// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  KNOWN_HOLDS_V1_SCHEMA,
  MAX_OUTPUT_BYTES,
  SNAPSHOT_SCHEMA,
  buildSnapshot,
} from "./fleet-efficiency-snapshot.mjs";

const NOW = new Date("2026-12-04T00:00:00.000Z");

function healthyProbes() {
  return {
    fleet: { status: "ok", value: { nodes: [{ status: "ready", lagSeconds: 2 }] } },
    tasks: { status: "ok", value: [{ taskId: "task-ok", updatedAt: "2026-12-03T23:00:00.000Z" }] },
    prs: {
      status: "ok",
      value: [
        {
          number: 1,
          state: "MERGED",
          createdAt: "2026-12-03T20:00:00.000Z",
          mergedAt: "2026-12-03T22:00:00.000Z",
          statusCheckRollup: [{ conclusion: "SUCCESS" }],
        },
      ],
    },
    colab: {
      status: "ok",
      value: {
        activeNodes: 2,
        totalPoolCpus: 16,
        availableCpu: 8,
        activeSlots: 4,
        maxSlots: 30,
        totalPaidBalanceCu: 100,
        estimatedPoolBurnHourly: 1,
      },
    },
  };
}

test("healthy fixtures stay quiet", () => {
  const snapshot = buildSnapshot({ probes: healthyProbes(), now: NOW });
  assert.equal(snapshot.schema, SNAPSHOT_SCHEMA);
  assert.equal(snapshot.alertTriggered, false);
  assert.deepEqual(snapshot.breaches, []);
});

test("stalled task and review are actionable breaches", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          { taskId: "task-stalled", updatedAt: "2026-12-03T10:00:00.000Z" },
          { taskId: "task-review", currentNode: "review", updatedAt: "2026-12-03T10:00:00.000Z" },
        ],
      },
    },
    now: NOW,
  });
  assert.equal(snapshot.alertTriggered, true);
  assert.deepEqual(
    snapshot.breaches.map((item) => item.kind),
    ["review-stall", "task-stall"],
  );
});

test("CI flake hotspot is detected from check conclusions", () => {
  const checks = Array.from({ length: 5 }, (_, index) => ({ conclusion: index < 2 ? "FAILURE" : "SUCCESS" }));
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      prs: {
        status: "ok",
        value: [{ number: 7, state: "OPEN", createdAt: "2026-12-03T23:00:00.000Z", statusCheckRollup: checks }],
      },
    },
    now: NOW,
  });
  assert.equal(snapshot.ci.flakeRate, 0.4);
  assert.ok(snapshot.breaches.some((item) => item.key === "ci-flake-hotspot"));
});

test("Colab under-utilization, saturation, and slow startup are detected", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      colab: {
        status: "ok",
        value: { totalPoolCpus: 16, availableCpu: 15, activeSlots: 10, maxSlots: 10, bootstrapSeconds: 180 },
      },
    },
    now: NOW,
  });
  assert.deepEqual(
    snapshot.breaches.map((item) => item.key),
    ["colab-slot-saturation", "colab-slow", "colab-under-utilized"],
  );
});

test("active known hold suppresses its matching breach", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: { status: "ok", value: [{ taskId: "task-held", updatedAt: "2026-12-03T10:00:00.000Z" }] },
    },
    holds: {
      schema: "fleet-efficiency-holds/v1",
      holds: [
        {
          key: "task-stall:task-held",
          reason: "planned migration",
          owner: "ops",
          expiresAt: "2026-12-05T00:00:00.000Z",
        },
      ],
    },
    now: NOW,
  });
  assert.equal(snapshot.alertTriggered, false);
  assert.equal(snapshot.suppressedByHold.length, 1);
});

test("expired known hold resurfaces the breach", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: { status: "ok", value: [{ taskId: "task-expired", updatedAt: "2026-12-03T10:00:00.000Z" }] },
    },
    holds: {
      schema: "fleet-efficiency-holds/v1",
      holds: [
        { key: "task-stall:task-expired", reason: "old hold", owner: "ops", expiresAt: "2026-12-03T00:00:00.000Z" },
      ],
    },
    now: NOW,
  });
  assert.equal(snapshot.alertTriggered, true);
  assert.equal(snapshot.expiredHolds[0].key, "task-stall:task-expired");
});

test("known holds schema requires key, reason, owner, and ISO expiry", () => {
  assert.deepEqual(KNOWN_HOLDS_V1_SCHEMA.required, ["schema", "holds"]);
  assert.deepEqual(KNOWN_HOLDS_V1_SCHEMA.properties.holds.items.required, ["key", "reason", "owner", "expiresAt"]);
  const snapshot = buildSnapshot({
    probes: healthyProbes(),
    holds: { schema: "fleet-efficiency-holds/v1", holds: [{ key: "bad", owner: "ops" }] },
    now: NOW,
  });
  assert.ok(snapshot.breaches.some((item) => item.key === "known-holds-invalid"));
});

test("offline probes degrade explicitly and never throw", () => {
  const snapshot = buildSnapshot({
    probes: {
      fleet: { status: "unavailable", reason: "execution_credential_rejected" },
      tasks: { status: "unavailable", reason: "timeout" },
      prs: { status: "unavailable", reason: "gh_missing" },
      colab: { status: "unavailable", reason: "pool_offline" },
    },
    now: NOW,
  });
  assert.equal(snapshot.alertTriggered, false);
  assert.deepEqual(snapshot.fleet, { status: "unavailable", reason: "execution_credential_rejected" });
  assert.deepEqual(snapshot.colab, { status: "unavailable", reason: "pool_offline" });
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < MAX_OUTPUT_BYTES);
});
