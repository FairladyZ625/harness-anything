// harness-test-tier: fast
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  authorizedOrThrow,
  buildFleetOverview,
  FLEET_CENTER_NODE_ID,
  readFleetOverviewFromHost,
  validateFleetOverview,
  type FleetCanonicalEventFact,
  type FleetDispatchFact,
  type FleetLeaseFact,
  type FleetOverviewInput,
} from "../src/daemon-host/fleet/fleet-overview-read.ts";
import type { FleetReplicaStatus } from "../src/daemon-host/fleet/center-types.ts";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";

const CENTER = { daemonId: "default", startedAt: "2026-10-01T00:00:00.000Z", version: "0.0.0", commitSha: "bd2251a" };

function replica(nodeId: string, overrides: Partial<FleetReplicaStatus> = {}): FleetReplicaStatus {
  return {
    nodeId,
    viewId: `view-${nodeId}`,
    repoId: "repo-test",
    centerRevision: 164,
    centerSequence: 200,
    ackRevision: 164,
    ackSequence: 200,
    ackedAt: "2026-10-06T00:30:01.000Z",
    lagRevisions: 0,
    lagCommits: 0,
    lagMs: 1_000,
    connected: true,
    delivery: "current",
    diskQuotaBytes: null,
    syncFailure: null,
    activity: null,
    ...overrides,
  };
}

function lease(taskId: string, nodeId: string | null, overrides: Partial<FleetLeaseFact> = {}): FleetLeaseFact {
  return {
    taskId,
    title: `任务 ${taskId}`,
    coordinationStatus: "active",
    leasePhase: "held",
    leaseExpiresAt: "2026-10-07T00:00:00.000Z",
    personId: "person_zeyu",
    executorId: `runtime-session:runtime_${taskId}`,
    nodeId,
    ...overrides,
  };
}

function dispatch(taskId: string, overrides: Partial<FleetDispatchFact> = {}): FleetDispatchFact {
  return {
    dispatchId: `dispatch_${taskId}`,
    taskId,
    runtimeSessionId: `runtime_${taskId}`,
    agentId: "agent_worker",
    agentName: "Worker",
    startedAt: "2026-10-06T00:20:00.000Z",
    status: "running",
    ...overrides,
  };
}

function event(eventId: string, overrides: Partial<FleetCanonicalEventFact> = {}): FleetCanonicalEventFact {
  return {
    eventId,
    type: "task_status_changed",
    occurredAt: "2026-10-06T00:28:00.000Z",
    workspaceRevision: 163,
    taskId: null,
    executorId: null,
    title: null,
    ...overrides,
  };
}

function input(overrides: Partial<FleetOverviewInput> = {}): FleetOverviewInput {
  return {
    repoId: "repo-test",
    mode: "remote-center",
    generatedAt: "2026-10-06T01:00:00.000Z",
    center: CENTER,
    replicas: [],
    nodeSessions: [],
    leaseReads: { ok: true, leases: [], dispatches: [] },
    events: [],
    nodeOwners: new Map(),
    centerRevision: 164,
    ...overrides,
  };
}

test("the overview joins daemon facts: center node from daemon identity, edges from replica ledger and leases", () => {
  const result = buildFleetOverview(
    input({
      replicas: [
        replica("cc90-ubuntu"),
        replica("macos-user", { delivery: "snapshot_required", ackRevision: null, lagRevisions: 164 }),
      ],
      leaseReads: {
        ok: true,
        leases: [lease("task_1", FLEET_CENTER_NODE_ID), lease("task_2", "cc90-ubuntu"), lease("task_4", "ghost-node")],
        dispatches: [dispatch("task_2", { agentId: "agent_worker", agentName: "Worker" })],
      },
      nodeOwners: new Map([["cc90-ubuntu", { kind: "value", text: "person_zeyu" }]]),
    }),
  );
  assert.deepEqual(
    result.nodes.map((node) => [node.nodeId, node.role]),
    [
      ["center", "center"],
      ["cc90-ubuntu", "edge"],
      ["ghost-node", "edge"],
      ["macos-user", "edge"],
    ],
  );
  const ubuntu = result.nodes.find((node) => node.nodeId === "cc90-ubuntu")!;
  assert.equal(ubuntu.replica?.ackRevision, 164);
  assert.equal(ubuntu.replica?.ackSequence, 200);
  assert.equal(ubuntu.replica?.connected, true);
  assert.equal(ubuntu.owner.kind, "value");
  assert.deepEqual(
    ubuntu.leases instanceof Array && ubuntu.leases.map((row) => [row.taskId, row.agentLabel, row.runtimeSessionId]),
    [["task_2", "Worker", "runtime_task_2"]],
  );
  const center = result.nodes[0]!;
  assert.equal(center.build.kind, "value");
  assert.match(center.build.text, /bd2251a/);
  assert.equal(center.online.kind, "value");
  // 租约来源节点但副本账本没有行的节点如实标注,不静默消失;原因只有 replicaReason 一处。
  const ghost = result.nodes.find((node) => node.nodeId === "ghost-node")!;
  assert.equal(ghost.replica, null);
  assert.equal(ghost.replicaReason, "replica-row-missing");
  assert.equal("replicaNote" in ghost, false);
  assert.deepEqual(
    result.links.map((link) => [link.nodeId, link.state]),
    [
      ["cc90-ubuntu", "fresh"],
      ["macos-user", "unsynced"],
    ],
  );
  assert.equal(parseDaemonReadResult("repo.fleet.overview.read", result), result);
});

test("the node-level replica is the view the node last acknowledged, never a frozen retired view", () => {
  // 测试床 B2:升级后节点带着 nodeId 命名的新 view 拉取,静态 assignment 时代的旧 view 行
  // 冻结在台账里 ack 永不前进;节点级摘要若取最旧 ack 行,健康节点被画成严重滞后。
  const result = buildFleetOverview(
    input({
      replicas: [
        replica("cc90-ubuntu", {
          viewId: "cc90-ubuntu-schedule-view",
          ackRevision: 26,
          ackCutEventAt: "2026-10-05T00:00:00.000Z",
          ackedAt: "2026-10-05T00:00:01.000Z",
          lagRevisions: 385,
          lagMs: 86_400_000,
          catchUpBytes: 1024,
          delivery: "snapshot_required",
        }),
        replica("cc90-ubuntu", { viewId: "cc90-ubuntu", ackRevision: 411 }),
      ],
    }),
  );
  const ubuntu = result.nodes.find((node) => node.nodeId === "cc90-ubuntu")!;
  assert.equal(ubuntu.replica?.viewId, "cc90-ubuntu");
  assert.equal(ubuntu.replica?.ackRevision, 411);
  assert.equal(ubuntu.replica?.lagRevisions, 0);
  assert.equal(ubuntu.replica?.delivery, "current");
  // 回收发生在该节点下一次 ACK 落地时(ack store 退役清扫);清扫前的窗口里多 view 仍在 links 逐条明示。
  assert.deepEqual(
    result.links.map((link) => [link.nodeId, link.state]),
    [
      ["cc90-ubuntu", "fresh"],
      ["cc90-ubuntu", "unsynced"],
    ],
  );
});

test("edge fields the read surface cannot see are unavailable with a reason, never invented", () => {
  const result = buildFleetOverview(
    input({ replicas: [replica("cc90-ubuntu", { lagRevisions: 3, delivery: "delta" })] }),
  );
  const edge = result.nodes.find((node) => node.nodeId === "cc90-ubuntu")!;
  assert.deepEqual(
    { build: edge.build.kind, online: edge.online.kind, watch: edge.watch.kind, lastFailure: edge.lastFailure.kind },
    { build: "unavailable", online: "unavailable", watch: "unavailable", lastFailure: "unavailable" },
  );
  assert.equal(edge.online.reason, "no-center-session-observation");
  assert.equal(edge.replicaReason, "replica-catching-up");
  // notes 是稳定 key=value 机器码;人话解释归 GUI i18n,daemon 不内嵌单语言文案。
  assert.deepEqual(result.notes, [
    "events-attribution=event-source",
    "edge-online=center-replication-session",
    "sync-internals=center-sender-phase",
  ]);
  assert.equal(result.links[0]!.state, "lag");
});

test("replica failure is carried to the node row while disconnected", () => {
  const syncFailure = {
    code: "edge_upgrade_required",
    message: "Edge must upgrade to center build 86d1398 before applying task event shape 2.",
  };
  const result = buildFleetOverview(
    input({
      replicas: [replica("cc90-ubuntu", { connected: false, syncFailure })],
      nodeSessions: [
        {
          nodeId: "cc90-ubuntu",
          connected: false,
          buildCommit: null,
          lastOnlineAt: null,
          lastRepoId: null,
          lastFailure: { ...syncFailure, at: "2026-11-03T00:00:00.000Z" },
        },
      ],
    }),
  );
  const edge = result.nodes.find((node) => node.nodeId === "cc90-ubuntu")!;
  assert.deepEqual(edge.replica?.syncFailure, syncFailure);
  assert.equal(edge.replicaReason, "sync-failure:edge_upgrade_required");
  assert.deepEqual(edge.lastFailure, {
    kind: "value",
    text: `${syncFailure.code} @ 2026-11-03T00:00:00.000Z: ${syncFailure.message}`,
  });
  assert.deepEqual(validateFleetOverview(result), []);
});

test("replica reason remains center-observed when no failure text exists", () => {
  const disconnected = buildFleetOverview(
    input({ replicas: [replica("cc90-ubuntu", { connected: false, delivery: "delta", lagRevisions: 3 })] }),
  ).nodes.find((node) => node.nodeId === "cc90-ubuntu")!;
  assert.equal(disconnected.replicaReason, "replica-disconnected");
  assert.deepEqual(disconnected.lastFailure, {
    kind: "unavailable",
    reason: "no-session-failure-observed",
  });
});

test("queued first backups expose their queue position and measured wait in the fleet status row", () => {
  const node = buildFleetOverview(
    input({
      replicas: [
        replica("cc90-ubuntu", {
          activity: {
            phase: "backup_queued",
            since: "2026-11-07T00:00:00.000Z",
            lastProgressAt: "2026-11-07T00:00:00.000Z",
            bytesSent: null,
            totalBytes: null,
            queuePosition: 17,
            estimatedWaitMs: 42_000,
          },
        }),
      ],
    }),
  ).nodes.find((row) => row.nodeId === "cc90-ubuntu")!;
  assert.equal(node.watch.kind, "value");
  if (node.watch.kind === "value") {
    assert.match(node.watch.text, /queuePosition=17/u);
    assert.match(node.watch.text, /estimatedWait=42000ms/u);
  }
});

test("event sources take precedence over lease and executor fallback", () => {
  const result = buildFleetOverview(
    input({
      leaseReads: {
        ok: true,
        leases: [lease("task_2", "cc90-ubuntu"), lease("task_3", FLEET_CENTER_NODE_ID)],
        dispatches: [dispatch("task_3")],
      },
      events: [
        event("evt-1", { taskId: "task_2" }),
        event("evt-2", { executorId: "runtime-session:runtime_task_3" }),
        event("evt-3"),
        event("evt-4", { executorId: "runtime-session:runtime_unknown" }),
        event("evt-local", { taskId: "task_2", source: "local", personId: "person_center" }),
        event("evt-indirect", { source: "runtime-session/runtime_task_3", nodeId: "edge-session" }),
      ],
    }),
  );
  assert.deepEqual(
    result.events.map((row) => [row.eventId, row.nodeId]),
    [
      ["evt-1", "cc90-ubuntu"],
      ["evt-2", FLEET_CENTER_NODE_ID],
      ["evt-3", FLEET_CENTER_NODE_ID],
      ["evt-4", FLEET_CENTER_NODE_ID],
      ["evt-local", FLEET_CENTER_NODE_ID],
      ["evt-indirect", "edge-session"],
    ],
  );
});

test("authorization failures become redacted lease blocks; other failures propagate (fail-closed)", async () => {
  const denied = await authorizedOrThrow(async () => {
    throw Object.assign(new Error("denied"), { code: "authorization_denied" });
  });
  assert.deepEqual(denied, { ok: false, code: "authorization_denied" });
  const scope = await authorizedOrThrow(async () => {
    throw Object.assign(new Error("scope"), { code: "insufficient_scope" });
  });
  assert.equal(scope.ok, false);
  await assert.rejects(
    authorizedOrThrow(async () => {
      throw Object.assign(new Error("repo warming"), { code: "repo_warming" });
    }),
    /repo warming/,
  );
  await assert.rejects(
    authorizedOrThrow(async () => {
      throw new Error("plain failure");
    }),
    /plain failure/,
  );
  const result = buildFleetOverview(
    input({
      replicas: [replica("cc90-ubuntu")],
      leaseReads: { ok: false, code: "authorization_denied" },
    }),
  );
  const edge = result.nodes.find((node) => node.nodeId === "cc90-ubuntu")!;
  assert.deepEqual(edge.leases, { redacted: "authorization_denied" });
  assert.equal(parseDaemonReadResult("repo.fleet.overview.read", result), result);
});

test("the validator accepts a real overview and rejects each pinned negative fixture", () => {
  const good = buildFleetOverview(
    input({
      replicas: [replica("cc90-ubuntu")],
      leaseReads: { ok: true, leases: [lease("task_1", FLEET_CENTER_NODE_ID)], dispatches: [] },
      events: [event("evt-1", { taskId: "task_1" })],
      nodeOwners: new Map([["cc90-ubuntu", { kind: "unavailable", reason: "keycloak-unreachable" }]]),
      versionWarning: {
        centerBuildCommit: "a".repeat(40),
        localBuildCommit: "b".repeat(40),
        upgradeCommand: "ha edge upgrade",
      },
    }),
  );
  assert.deepEqual(validateFleetOverview(good), []);
  assert.deepEqual(good.versionWarning, {
    centerBuildCommit: "a".repeat(40),
    localBuildCommit: "b".repeat(40),
    upgradeCommand: "ha edge upgrade",
  });
  assert.ok(good.warnings.length === 1);
  const invalidWarning = { ...good, versionWarning: { ...good.versionWarning, upgradeCommand: "ha daemon update" } };
  assert.deepEqual(validateFleetOverview(invalidWarning), ["versionWarning.upgradeCommand must be ha edge upgrade"]);
  const negative = JSON.parse(
    readFileSync(new URL("../fixtures/contracts/daemon-fleet-overview-invalid.json", import.meta.url), "utf8"),
  );
  assert.notDeepEqual(validateFleetOverview(negative), []);
  // 这条夹具除 replicaReason 外全合法:它的拒绝本身就是「新字段必需」的证明,
  // 不是靠 owner 等其它字段先失败。错误文本精确到字段,防止将来被更早的错误掩盖。
  const reasonOnly = JSON.parse(
    readFileSync(
      new URL("../fixtures/contracts/daemon-fleet-overview-replica-reason-invalid.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(validateFleetOverview(reasonOnly), ["nodes[0].replicaReason must be a string"]);
});

test("the host assembly maps task snapshots, dispatch rows, the event tail and registry failures", async () => {
  const listCalls: {
    readonly status: unknown;
    readonly cursor: unknown;
    readonly statusSource: unknown;
    readonly leaseOnly: unknown;
  }[] = [];
  const dispatchCalls: { readonly latestOnly: unknown }[] = [];
  const eventTailCalls: (Readonly<Record<string, unknown>> | undefined)[] = [];
  const cell = {
    read: async (method: string, payload?: Readonly<Record<string, unknown>>) => {
      if (method === "repo.tasks.list") {
        // 仿真读面契约(task-query-read):按展示态过滤,keyset 按 task_id 升序,
        // 默认 limit 500;cursor 是上一页最后一行的 task_id,还有后续页才给 nextCursor。
        listCalls.push({
          status: payload?.status,
          cursor: payload?.cursor,
          statusSource: payload?.statusSource,
          leaseOnly: payload?.leaseOnly,
        });
        const limit = typeof payload?.limit === "number" ? payload.limit : 500,
          rows = hostTaskRows()
            .filter((row) => row.coordinationStatus === payload?.status)
            .sort((left, right) => left.taskId.localeCompare(right.taskId)),
          after = typeof payload?.cursor === "string" ? payload.cursor : null,
          start = after === null ? 0 : rows.findIndex((row) => row.taskId > after),
          pageRows = start === -1 ? [] : rows.slice(start, start + limit);
        return {
          ok: true,
          status: "ready",
          rows: pageRows,
          page: {
            limit,
            cursor: after,
            nextCursor: pageRows.length > 0 && start + pageRows.length < rows.length ? pageRows.at(-1)!.taskId : null,
          },
        };
      }
      dispatchCalls.push({ latestOnly: payload?.latestOnly });
      const result = {
        ok: true,
        status: "ready",
        dispatches: [
          {
            dispatchId: "dispatch_local",
            reason: "r".repeat(100_000),
            taskId: "task_local",
            runtimeSessionId: "runtime_local",
            agentId: "agent_ceo",
            agentName: "CEO",
            startedAt: "2026-10-06T00:10:00.000Z",
            status: "running",
          },
        ],
      };
      // The generic Fleet transfer owns the wire limit; this local intermediate
      // result is intentionally allowed to exceed one frame.
      return result;
    },
    observeTail: async (payload?: Readonly<Record<string, unknown>>) => {
      eventTailCalls.push(payload);
      return {
        schema: "daemon.observe-tail/v3",
        ok: true,
        repoId: "repo-test",
        mode: "remote-center",
        kind: "events",
        direction: "history",
        status: "ready",
        items: [
          {
            eventId: "evt-9",
            type: "task_bootstrapped",
            occurredAt: "2026-10-06T00:05:00.000Z",
            workspaceRevision: 150,
            taskId: "task_local",
            actor: { executor: { id: "runtime-session:runtime_local" } },
            payload: { title: "任务建立" },
          },
        ],
        historyCursor: null,
        liveCursor: null,
        sourceCursor: null,
        done: true,
      };
    },
    statusCuts: () => ({ projectionWatermark: 164, ledgerRevision: 164 }),
  };
  const result = await readFleetOverviewFromHost({
    repoId: "repo-test",
    mode: "remote-center",
    // The cell is a narrow stub: only the three members the read touches exist.
    cell: cell as never,
    binding: {} as never,
    nodeSessions: [],
    fleetReplicas: [replica("cc90-ubuntu")],
    authorizationCenter: (async () => {
      throw new Error("keycloak-unreachable");
    }) as never,
    now: "2026-10-06T01:00:00.000Z",
    userRoot: "/tmp/fleet-overview-test",
    daemon: { daemonId: "default", startedAt: "2026-10-01T00:00:00.000Z" },
  });
  const center = result.nodes.find((node) => node.nodeId === "center")!;
  const localLease = (
    center.leases as { taskId: string; agentLabel: string | null; runtimeSessionId: string | null }[]
  ).find((row) => row.taskId === "task_local")!;
  assert.equal(localLease.title, "本机任务");
  assert.equal(localLease.agentLabel, "CEO");
  assert.equal(localLease.runtimeSessionId, "runtime_local");
  const ubuntu = result.nodes.find((node) => node.nodeId === "cc90-ubuntu")!;
  assert.equal(ubuntu.owner.kind, "unavailable");
  assert.equal(ubuntu.owner.reason, "keycloak-unreachable");
  assert.deepEqual(result.warnings, ["node-owner-registry-unavailable: keycloak-unreachable"]);
  assert.equal(result.events[0]!.nodeId, "center");
  assert.equal(result.events[0]!.title, "任务建立");
  assert.ok(result.center.commitSha === null || typeof result.center.commitSha === "string");
  // 回归(task_89085c1d5e532a54933b9bf444 返工):active 共 503 行,三条租约全部
  // 落在 keyset 第 2 页(首页 500 行是无租约 filler)。租约读若不携游标翻页——
  // 按状态单页、或不限状态只读首页——这三条都到不了 overview,「在飞」与节点
  // 「在做什么」漏计。同时钉住过滤集:租约只与 raw active 共存,读面只应请求 active。
  assert.ok(listCalls.length >= 2, "the lease read must follow the keyset cursor past the first page");
  assert.ok(
    listCalls.every((call) => call.status === "active"),
    "only the lease-holding status may be paged",
  );
  // The aggregate wants lifecycle status: presentation status derives each task's subtree and
  // cannot be index-bounded, so a fixed-k fleet read would scan the whole task history.
  assert.ok(
    listCalls.every((call) => call.statusSource === "raw"),
    "fleet leases read raw lifecycle status, not the presentation bucket",
  );
  // One current dispatch per lease task, never the task's whole dispatch history.
  assert.ok(dispatchCalls.length > 0);
  assert.ok(dispatchCalls.every((call) => call.latestOnly === true));
  // Start from lease rows: a growing lease-less active population must not enlarge this read.
  assert.ok(listCalls.every((call) => call.leaseOnly === true));
  // Header-only event tail: the overview renders no payload body, so it must not ship one.
  assert.deepEqual(eventTailCalls, [
    {
      kind: "events",
      direction: "history",
      fields: "fleet",
      fleetNodeIds: ["center", "cc90-ubuntu", "edge-late-01"],
    },
  ]);
  assert.equal(listCalls[1]!.cursor, "task_aa_0499");
  const lateEdge = result.nodes.find((node) => node.nodeId === "edge-late-01")!;
  const lateLease = (lateEdge.leases as { taskId: string; phase: string | null }[]).find(
    (row) => row.taskId === "task_zz_late",
  );
  assert.ok(lateLease !== undefined, "a lease beyond the first keyset page must still reach the overview");
  assert.equal(lateLease!.phase, "held");
  const ubuntuLease = (ubuntu.leases as { taskId: string; phase: string | null }[]).find(
    (row) => row.taskId === "task_edge",
  );
  assert.ok(ubuntuLease !== undefined, "a reserving lease beyond the first keyset page must reach the overview");
  assert.equal(ubuntuLease!.phase, "reserving");
});

/**
 * host 读面测试的任务行表:500 行无租约 filler(task_aa_0000..task_aa_0499,task_id
 * 升序排最前)之后才是三条租约行(task_edge/task_local/task_zz_late)——单状态超
 * 一页(500)时租约全部落在 keyset 第 2 页。
 */
function hostTaskRows() {
  const leaseOf = (source: unknown, phase: "held" | "reserving", executorId: string | null) => ({
    phase,
    expiresAt: "2026-10-07T00:00:00.000Z",
    actor: {
      principal: { personId: "person_zeyu" },
      ...(executorId === null ? {} : { executor: { kind: "agent", id: executorId } }),
    },
    source,
  });
  const filler = Array.from({ length: 500 }, (_, index) => ({
    taskId: `task_aa_${String(index).padStart(4, "0")}`,
    coordinationStatus: "active",
    snapshot: { task: { title: null }, lease: null },
  }));
  return [
    ...filler,
    {
      taskId: "task_edge",
      coordinationStatus: "active",
      snapshot: { task: { title: null }, lease: leaseOf({ kind: "node", nodeId: "cc90-ubuntu" }, "reserving", null) },
    },
    {
      taskId: "task_local",
      coordinationStatus: "active",
      snapshot: { task: { title: "本机任务" }, lease: leaseOf("local", "held", "runtime-session:runtime_local") },
    },
    {
      taskId: "task_zz_late",
      coordinationStatus: "active",
      snapshot: {
        task: { title: "第 2 页租约任务" },
        lease: leaseOf({ kind: "node", nodeId: "edge-late-01" }, "held", "runtime-session:runtime_late"),
      },
    },
  ];
}

test("the collaboration read omits a retired node even when force preserved its lease", async () => {
  const cell = {
    read: async (method: string) =>
      method === "repo.tasks.list"
        ? {
            rows: [
              {
                taskId: "retired-task",
                coordinationStatus: "active",
                snapshot: {
                  task: { title: "Retained work" },
                  lease: {
                    source: { kind: "node", nodeId: "retired-node" },
                    actor: { principal: { personId: "old-owner" } },
                    phase: "held",
                    expiresAt: null,
                  },
                },
              },
            ],
            page: { nextCursor: null },
          }
        : { dispatches: [] },
    observeTail: async () => ({ status: "ready", items: [] }),
    statusCuts: () => null,
  };
  const result = await readFleetOverviewFromHost({
    repoId: "repo-test",
    mode: "remote-center",
    cell: cell as never,
    binding: {} as never,
    nodeSessions: [],
    fleetReplicas: [replica("retired-node"), replica("healthy-node")],
    authorizationCenter: (async () => ({
      accessToken: "token",
      provider: {
        readNode: async (_token: string, nodeId: string) => ({
          state: nodeId === "retired-node" ? "removed" : "active",
          revocation: "complete",
          personId: "owner",
        }),
      },
    })) as never,
    now: "2026-11-01T00:00:00Z",
    userRoot: "/tmp/fleet-overview-test",
    daemon: { daemonId: "default", startedAt: "2026-11-01T00:00:00Z" },
  });
  assert.deepEqual(
    result.nodes.map((node) => node.nodeId),
    ["center", "healthy-node"],
  );
  assert.deepEqual(
    result.links.map((link) => link.nodeId),
    ["healthy-node"],
  );
});

test("a disconnect during Fleet node-owner lookup reaches the event tail", async () => {
  const disconnect = new AbortController();
  await assert.rejects(
    readFleetOverviewFromHost({
      repoId: "repo-test",
      mode: "remote-center",
      cell: {
        read: async () => ({ rows: [] }),
        observeTail: async (_payload: unknown, _daemon: unknown, _binding: unknown, signal?: AbortSignal) => {
          assert.equal(signal, disconnect.signal);
          signal?.throwIfAborted();
          assert.fail("a disconnected event tail must not run");
        },
      } as never,
      binding: {} as never,
      signal: disconnect.signal,
      nodeSessions: [],
      fleetReplicas: [replica("edge-one")],
      authorizationCenter: (async () => {
        disconnect.abort();
        throw new Error("owner lookup failed");
      }) as never,
      now: "2026-11-01T00:00:00Z",
      userRoot: "/tmp/fleet-overview-test",
      daemon: { daemonId: "default", startedAt: "2026-11-01T00:00:00Z" },
    }),
    { name: "AbortError" },
  );
});

test("a completed edge task keeps its event provenance after releasing its lease", async () => {
  const completedAt = "2026-10-06T00:05:00.000Z",
    edge = "node-edge-a",
    personId = "person_alice",
    overview = (denied: boolean) =>
      readFleetOverviewFromHost({
        repoId: "repo-test",
        mode: "remote-center",
        cell: {
          read: async () => {
            if (denied) throw Object.assign(new Error("denied"), { code: "authorization_denied" });
            return { rows: [] };
          },
          observeTail: async (request: Readonly<Record<string, unknown>>) => ({
            ...(request.fleetNodeIds === undefined
              ? {}
              : {
                  fleetActivity: [
                    {
                      nodeId: edge,
                      recentTasks: [
                        {
                          taskId: "task_edge",
                          title: "Edge task",
                          coordinationStatus: "done",
                          personId,
                          updatedAt: completedAt,
                        },
                      ],
                      recentDispatches: [
                        {
                          dispatchId: "dispatch_edge",
                          runtimeSessionId: "runtime_edge",
                          taskId: "task_edge",
                          taskTitle: "Edge task",
                          agentId: "agent_worker",
                          agentLabel: "Worker",
                          personId,
                          status: "succeeded",
                          startedAt: completedAt,
                        },
                      ],
                      recentEvents: Array.from({ length: 21 }, (_, index) => ({
                        eventId: `older-edge-event-${index}`,
                        type: "task_progress_recorded",
                        occurredAt: completedAt,
                        workspaceRevision: 149 - index,
                        taskId: "task_edge",
                        title: null,
                        personId,
                        nodeId: edge,
                      })),
                    },
                  ],
                }),
            status: "ready",
            items: [
              {
                eventId: "edge-completed",
                type: "task_completed",
                occurredAt: "2026-10-06T00:05:00.000Z",
                workspaceRevision: 150,
                taskId: "task_edge",
                source: { kind: "node", nodeId: "node-edge-a" },
                actor: { principal: { personId: "person_alice" } },
                payload: {},
              },
            ],
          }),
          statusCuts: () => null,
        } as never,
        binding: {} as never,
        nodeSessions: [],
        fleetReplicas: [replica("node-edge-a")],
        authorizationCenter: (async () => {
          throw new Error("keycloak-unreachable");
        }) as never,
        now: "2026-10-06T01:00:00.000Z",
        userRoot: "/tmp/fleet-overview-test",
        daemon: CENTER,
      });
  const result = await overview(false),
    node = result.nodes.find(({ nodeId }) => nodeId === edge)!;
  assert.equal(result.events[0]?.nodeId, edge);
  assert.equal(result.events[0]?.personId, personId);
  assert.deepEqual(node.leases, []);
  assert.equal(Array.isArray(node.recentTasks) && node.recentTasks[0]?.coordinationStatus, "done");
  assert.equal(Array.isArray(node.recentDispatches) && node.recentDispatches[0]?.dispatchId, "dispatch_edge");
  assert.equal(Array.isArray(node.recentEvents) && node.recentEvents.length, 20);
  assert.equal(Array.isArray(node.recentEvents) && node.recentEvents[0]?.eventId, "older-edge-event-0");
  assert.equal(parseDaemonReadResult("repo.fleet.overview.read", result), result);
  const restricted = (await overview(true)).nodes.find(({ nodeId }) => nodeId === edge)!;
  for (const value of [restricted.recentTasks, restricted.recentDispatches, restricted.recentEvents])
    assert.deepEqual(value, { redacted: "authorization_denied" });
});

test("fleet overview reports how long a lease has run, how long it has been idle, and the cancel backlog", () => {
  const result = buildFleetOverview(
    input({
      replicas: [replica("cc90-ubuntu")],
      leaseReads: {
        ok: true,
        leases: [lease("task_2", "cc90-ubuntu")],
        dispatches: [
          dispatch("task_2", {
            startedAt: "2026-10-06T00:20:00.000Z",
            lastObservedAt: "2026-10-06T00:50:00.000Z",
            cancelRequestedAt: "2026-10-06T00:40:00.000Z",
          }),
        ],
      },
    }),
  );
  const node = result.nodes.find((entry) => entry.nodeId === "cc90-ubuntu");
  assert.ok(node);
  assert.equal(node.pendingCancelCount, 1);
  assert.ok(Array.isArray(node.leases));
  if (!Array.isArray(node.leases)) return;
  assert.equal(node.leases[0]?.runningForMs, 40 * 60_000);
  assert.equal(node.leases[0]?.idleForMs, 10 * 60_000);
  assert.equal(node.leases[0]?.cancelRequestedAt, "2026-10-06T00:40:00.000Z");
  assert.equal(validateFleetOverview(result).length, 0);
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

test("host overview overlaps leaseFacts with parallel readNode calls and calls authorizationCenter once", async () => {
  const tasksGate = deferred<{ rows: unknown[]; page: { nextCursor: null } }>();
  const nodeGates = new Map([
    ["edge-a", deferred<{ state: string; revocation: string; personId: string }>()],
    ["edge-b", deferred<{ state: string; revocation: string; personId: string }>()],
    ["edge-c", deferred<{ state: string; revocation: string; personId: string }>()],
  ]);
  let authCalls = 0;
  let tasksEntered = false;
  const readNodeStarted: string[] = [];
  const overviewPromise = readFleetOverviewFromHost({
    repoId: "repo-test",
    mode: "remote-center",
    cell: {
      read: async (method: string) => {
        if (method === "repo.tasks.list") {
          tasksEntered = true;
          return tasksGate.promise;
        }
        return { dispatches: [] };
      },
      observeTail: async () => ({ status: "ready", items: [] }),
      statusCuts: () => ({ projectionWatermark: 10, ledgerRevision: 10 }),
    } as never,
    binding: {} as never,
    fleetReplicas: [replica("edge-a"), replica("edge-b")],
    nodeSessions: [
      {
        nodeId: "edge-c",
        connected: true,
        buildCommit: "bd2251a",
        lastOnlineAt: "2026-10-06T00:59:00.000Z",
        lastRepoId: "repo-test",
        lastFailure: null,
      },
    ],
    authorizationCenter: (async () => {
      authCalls += 1;
      return {
        accessToken: "token-once",
        provider: {
          readNode: async (_token: string, nodeId: string) => {
            readNodeStarted.push(nodeId);
            return nodeGates.get(nodeId)!.promise;
          },
        },
      };
    }) as never,
    now: "2026-10-06T01:00:00.000Z",
    userRoot: "/tmp/fleet-overview-test",
    daemon: CENTER,
  });
  try {
    await flushMicrotasks();
    assert.equal(tasksEntered, true, "leaseFacts must have started");
    assert.deepEqual(
      readNodeStarted,
      ["edge-a", "edge-b", "edge-c"],
      "all initial readNode lookups must overlap with leaseFacts and with each other before any resolves",
    );
    assert.equal(authCalls, 1, "authorizationCenter() must be called only once");
    // Resolve in reverse order to prove output ordering does not depend on settlement order.
    nodeGates.get("edge-c")!.resolve({ state: "active", revocation: "complete", personId: "person_c" });
    nodeGates.get("edge-b")!.resolve({ state: "active", revocation: "complete", personId: "person_b" });
    nodeGates.get("edge-a")!.resolve({ state: "active", revocation: "complete", personId: "person_a" });
    tasksGate.resolve({ rows: [], page: { nextCursor: null } });
    const result = await overviewPromise;
    assert.equal(authCalls, 1);
    assert.deepEqual(
      result.nodes.map((row) => [row.nodeId, row.owner]),
      [
        ["center", { kind: "value", text: "daemon" }],
        ["edge-a", { kind: "value", text: "person_a" }],
        ["edge-b", { kind: "value", text: "person_b" }],
        ["edge-c", { kind: "value", text: "person_c" }],
      ],
    );
  } finally {
    tasksGate.resolve({ rows: [], page: { nextCursor: null } });
    for (const gate of nodeGates.values())
      gate.resolve({ state: "active", revocation: "complete", personId: "cleanup" });
    await overviewPromise.catch(() => undefined);
  }
});

test("late-discovered leaseNodes are resolved and retirement-filtered while sharing one authorizationCenter fetch", async () => {
  let authCalls = 0;
  let grantsCalls = 0;
  const tailRequests: Readonly<Record<string, unknown>>[] = [];
  const makeLeaseRow = (taskId: string, nodeId: string) => ({
    taskId,
    coordinationStatus: "active",
    snapshot: {
      task: { title: `Task ${taskId}` },
      lease: {
        source: { kind: "node", nodeId },
        actor: { principal: { personId: "person_late" } },
        phase: "held",
        expiresAt: null,
      },
    },
  });
  const result = await readFleetOverviewFromHost({
    repoId: "repo-test",
    mode: "local",
    cell: {
      read: async (method: string) =>
        method === "repo.tasks.list"
          ? {
              rows: [makeLeaseRow("t-retired", "late-retired"), makeLeaseRow("t-active", "late-active")],
              page: { nextCursor: null },
            }
          : { dispatches: [] },
      observeTail: async (payload: Readonly<Record<string, unknown>>) => {
        tailRequests.push(payload);
        return { status: "ready", items: [] };
      },
      statusCuts: () => null,
    } as never,
    binding: {} as never,
    fleetReplicas: [replica("initial-retired")],
    nodeSessions: [],
    authorizationCenter: (async () => {
      authCalls += 1;
      return {
        accessToken: "token",
        provider: {
          readNode: async (_token: string, nodeId: string) => ({
            state: nodeId.includes("retired") ? "removed" : "active",
            revocation: "complete",
            personId: `owner-${nodeId}`,
          }),
          readGrants: async () => {
            grantsCalls += 1;
            return [];
          },
        },
      };
    }) as never,
    now: "2026-10-06T01:00:00.000Z",
    userRoot: "/tmp/fleet-overview-test",
    daemon: CENTER,
  });
  assert.equal(authCalls, 1);
  assert.equal(grantsCalls, 0, "local mode skips readGrants when an active edge node remains");
  assert.deepEqual(
    result.nodes.map((row) => [row.nodeId, row.owner]),
    [
      ["center", { kind: "value", text: "daemon" }],
      ["late-active", { kind: "value", text: "owner-late-active" }],
    ],
  );
  assert.deepEqual(tailRequests[0]?.fleetNodeIds, ["center", "late-active"]);

  // When all edge nodes (initial + late) are retired in local mode, readGrants still shares the single auth call.
  authCalls = 0;
  grantsCalls = 0;
  const allRetired = await readFleetOverviewFromHost({
    repoId: "repo-test",
    mode: "local",
    cell: {
      read: async (method: string) =>
        method === "repo.tasks.list"
          ? { rows: [makeLeaseRow("t-retired", "late-retired")], page: { nextCursor: null } }
          : { dispatches: [] },
      observeTail: async () => ({ status: "ready", items: [] }),
      statusCuts: () => null,
    } as never,
    binding: {} as never,
    fleetReplicas: [replica("initial-retired")],
    nodeSessions: [],
    authorizationCenter: (async () => {
      authCalls += 1;
      return {
        accessToken: "token",
        provider: {
          readNode: async () => ({ state: "removed", revocation: "complete", personId: "old" }),
          readGrants: async () => {
            grantsCalls += 1;
            return [];
          },
        },
      };
    }) as never,
    now: "2026-10-06T01:00:00.000Z",
    userRoot: "/tmp/fleet-overview-test",
    daemon: CENTER,
  });
  assert.equal(authCalls, 1, "readNode and readGrants must share one authorizationCenter() call");
  assert.equal(grantsCalls, 1);
  assert.deepEqual(
    allRetired.nodes.map((row) => row.nodeId),
    ["center"],
  );
});

test("parallel readNode and authorizationCenter failures stay isolated with deterministic warning order", async () => {
  const gateA = deferred<{ state: string; revocation: string; personId: string }>();
  const gateB = deferred<{ state: string; revocation: string; personId: string }>();
  const gateC = deferred<{ state: string; revocation: string; personId: string }>();
  const overviewPromise = readFleetOverviewFromHost({
    repoId: "repo-test",
    mode: "remote-center",
    cell: {
      read: async () => ({ rows: [], page: { nextCursor: null } }),
      observeTail: async () => ({ status: "ready", items: [] }),
      statusCuts: () => null,
    } as never,
    binding: {} as never,
    fleetReplicas: [replica("edge-a"), replica("edge-b"), replica("edge-c")],
    nodeSessions: [],
    authorizationCenter: (async () => ({
      accessToken: "token",
      provider: {
        readNode: async (_token: string, nodeId: string) =>
          nodeId === "edge-a" ? gateA.promise : nodeId === "edge-b" ? gateB.promise : gateC.promise,
      },
    })) as never,
    now: "2026-10-06T01:00:00.000Z",
    userRoot: "/tmp/fleet-overview-test",
    daemon: CENTER,
  });
  await flushMicrotasks();
  // Reject edge-c BEFORE edge-a to verify warnings follow deterministic edgeNodeIds order, not settlement order.
  gateC.reject(Object.assign(new Error("c failed"), { code: "err_c" }));
  gateB.resolve({ state: "active", revocation: "complete", personId: "person_b" });
  gateA.reject(Object.assign(new Error("a failed"), { code: "err_a" }));
  const result = await overviewPromise;
  assert.deepEqual(
    result.nodes.map((row) => [row.nodeId, row.owner]),
    [
      ["center", { kind: "value", text: "daemon" }],
      ["edge-a", { kind: "unavailable", reason: "err_a" }],
      ["edge-b", { kind: "value", text: "person_b" }],
      ["edge-c", { kind: "unavailable", reason: "err_c" }],
    ],
  );
  assert.deepEqual(result.warnings, [
    "node-owner-registry-unavailable: err_a",
    "node-owner-registry-unavailable: err_c",
  ]);

  let authCalls = 0;
  const authFailed = await readFleetOverviewFromHost({
    repoId: "repo-test",
    mode: "remote-center",
    cell: {
      read: async () => ({ rows: [], page: { nextCursor: null } }),
      observeTail: async () => ({ status: "ready", items: [] }),
      statusCuts: () => null,
    } as never,
    binding: {} as never,
    fleetReplicas: [replica("edge-a"), replica("edge-b")],
    nodeSessions: [],
    authorizationCenter: (async () => {
      authCalls += 1;
      throw Object.assign(new Error("center down"), { code: "keycloak_down" });
    }) as never,
    now: "2026-10-06T01:00:00.000Z",
    userRoot: "/tmp/fleet-overview-test",
    daemon: CENTER,
  });
  assert.equal(authCalls, 1, "a rejecting authorizationCenter() must still be invoked only once");
  assert.deepEqual(
    authFailed.nodes.map((row) => [row.nodeId, row.owner]),
    [
      ["center", { kind: "value", text: "daemon" }],
      ["edge-a", { kind: "unavailable", reason: "keycloak_down" }],
      ["edge-b", { kind: "unavailable", reason: "keycloak_down" }],
    ],
  );
});

test("a non-auth leaseFacts failure rejects cleanly with zero unhandled rejections while node lookups are pending", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const tasksGate = deferred<{ rows: unknown[]; page: { nextCursor: null } }>();
  const nodeGate = deferred<{ state: string; revocation: string; personId: string }>();
  let readNodeEntered = false;
  try {
    const overviewPromise = readFleetOverviewFromHost({
      repoId: "repo-test",
      mode: "remote-center",
      cell: {
        read: async () => tasksGate.promise,
        observeTail: async () => ({ status: "ready", items: [] }),
        statusCuts: () => null,
      } as never,
      binding: {} as never,
      fleetReplicas: [replica("edge-pending")],
      nodeSessions: [],
      authorizationCenter: (async () => ({
        accessToken: "token",
        provider: {
          readNode: async () => {
            readNodeEntered = true;
            return nodeGate.promise;
          },
        },
      })) as never,
      now: "2026-10-06T01:00:00.000Z",
      userRoot: "/tmp/fleet-overview-test",
      daemon: CENTER,
    });
    await flushMicrotasks();
    assert.equal(readNodeEntered, true, "readNode must be in flight when leaseFacts rejects");
    tasksGate.reject(Object.assign(new Error("pg unavailable"), { code: "repo_warming" }));
    await assert.rejects(overviewPromise, /pg unavailable/);
    // Rejecting the still-in-flight readNode after leaseFacts already threw must not emit unhandledRejection.
    nodeGate.reject(new Error("late keycloak failure"));
    await flushMicrotasks();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("node directory lookups respect the bounded concurrency cap when edgeNodeIds exceeds the limit", async () => {
  const EXPECTED_CAP = 8;
  const nodeIds = Array.from({ length: 12 }, (_, index) => `edge-${String(index).padStart(2, "0")}`);
  const gates = new Map(nodeIds.map((id) => [id, deferred<{ state: string; revocation: string; personId: string }>()]));
  let authCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const started: string[] = [];
  const overviewPromise = readFleetOverviewFromHost({
    repoId: "repo-test",
    mode: "remote-center",
    cell: {
      read: async () => ({ rows: [], page: { nextCursor: null } }),
      observeTail: async () => ({ status: "ready", items: [] }),
      statusCuts: () => null,
    } as never,
    binding: {} as never,
    fleetReplicas: nodeIds.map((id) => replica(id)),
    nodeSessions: [],
    authorizationCenter: (async () => {
      authCalls += 1;
      return {
        accessToken: "token",
        provider: {
          readNode: async (_token: string, nodeId: string) => {
            started.push(nodeId);
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              return await gates.get(nodeId)!.promise;
            } finally {
              inFlight -= 1;
            }
          },
        },
      };
    }) as never,
    now: "2026-10-06T01:00:00.000Z",
    userRoot: "/tmp/fleet-overview-test",
    daemon: CENTER,
  });
  try {
    await flushMicrotasks();
    assert.equal(started.length, EXPECTED_CAP, "exactly the concurrency cap of readNode calls must be in flight");
    assert.equal(maxInFlight, EXPECTED_CAP);
    // Release 3 slots and verify exactly 3 queued lookups start without exceeding the cap.
    for (const id of ["edge-00", "edge-03", "edge-07"])
      gates.get(id)!.resolve({ state: "active", revocation: "complete", personId: `owner-${id}` });
    await flushMicrotasks();
    assert.equal(started.length, EXPECTED_CAP + 3);
    assert.equal(maxInFlight, EXPECTED_CAP);
    for (const id of nodeIds)
      gates.get(id)!.resolve({ state: "active", revocation: "complete", personId: `owner-${id}` });
    const result = await overviewPromise;
    assert.equal(authCalls, 1);
    assert.equal(maxInFlight, EXPECTED_CAP);
    assert.equal(result.nodes.length, 13);
    assert.deepEqual(result.nodes.find((row) => row.nodeId === "edge-11")?.owner, {
      kind: "value",
      text: "owner-edge-11",
    });
  } finally {
    for (const gate of gates.values()) gate.resolve({ state: "active", revocation: "complete", personId: "cleanup" });
    await overviewPromise.catch(() => undefined);
  }
});
