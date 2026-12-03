// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { renderDaemonFleetStatus, runDaemonFleetStatus } from "../src/daemon/fleet-status.ts";
import { runDaemonControl } from "../src/daemon/control.ts";
import { emit } from "../src/index.ts";
import type { DaemonGuiReadResultMap } from "@harness-anything/daemon/internal/protocol/daemon-protocol-results";

type FleetOverview = DaemonGuiReadResultMap["repo.fleet.overview.read"];

test("fleet status renders neutral build skew, center-observed online time and timestamped failure", () => {
  const data = overview(),
    node = data.nodes[2]!;
  const result = {
    ...data,
    nodes: [
      {
        ...node,
        online: { kind: "value", text: "disconnected; lastOnlineAt=2026-11-03T01:00:00.000Z" },
        build: { kind: "value", text: "abcdef (build skew, compatible)" },
        watch: {
          kind: "value",
          text: "center phase=awaiting_ack since=2026-11-03T01:00:00.000Z; edge watch unavailable",
        },
        lastFailure: {
          kind: "value",
          text: "center_upgrade_required @ 2026-11-03T01:00:00.000Z: unsupported frame; peer=edge; frame=backup",
        },
      },
    ],
  };
  const text = renderDaemonFleetStatus(result as unknown as Record<string, unknown>);
  assert.match(text, /online disconnected; lastOnlineAt=2026-11-03T01:00:00.000Z/u);
  assert.match(text, /build abcdef \(build skew, compatible\)/u);
  assert.match(text, /watch center phase=awaiting_ack since=/u);
  assert.match(text, /lastFailure center_upgrade_required @ .*peer=edge; frame=backup/u);
});

// The render is the CLI half of the shared read model: every row below fixes one honest-display
// contract from the task — never-acked stays visible, center transport supplies the
// online source, and unavailable/redacted fields keep their machine reason.
function overview(): FleetOverview {
  return {
    schema: "daemon.fleet-overview/v1",
    ok: true,
    repoId: "demo",
    mode: "local",
    generatedAt: "2026-10-10T12:00:00.000Z",
    center: {
      nodeId: "center",
      daemonId: "default",
      startedAt: "2026-10-10T08:00:00.000Z",
      version: "0.0.0",
      commitSha: "deadbeef",
    },
    centerRevision: 410,
    nodes: [
      {
        nodeId: "center",
        role: "center",
        owner: { kind: "value", text: "daemon" },
        build: { kind: "value", text: "0.0.0 @ deadbeef" },
        online: { kind: "value", text: "running" },
        leases: [],
        replica: null,
        replicaReason: "center-local-writer",
        watch: { kind: "value", text: "local canonical writer" },
        lastFailure: { kind: "unavailable", reason: "no-session-failure-observed" },
      },
      {
        nodeId: "edge-caught-up",
        role: "edge",
        owner: { kind: "value", text: "person_owner" },
        build: { kind: "unavailable", reason: "no-edge-build-observed" },
        online: { kind: "unavailable", reason: "no-center-session-observation" },
        leases: [
          {
            taskId: "task_demo",
            title: "Ship the overview",
            coordinationStatus: "active",
            phase: "held",
            expiresAt: "2026-10-10T13:00:00.000Z",
            personId: "person_owner",
            runtimeSessionId: "session-1",
            dispatchId: "dispatch-1",
            agentId: "agent_sol",
            agentLabel: "Sol",
            startedAt: "2026-10-10T11:30:00.000Z",
            dispatchStatus: "running",
          },
        ],
        replica: {
          repoId: "demo",
          viewId: "edge-caught-up",
          centerRevision: 410,
          centerSequence: 500,
          ackRevision: 410,
          ackSequence: 500,
          lagCommits: 0,
          connected: true,
          ackedAt: "2026-10-10T11:59:30.000Z",
          lagRevisions: 0,
          lagMs: 0,
          delivery: "current",
        },
        replicaReason: "replica-current",
        watch: { kind: "unavailable", reason: "edge-sync-internals-not-exposed" },
        lastFailure: { kind: "unavailable", reason: "no-session-failure-observed" },
      },
      {
        nodeId: "edge-behind",
        role: "edge",
        owner: { kind: "redacted", reason: "authorization_denied" },
        build: { kind: "unavailable", reason: "no-edge-build-observed" },
        online: { kind: "unavailable", reason: "no-center-session-observation" },
        leases: { redacted: "insufficient_scope" },
        replica: {
          repoId: "demo",
          viewId: "edge-behind",
          centerRevision: 410,
          centerSequence: 500,
          ackRevision: 404,
          ackSequence: 493,
          lagCommits: 7,
          connected: false,
          ackedAt: "2026-10-10T11:40:00.000Z",
          lagRevisions: 6,
          lagMs: 1_140_000,
          delivery: "delta",
        },
        replicaReason: "replica-catching-up",
        watch: { kind: "unavailable", reason: "edge-sync-internals-not-exposed" },
        lastFailure: { kind: "unavailable", reason: "no-session-failure-observed" },
      },
      {
        nodeId: "edge-never-acked",
        role: "edge",
        owner: { kind: "value", text: "not-in-registry" },
        build: { kind: "unavailable", reason: "no-edge-build-observed" },
        online: { kind: "unavailable", reason: "no-center-session-observation" },
        leases: [],
        replica: {
          repoId: "demo",
          viewId: "edge-never-acked",
          centerRevision: 410,
          centerSequence: 500,
          ackRevision: null,
          ackSequence: null,
          lagCommits: null,
          connected: false,
          ackedAt: null,
          lagRevisions: 410,
          lagMs: null,
          delivery: "snapshot_required",
        },
        replicaReason: "replica-snapshot-required",
        watch: { kind: "unavailable", reason: "edge-sync-internals-not-exposed" },
        lastFailure: { kind: "unavailable", reason: "no-session-failure-observed" },
      },
    ],
    links: [
      {
        nodeId: "edge-caught-up",
        state: "fresh",
        delivery: "current",
        lagRevisions: 0,
        lagMs: 0,
        ackedAt: "2026-10-10T11:59:30.000Z",
        centerRevision: 410,
      },
      {
        nodeId: "edge-behind",
        state: "lag",
        delivery: "delta",
        lagRevisions: 6,
        lagMs: 1_140_000,
        ackedAt: "2026-10-10T11:40:00.000Z",
        centerRevision: 410,
      },
    ],
    events: [
      {
        eventId: "evt-1",
        type: "runtime_session_started",
        occurredAt: "2026-10-10T11:30:00.000Z",
        workspaceRevision: 405,
        taskId: "task_demo",
        title: "Ship the overview",
        nodeId: "edge-caught-up",
      },
    ],
    notes: [
      "events-attribution=current-lease",
      "edge-online=center-replication-session",
      "sync-internals=center-sender-phase",
    ],
    warnings: [],
  };
}

test("fleet status render keeps honest three-state fields and never-acked visible", () => {
  const text = renderDaemonFleetStatus(overview() as unknown as Record<string, unknown>);
  const lines = text.split("\n");
  assert.match(text, /fleet overview repo=demo mode=local/u);
  assert.match(text, /center daemon=default version=0\.0\.0 commit=deadbeef .*revision=410/u);
  // center row: process fact, not an inferred edge online.
  assert.ok(lines.includes("node center role=center"));
  assert.ok(lines.includes("  online running (center daemon process)"));
  // lease row carries the task name, agent, session and dispatch facts.
  assert.ok(
    lines.some(
      (line) =>
        line.includes('task task_demo "Ship the overview"') &&
        line.includes("person=person_owner") &&
        line.includes("agent=Sol") &&
        line.includes("session=session-1") &&
        line.includes("dispatch=running"),
    ),
  );
  // sync progress states: caught up, behind with a count, and never acked — never 0 in disguise.
  assert.ok(lines.some((line) => line.includes("sync view=edge-caught-up ack=410 center=410 lag=0rev")));
  assert.ok(lines.some((line) => line.includes("sync view=edge-behind ack=404 center=410 lag=6rev")));
  assert.ok(
    lines.some((line) => line.includes("commits=493/500 lagCommits=7") && line.includes("stream=disconnected")),
  );
  assert.ok(lines.some((line) => line.includes("ack=never-acked") && line.includes("ackedAt=never")));
  assert.ok(lines.some((line) => line === "  reason replica-catching-up"));
  assert.ok(lines.some((line) => line === "  reason replica-snapshot-required"));
  // redaction keeps its machine code instead of an empty cell.
  assert.ok(lines.some((line) => line.includes("doing leases redacted (insufficient_scope)")));
  assert.ok(lines.some((line) => line.includes("owner redacted (authorization_denied)")));
  assert.equal(lines.filter((line) => line.includes("online unavailable (no-center-session-observation)")).length, 3);
  assert.match(text, /links 2/u);
  assert.match(
    text,
    /notes events-attribution=current-lease \| edge-online=center-replication-session \| sync-internals=center-sender-phase/u,
  );
});

test("fleet status does not turn a compatible build difference into an upgrade warning", () => {
  const data = {
    ...overview(),
    versionWarning: {
      centerBuildCommit: "a".repeat(40),
      localBuildCommit: "b".repeat(40),
      upgradeCommand: "ha edge upgrade" as const,
    },
  };
  const text = renderDaemonFleetStatus(data as unknown as Record<string, unknown>);
  assert.doesNotMatch(text, /WARNING version mismatch|upgrade with git pull/u);
});

test("fleet status gives an upgrade instruction for an incompatible edge session", () => {
  const data = overview();
  data.nodes[1] = {
    ...data.nodes[1]!,
    lastFailure: { kind: "value", text: "edge_upgrade_required @ 2026-11-03T02:00:00.000Z: shape mismatch" },
  };
  const text = renderDaemonFleetStatus(data as unknown as Record<string, unknown>);
  assert.match(text, /WARNING Fleet protocol or event shape is incompatible/u);
  assert.match(text, /ha edge upgrade/u);
});

test("ordinary successful CLI receipts suppress the Fleet build warning", () => {
  const output: string[] = [],
    originalLog = console.log;
  console.log = (line?: unknown) => output.push(String(line ?? ""));
  try {
    emit(
      {
        schema: "command-receipt/v2",
        command: "repo-read",
        outcome: "applied",
        ok: true,
        summary: "read complete",
        versionWarning: {
          centerBuildCommit: "center-build",
          localBuildCommit: "edge-build",
          upgradeCommand: "ha edge upgrade",
        },
      },
      false,
    );
  } finally {
    console.log = originalLog;
  }
  assert.doesNotMatch(output.join("\n"), /WARNING version mismatch|upgrade with git pull/u);
});

test("a node with no replica row states the gap once, on the reason line", () => {
  const data = overview();
  data.nodes = [
    ...data.nodes,
    {
      ...data.nodes[1]!,
      nodeId: "ghost-node",
      leases: [],
      replica: null,
      replicaReason: "replica-row-missing",
    },
  ];
  const lines = renderDaemonFleetStatus(data as unknown as Record<string, unknown>).split("\n");
  assert.ok(lines.includes("  sync no replica row"));
  assert.ok(lines.includes("  reason replica-row-missing"));
  // 同一状态只出现一个原因码:sync 行不再引用第二个码。
  assert.equal(lines.filter((line) => line.includes("center-replica-ledger-has-no-row-for-node")).length, 0);
});

test("fleet status rejects unknown options before contacting a daemon", async () => {
  await assert.rejects(
    runDaemonFleetStatus(
      ["node", "cli.ts", "daemon", "fleet", "status", "--nonsense"],
      "/tmp/ha-fleet-status-user",
      "default",
    ),
    (error: unknown) => (error as { code?: string }).code === "invalid_field",
  );
});

test("daemon control admits only fleet status past the client execution-credential block while rejecting controls", async () => {
  const prev = process.env.HARNESS_EXECUTION_CREDENTIAL;
  process.env.HARNESS_EXECUTION_CREDENTIAL = "harness-execution-dispatch_test:fake";
  try {
    for (const args of [
      ["daemon", "status", "--json"],
      ["daemon", "fleet", "center", "start", "--port", "0", "--repo", "demo", "--quota-bytes", "1024", "--json"],
    ]) {
      const receipts: Record<string, unknown>[] = [];
      const exit = await runDaemonControl(args, (receipt) => receipts.push(receipt));
      assert.equal(exit, 1);
      assert.equal(receipts[0]?.code, "execution_credential_rejected");
    }
    // `daemon fleet status` reaches its option validation instead of failing the client-side control guard.
    const receipts: Record<string, unknown>[] = [];
    const exit = await runDaemonControl(["daemon", "fleet", "status", "--nonsense", "--json"], (receipt) =>
      receipts.push(receipt),
    );
    assert.equal(exit, 1);
    assert.equal(receipts[0]?.code, "invalid_field");
  } finally {
    if (prev === undefined) delete process.env.HARNESS_EXECUTION_CREDENTIAL;
    else process.env.HARNESS_EXECUTION_CREDENTIAL = prev;
  }
});

test("fleet status prints lease age and the runtime-cancel backlog", () => {
  const data = overview();
  const node = data.nodes[1]!;
  if (!Array.isArray(node.leases)) throw new Error("expected the caught-up edge to list leases");
  const text = renderDaemonFleetStatus({
    ...data,
    nodes: [
      {
        ...node,
        pendingCancelCount: 2,
        leases: [
          {
            ...node.leases[0]!,
            runningForMs: 1_000,
            idleForMs: 2_000,
            cancelRequestedAt: "2026-10-10T11:40:00.000Z",
          },
        ],
      },
    ],
  } as unknown as Record<string, unknown>);
  assert.match(text, /runtime-cancel backlog 2/u);
  assert.match(text, /runningForMs=1000/u);
  assert.match(text, /idleForMs=2000/u);
  assert.match(text, /cancelRequestedAt=2026-10-10T11:40:00.000Z/u);
});
