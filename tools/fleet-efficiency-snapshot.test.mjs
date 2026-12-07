// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_EARLY_INTERVENTION_THRESHOLDS,
  PROBE_MAX_BUFFER_BYTES,
  probeInvocation,
  parseDispatchTranscript,
  KNOWN_HOLDS_V1_SCHEMA,
  MAX_OUTPUT_BYTES,
  SNAPSHOT_SCHEMA,
  buildSnapshot,
  defaultProbes,
  resolveEarlyInterventionThresholds,
  resolveBudgetThresholds,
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

test("JSON probes parse child output and report nonzero exits", () => {
  // The Node executable can be launched directly on every platform.
  const options = { platform: "linux" };
  const result = runJsonProbe(
    process.execPath,
    ["-p", "JSON.stringify([{number: 17, statusCheckRollup: []}])"],
    options,
  );
  assert.deepEqual(result, { status: "ok", value: [{ number: 17, statusCheckRollup: [] }] });
  assert.deepEqual(runJsonProbe(process.execPath, ["-e", "process.exit(1)"], options), {
    status: "unavailable",
    reason: "exit_1",
  });
});

const recent = "2026-12-03T23:00:00.000Z";
const old = "2026-12-02T00:00:00.000Z";

function pr(number, state, { createdAt = recent, updatedAt = recent, mergedAt = null } = {}) {
  const check = { name: "unit", status: "COMPLETED", conclusion: number === 126 ? "FAILURE" : "SUCCESS" };
  return {
    number,
    state,
    createdAt,
    updatedAt,
    mergedAt,
    commits: {
      nodes: [{ commit: { id: `commit-${number}`, statusCheckRollup: { contexts: connection([check]) } } }],
    },
  };
}

function connection(nodes, endCursor = null, hasNextPage = endCursor !== null) {
  return { nodes, pageInfo: { hasNextPage, endCursor } };
}

function jsonResponse(value) {
  return { status: "ok", value };
}

function prResponse(page) {
  return jsonResponse({ data: { repository: { pullRequests: page } } });
}

test("PR and CI metrics include rows beyond 25 and exhaust the open and recent closed ranges", () => {
  const invocations = [];
  const firstOpen = Array.from({ length: 25 }, (_, index) => pr(index + 1, "OPEN"));
  const firstClosed = Array.from({ length: 25 }, (_, index) => pr(index + 101, "MERGED", { mergedAt: recent }));
  const openTail = [pr(26, "OPEN", { createdAt: old, updatedAt: old })];
  const closedTail = [
    pr(126, "MERGED", { createdAt: old, mergedAt: recent }),
    pr(127, "CLOSED", { createdAt: old, updatedAt: old }),
  ];
  const probes = defaultProbes({
    now: NOW,
    probe(command, args) {
      assert.deepEqual(probeInvocation(command, args, { platform: "win32" }), { file: "gh.exe", args });
      assert.deepEqual(args.slice(0, 6), ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}"]);
      const query = args.find((arg) => arg.startsWith("query="));
      const open = query.includes("states: [OPEN]");
      const cursor = args.find((arg) => arg.startsWith("cursor="))?.slice("cursor=".length);
      invocations.push([open ? "open" : "closed", cursor]);
      if (open)
        return prResponse(
          cursor === undefined ? connection(firstOpen, "open-next") : connection(openTail, "open-end", false),
        );
      return prResponse(
        cursor === undefined ? connection(firstClosed, "closed-next") : connection(closedTail, "older"),
      );
    },
  });
  const snapshot = buildSnapshot({ probes: { ...healthyProbes(), prs: probes.prs }, now: NOW });
  assert.equal(snapshot.pullRequests.merged, 26);
  assert.equal(snapshot.pullRequests.opened, 50);
  assert.equal(snapshot.pullRequests.staleReviews, 1);
  assert.deepEqual(snapshot.ci, { checks: 52, failures: 1, flakeRate: 0.019 });
  assert.deepEqual(invocations, [
    ["open", undefined],
    ["open", "open-next"],
    ["closed", undefined],
    ["closed", "closed-next"],
  ]);
});

test("PRs that close during collection count once and include all pages of checks", () => {
  const updated = pr(1, "MERGED", { mergedAt: recent });
  updated.commits.nodes[0].commit.statusCheckRollup.contexts.pageInfo = {
    hasNextPage: true,
    endCursor: "next-check",
  };
  const calls = [];
  const probes = defaultProbes({
    now: NOW,
    probe(_command, args) {
      calls.push(args);
      const query = args.find((arg) => arg.startsWith("query="));
      if (query.includes("states: [OPEN]")) return prResponse(connection([pr(1, "OPEN")]));
      if (query.includes("states: [CLOSED, MERGED]")) return prResponse(connection([updated]));
      assert.ok(args.includes("id=commit-1"));
      assert.ok(args.includes("cursor=next-check"));
      return jsonResponse({
        data: {
          node: {
            statusCheckRollup: {
              contexts: connection([{ context: "legacy-check", state: "FAILURE" }], "last-check", false),
            },
          },
        },
      });
    },
  });
  const snapshot = buildSnapshot({ probes: { ...healthyProbes(), prs: probes.prs }, now: NOW });
  assert.equal(snapshot.pullRequests.opened, 1);
  assert.equal(snapshot.pullRequests.merged, 1);
  assert.deepEqual(snapshot.ci, { checks: 2, failures: 1, flakeRate: 0.5 });
  assert.equal(calls.length, 3);
});

test("a failed or stalled continuation keeps the PR and CI aggregates unavailable", () => {
  const first = prResponse(connection([pr(1, "OPEN")], "next"));
  for (const [continuation, reason] of [
    [{ status: "unavailable", reason: "exit_1" }, "exit_1"],
    [jsonResponse({ data: {}, errors: [{ message: "partial result" }] }), "github_graphql_error"],
    [first, "invalid_github_cursor"],
  ]) {
    let calls = 0;
    const probes = defaultProbes({
      now: NOW,
      probe() {
        calls += 1;
        return calls === 1 ? first : continuation;
      },
    });
    const snapshot = buildSnapshot({ probes: { ...healthyProbes(), prs: probes.prs }, now: NOW });
    assert.deepEqual(snapshot.pullRequests, { status: "unavailable", reason });
    assert.deepEqual(snapshot.ci, snapshot.pullRequests);
    assert.equal(calls, 2);
  }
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
  assert.equal(snapshot.taskTelemetryStatus, "unavailable");
  assert.equal(snapshot.telemetryUnavailableCount, null);
  assert.deepEqual(snapshot.fleet, { status: "unavailable", reason: "execution_credential_rejected" });
  assert.deepEqual(snapshot.colab, { status: "unavailable", reason: "pool_offline" });
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < MAX_OUTPUT_BYTES);
});

test("task dispatch metrics aggregate without reporting missing token telemetry as zero", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          {
            taskId: "task-measured",
            dispatches: {
              status: "ok",
              value: [
                {
                  dispatchId: "d1",
                  executionId: "e1",
                  role: "worker",
                  startedAt: recent,
                  endedAt: recent,
                  outcome: "succeeded",
                  metrics: { totalTokens: 120 },
                },
                {
                  dispatchId: "d2",
                  executionId: "e2",
                  role: "worker",
                  startedAt: recent,
                  endedAt: recent,
                  outcome: "succeeded",
                  metrics: { totalTokens: 80 },
                },
              ],
            },
          },
          {
            taskId: "task-unavailable",
            dispatches: { status: "ok", value: [{ dispatchId: "d3", executionId: "e3", role: "worker" }] },
          },
          {
            taskId: "task-query-failed",
            dispatches: { status: "unavailable", reason: "projection_unavailable" },
          },
        ],
      },
    },
    now: NOW,
  });

  assert.deepEqual(snapshot.taskTelemetry, [
    {
      taskId: "task-measured",
      dispatchCount: 2,
      reworkCount: 1,
      failedDispatchCount: 0,
      consecutiveFailedDispatchCount: 0,
      totalTokens: 200,
      telemetryUnavailableCount: 0,
      longestRunMinutes: 0,
      lastActiveAt: null,
      idleMinutes: null,
      stepCount: null,
      commandCount: null,
      reportCount: 0,
      status: "available",
    },
    {
      taskId: "task-query-failed",
      dispatchCount: null,
      reworkCount: null,
      failedDispatchCount: null,
      consecutiveFailedDispatchCount: null,
      totalTokens: null,
      telemetryUnavailableCount: 1,
      longestRunMinutes: null,
      lastActiveAt: null,
      idleMinutes: null,
      stepCount: null,
      commandCount: null,
      reportCount: null,
      status: "unavailable",
    },
    {
      taskId: "task-unavailable",
      dispatchCount: 1,
      reworkCount: 0,
      failedDispatchCount: 0,
      consecutiveFailedDispatchCount: 0,
      totalTokens: null,
      telemetryUnavailableCount: 1,
      longestRunMinutes: null,
      lastActiveAt: null,
      idleMinutes: null,
      stepCount: null,
      commandCount: null,
      reportCount: 0,
      status: "available",
    },
  ]);
});

test("agy step_update transcript supplies active counters and settled usage", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "fleet-snapshot-agy-"));
  const transcriptPath = path.join(directory, "agy.jsonl");
  const transcript = [
    {
      event: "step_update",
      step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: "done" },
    },
    { event: "step_update", step_update: { step_index: 2, step_type: "tool", state: "ACTIVE", tool_name: "bash" } },
    { event: "step_update", step_update: { step_index: 2, step_type: "tool", state: "DONE", tool_name: "bash" } },
    {
      event: "result",
      result: {
        status: "SUCCESS",
        usage: { input_tokens: 12, output_tokens: 3, cache_read_tokens: 2 },
      },
    },
  ]
    .map((frame) => JSON.stringify(frame))
    .join("\n");
  const runningTranscript = transcript.split("\n").slice(0, 3).join("\n");
  const runningTranscriptPath = path.join(directory, "agy-running.jsonl");

  try {
    writeFileSync(transcriptPath, transcript);
    writeFileSync(runningTranscriptPath, runningTranscript);
    const transcriptPathUrl = "file:agy.jsonl";
    const runningTranscriptPathUrl = "file:agy-running.jsonl";
    const parsed = parseDispatchTranscript(transcript);
    assert.deepEqual(parsed, { stepCount: 2, commandCount: 1, totalTokens: 17 });

    const snapshot = buildSnapshot({
      cwd: directory,
      probes: {
        ...healthyProbes(),
        tasks: {
          status: "ok",
          value: [
            {
              taskId: "agy-active",
              status: "active",
              reworkCount: 0,
              dispatches: {
                status: "ok",
                value: [
                  {
                    dispatchId: "agy-run",
                    status: "running",
                    startedAt: "2026-12-03T22:59:00.000Z",
                    activityObservedAt: "2026-12-03T23:56:00.000Z",
                    eventStreamRef: runningTranscriptPathUrl,
                  },
                ],
              },
            },
          ],
        },
      },
      now: NOW,
    });

    assert.deepEqual(snapshot.taskTelemetry[0], {
      taskId: "agy-active",
      dispatchCount: 1,
      reworkCount: 0,
      failedDispatchCount: 0,
      consecutiveFailedDispatchCount: 0,
      totalTokens: null,
      telemetryUnavailableCount: 1,
      longestRunMinutes: 61,
      lastActiveAt: "2026-12-03T23:56:00.000Z",
      idleMinutes: 4,
      stepCount: 2,
      commandCount: 1,
      reportCount: 0,
      status: "available",
    });
    assert.equal(snapshot.earlyInterventionAlerts[0].elapsedMinutes, 61);
    assert.equal(snapshot.earlyInterventionAlerts[0].idleMinutes, 4);

    const completedSnapshot = buildSnapshot({
      cwd: directory,
      probes: {
        ...healthyProbes(),
        tasks: {
          status: "ok",
          value: [
            {
              taskId: "agy-completed",
              status: "active",
              dispatches: {
                status: "ok",
                value: [
                  {
                    dispatchId: "agy-completed-run",
                    status: "succeeded",
                    startedAt: "2026-12-03T22:59:00.000Z",
                    endedAt: "2026-12-03T23:59:00.000Z",
                    activityObservedAt: "2026-12-03T23:56:00.000Z",
                    eventStreamRef: transcriptPathUrl,
                  },
                ],
              },
            },
          ],
        },
      },
      now: NOW,
    });
    assert.equal(completedSnapshot.taskTelemetry[0].totalTokens, 17);
    assert.equal(completedSnapshot.taskTelemetry[0].telemetryUnavailableCount, 0);
    assert.equal(completedSnapshot.taskTelemetry[0].stepCount, 2);
    assert.equal(completedSnapshot.taskTelemetry[0].commandCount, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Codex item.completed transcripts count unique items and executed commands", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "fleet-snapshot-codex-"));
  const transcriptPath = path.join(directory, "codex.jsonl");
  const transcript = [
    { type: "item.completed", item: { id: "cmd-1", type: "command_execution", status: "completed" } },
    { type: "item.completed", item: { id: "cmd-1", type: "command_execution", status: "completed" } },
    { type: "item.completed", item: { id: "message-1", type: "agent_message" } },
    { type: "item.started", item: { id: "cmd-2", type: "command_execution" } },
  ]
    .map((frame) => JSON.stringify(frame))
    .join("\n");

  try {
    writeFileSync(transcriptPath, transcript);
    const parsed = parseDispatchTranscript(transcript);
    assert.deepEqual(parsed, { stepCount: 2, commandCount: 1, totalTokens: null });

    const snapshot = buildSnapshot({
      cwd: directory,
      probes: {
        ...healthyProbes(),
        tasks: {
          status: "ok",
          value: [
            {
              taskId: "codex-active",
              status: "active",
              dispatches: {
                status: "ok",
                value: [
                  {
                    dispatchId: "codex-run",
                    status: "running",
                    startedAt: "2026-12-03T23:55:00.000Z",
                    activityObservedAt: "2026-12-03T23:58:00.000Z",
                    eventStreamRef: "file:codex.jsonl",
                  },
                ],
              },
            },
          ],
        },
      },
      now: NOW,
    });
    assert.equal(snapshot.taskTelemetry[0].stepCount, 2);
    assert.equal(snapshot.taskTelemetry[0].commandCount, 1);
    assert.equal(snapshot.taskTelemetry[0].lastActiveAt, "2026-12-03T23:58:00.000Z");
    assert.equal(snapshot.taskTelemetry[0].idleMinutes, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("early intervention alerts cover only running implementation and rework thresholds", () => {
  const runningTask = (taskId, startedAt, reworkCount = 0) => ({
    taskId,
    status: "active",
    reworkCount,
    dispatches: {
      status: "ok",
      value: [
        {
          dispatchId: `${taskId}-run`,
          status: "running",
          startedAt,
          activityObservedAt: "2026-12-03T23:56:00.000Z",
        },
      ],
    },
  });
  const snapshot = buildSnapshot({
    cwd: process.cwd(),
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          runningTask("implementation-over", "2026-12-03T22:59:00.000Z"),
          runningTask("implementation-at-limit", "2026-12-03T23:00:00.000Z"),
          runningTask("rework-over", "2026-12-03T23:33:00.000Z", 1),
          runningTask("rework-at-limit", "2026-12-03T23:35:00.000Z", 1),
          {
            ...runningTask("submitted", "2026-12-03T22:30:00.000Z"),
            currentNode: "review",
          },
          {
            ...runningTask("not-running", "2026-12-03T22:00:00.000Z"),
            dispatches: {
              status: "ok",
              value: [{ dispatchId: "not-running-run", status: "succeeded", startedAt: "2026-12-03T22:00:00.000Z" }],
            },
          },
        ],
      },
    },
    now: NOW,
  });

  assert.deepEqual(
    snapshot.earlyInterventionAlerts.map(({ taskId, kind, elapsedMinutes, thresholdMinutes }) => ({
      taskId,
      kind,
      elapsedMinutes,
      thresholdMinutes,
    })),
    [
      {
        taskId: "implementation-over",
        kind: "implementation_over_threshold",
        elapsedMinutes: 61,
        thresholdMinutes: 60,
      },
      { taskId: "rework-over", kind: "rework_over_threshold", elapsedMinutes: 27, thresholdMinutes: 25 },
    ],
  );
  assert.deepEqual(snapshot.earlyInterventionThresholds, DEFAULT_EARLY_INTERVENTION_THRESHOLDS);
  assert.equal(snapshot.tokenWasteAlerts.length, 0);
  assert.equal(snapshot.budgetThresholds.longRunningMinutes, 240);
  assert.equal(snapshot.alertTriggered, true);
});

test("production-shaped worker dispatches classify a new execution as rework", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          {
            taskId: "production-rework",
            status: "active",
            dispatches: {
              status: "ok",
              value: [
                {
                  dispatchId: "first-worker",
                  executionId: "execution-a",
                  status: "succeeded",
                  startedAt: "2026-12-03T20:00:00.000Z",
                  endedAt: "2026-12-03T20:10:00.000Z",
                },
                {
                  dispatchId: "reviewer",
                  executionId: "execution-a",
                  role: "reviewer",
                  status: "succeeded",
                  startedAt: "2026-12-03T20:10:00.000Z",
                  endedAt: "2026-12-03T20:12:00.000Z",
                },
                {
                  dispatchId: "rework-worker",
                  executionId: "execution-b",
                  status: "running",
                  startedAt: "2026-12-03T23:34:00.000Z",
                  activityObservedAt: "2026-12-03T23:59:00.000Z",
                },
              ],
            },
          },
        ],
      },
    },
    now: NOW,
  });

  assert.equal(snapshot.taskTelemetry[0].reworkCount, 1);
  assert.deepEqual(snapshot.earlyInterventionAlerts, [
    {
      taskId: "production-rework",
      dispatchId: "rework-worker",
      kind: "rework_over_threshold",
      elapsedMinutes: 26,
      thresholdMinutes: 25,
      idleMinutes: 1,
      action: "及时检查阻塞，收敛当前执行并准备提交",
    },
  ]);
});

test("early intervention thresholds can be overridden without changing the legacy budget thresholds", () => {
  const thresholds = resolveEarlyInterventionThresholds({
    args: ["--implementation-early-intervention-minutes", "90", "--rework-early-intervention-minutes", "35"],
    env: {},
  });

  assert.deepEqual(thresholds, { implementationMinutes: 90, reworkMinutes: 35 });
  assert.equal(DEFAULT_BUDGET_THRESHOLDS.longRunningMinutes, 240);
  assert.deepEqual(
    resolveEarlyInterventionThresholds({
      env: {
        HA_FLEET_IMPLEMENTATION_EARLY_INTERVENTION_MINUTES: "75",
        HA_FLEET_REWORK_EARLY_INTERVENTION_MINUTES: "30",
      },
    }),
    { implementationMinutes: 75, reworkMinutes: 30 },
  );

  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          {
            taskId: "configured-threshold",
            status: "active",
            reworkCount: 0,
            dispatches: {
              status: "ok",
              value: [
                {
                  status: "running",
                  startedAt: "2026-12-03T22:30:00.000Z",
                },
              ],
            },
          },
        ],
      },
    },
    now: NOW,
    earlyInterventionThresholds: thresholds,
  });
  assert.deepEqual(snapshot.earlyInterventionAlerts, []);
});

test("budget soft cap alerts only when task telemetry exceeds the configured token cap", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          {
            taskId: "task-normal",
            dispatches: { status: "ok", value: [{ dispatchId: "d1", metrics: { totalTokens: 99 } }] },
          },
          {
            taskId: "task-over",
            dispatches: { status: "ok", value: [{ dispatchId: "d2", metrics: { totalTokens: 101 } }] },
          },
        ],
      },
    },
    thresholds: { ...DEFAULT_BUDGET_THRESHOLDS, tokenSoftCap: 100 },
    now: NOW,
  });

  assert.deepEqual(snapshot.budgetSoftCapAlerts, [
    {
      taskId: "task-over",
      reason: "token_soft_cap_exceeded",
      totalTokens: 101,
      thresholdTokens: 100,
      action: "暂停并请示，或切换更低成本模型并收敛任务范围",
    },
  ]);
});

test("rework and consecutive failed dispatches produce quantified token-waste alerts", () => {
  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          {
            taskId: "task-rework",
            dispatches: {
              status: "ok",
              value: [
                {
                  dispatchId: "d1",
                  executionId: "e1",
                  role: "worker",
                  startedAt: "2026-12-03T20:00:00Z",
                  endedAt: "2026-12-03T20:01:00Z",
                  outcome: "succeeded",
                  metrics: { totalTokens: 10 },
                },
                {
                  dispatchId: "d2",
                  executionId: "e2",
                  role: "worker",
                  startedAt: "2026-12-03T21:00:00Z",
                  endedAt: "2026-12-03T21:01:00Z",
                  outcome: "failed",
                  metrics: { totalTokens: 10 },
                },
                {
                  dispatchId: "d3",
                  executionId: "e3",
                  role: "worker",
                  startedAt: "2026-12-03T22:00:00Z",
                  endedAt: "2026-12-03T22:01:00Z",
                  outcome: "failed",
                  metrics: { totalTokens: 10 },
                  reportPath: "reports/d3.md",
                },
              ],
            },
          },
        ],
      },
    },
    now: NOW,
  });

  assert.deepEqual(snapshot.tokenWasteAlerts, [
    {
      taskId: "task-rework",
      reasons: [
        { code: "rework_threshold_reached", value: 2, threshold: 2 },
        { code: "consecutive_failed_dispatch_threshold_reached", value: 2, threshold: 2 },
      ],
      action: "暂停并请示，检查失败报告后收敛下一轮范围",
    },
  ]);
  assert.equal(snapshot.taskTelemetry[0].reportCount, 1);
});

test("a long single dispatch is flagged and custom environment thresholds override defaults", () => {
  const thresholds = resolveBudgetThresholds({
    env: { HA_FLEET_TOKEN_SOFT_CAP: "900", HA_FLEET_REWORK_THRESHOLD: "3", HA_FLEET_LONG_RUNNING_MINUTES: "15" },
  });
  assert.deepEqual(thresholds, {
    ...DEFAULT_BUDGET_THRESHOLDS,
    tokenSoftCap: 900,
    reworkCount: 3,
    longRunningMinutes: 15,
  });

  const snapshot = buildSnapshot({
    probes: {
      ...healthyProbes(),
      tasks: {
        status: "ok",
        value: [
          {
            taskId: "task-slow",
            dispatches: {
              status: "ok",
              value: [
                {
                  dispatchId: "d1",
                  executionId: "e1",
                  role: "worker",
                  startedAt: "2026-12-03T23:30:00Z",
                  outcome: null,
                  status: "running",
                  metrics: { totalTokens: 10 },
                },
              ],
            },
          },
        ],
      },
    },
    thresholds,
    now: NOW,
  });

  assert.deepEqual(snapshot.tokenWasteAlerts[0].reasons, [
    { code: "single_dispatch_long_running", value: 30, threshold: 15 },
  ]);
  assert.equal(
    resolveBudgetThresholds({ args: ["--token-soft-cap", "700"], env: { HA_FLEET_TOKEN_SOFT_CAP: "900" } })
      .tokenSoftCap,
    700,
  );
});

test("default task probes attach dispatch ledgers to active and in-review rows", () => {
  const calls = [];
  const probes = defaultProbes({
    now: NOW,
    probe(command, args) {
      calls.push([command, args]);
      if (args[0] === "task" && args[1] === "list")
        return {
          status: "ok",
          value: { rows: args[3] === "active" ? [{ taskId: "task-a" }] : [{ taskId: "task-b" }] },
        };
      if (args[0] === "task" && args[1] === "dispatches")
        return { status: "ok", value: { dispatches: [{ dispatchId: `${args[2]}-dispatch` }] } };
      throw new Error(`unexpected probe ${command} ${args.join(" ")}`);
    },
  });

  assert.deepEqual(probes.tasks(), {
    status: "ok",
    value: [
      { taskId: "task-a", dispatches: { status: "ok", value: [{ dispatchId: "task-a-dispatch" }] } },
      {
        taskId: "task-b",
        currentNode: "review",
        dispatches: { status: "ok", value: [{ dispatchId: "task-b-dispatch" }] },
      },
    ],
  });
  assert.equal(calls.filter(([, args]) => args[1] === "dispatches").length, 2);
});
