// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TIMEOUT_MS,
  PROBE_MAX_BUFFER_BYTES,
  probeInvocation,
  KNOWN_HOLDS_V1_SCHEMA,
  MAX_OUTPUT_BYTES,
  SNAPSHOT_SCHEMA,
  buildSnapshot,
  defaultProbes,
  runJsonProbe,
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

test("work umbrella tasks never trigger task-stall; standard tasks still do", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          { taskId: "umbrella", taskClass: "work", updatedAt: "2026-12-01T00:00:00.000Z" },
          { taskId: "std", taskClass: "standard", updatedAt: "2026-12-03T10:00:00.000Z" },
        ],
      },
    },
    now: NOW,
  });
  assert.deepEqual(
    snapshot.breaches.map((item) => item.key),
    ["task-stall:std"],
  );
  assert.equal(snapshot.tasks.active, 1);
});

test("daemon.fleet-overview/v1 nodes count ready and lagging", () => {
  const node = (text, replica) => ({ online: { kind: "value", text }, replica });
  const fleet = (nodes) => ({ status: "ok", value: { schema: "daemon.fleet-overview/v1", nodes } });
  const healthy = buildSnapshot({
    probes: { ...healthyProbes(), fleet: fleet([node("running", { lagRevisions: 0, lagMs: 10, connected: true })]) },
    now: NOW,
  });
  assert.equal(healthy.fleet.ready, 1);
  assert.equal(healthy.fleet.lagging, 0);
  const lagMs = buildSnapshot({
    probes: { ...healthyProbes(), fleet: fleet([node("connected", { lagMs: 300_000, connected: true })]) },
    now: NOW,
  });
  assert.ok(lagMs.breaches.some((item) => item.key === "fleet-node-lag"));
  const disconnected = buildSnapshot({
    probes: { ...healthyProbes(), fleet: fleet([node("running", { lagMs: 0, connected: false })]) },
    now: NOW,
  });
  assert.equal(disconnected.fleet.lagging, 1);
});

test("probe defaults allow slow gh/colab-pool and large payloads", () => {
  assert.ok(DEFAULT_TIMEOUT_MS >= 15_000);
  assert.ok(PROBE_MAX_BUFFER_BYTES >= 4 * 1024 * 1024);
});

test("windows shims use cmd.exe while gh uses its native executable", () => {
  const win = probeInvocation("ha", ["task", "list"], { platform: "win32", env: { ComSpec: "C:\\Windows\\cmd.exe" } });
  assert.equal(win.file, "C:\\Windows\\cmd.exe");
  assert.deepEqual(win.args, ["/d", "/s", "/c", "ha", "task", "list"]);
  const gh = probeInvocation("gh", ["pr", "list", "--json", "number,title"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\cmd.exe" },
  });
  assert.equal(gh.file, "gh.exe");
  assert.deepEqual(gh.args, ["pr", "list", "--json", "number,title"]);
  assert.deepEqual(probeInvocation("ha", ["x"], { platform: "linux" }), { file: "ha", args: ["x"] });
});

test("Windows PR probes pass gh arguments directly and report nonzero exits", () => {
  let invocation;
  const query = ["pr", "list", "--json", "number,title,state,statusCheckRollup"];
  const result = runJsonProbe("gh", query, {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\cmd.exe" },
    spawn(file, args) {
      invocation = { file, args };
      return { error: null, status: 0, stdout: '[{"number":17,"statusCheckRollup":[]}]' };
    },
  });
  assert.deepEqual(invocation, { file: "gh.exe", args: query });
  assert.deepEqual(result, { status: "ok", value: [{ number: 17, statusCheckRollup: [] }] });

  assert.deepEqual(
    runJsonProbe("gh", query, {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\cmd.exe" },
      spawn: () => ({ error: null, status: 1, stdout: "", stderr: "mock gh failure" }),
    }),
    { status: "unavailable", reason: "exit_1" },
  );
});

test("PR probe separates open and closed queries to bound GitHub check rollups", () => {
  const invocations = [];
  const probes = defaultProbes({
    cwd: ".",
    timeoutMs: 1000,
    platform: "win32",
    spawn(file, args) {
      invocations.push({ file, args });
      const stateIndex = args.indexOf("--state");
      const state = args[stateIndex + 1];
      const number = state === "open" ? 7 : 8;
      return { error: null, status: 0, stdout: JSON.stringify([{ number, state: state.toUpperCase() }]) };
    },
  });
  const result = probes.prs();
  assert.equal(result.status, "ok");
  assert.deepEqual(result.value.map(({ number }) => number), [7, 8]);
  assert.deepEqual(invocations.map(({ file }) => file), ["gh.exe", "gh.exe"]);
  assert.deepEqual(invocations.map(({ args }) => args[args.indexOf("--state") + 1]), ["open", "closed"]);
  assert.deepEqual(invocations.map(({ args }) => args[args.indexOf("--limit") + 1]), ["25", "25"]);
});

test("CLI launched as a child process runs its entry point", () => {
  const script = fileURLToPath(new URL("./fleet-efficiency-snapshot.mjs", import.meta.url));
  const usage = spawnSync(process.execPath, [script], { encoding: "utf8", windowsHide: true });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Usage:/u);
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
