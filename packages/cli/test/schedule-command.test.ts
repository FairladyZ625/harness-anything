// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { materializePacketStdin } from "../src/index.ts";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { parseScheduleDuration } from "@harness-anything/daemon/internal/protocol/daemon-protocol-vocabulary";
import {
  renderScheduleList,
  renderScheduleReckon,
  renderScheduleRuns,
  renderScheduleShow,
} from "../src/cli/thin-command-schedule.ts";

test("Schedule CLI exposes CRUD and run-control commands with closed inputs", () => {
  const created = parseThinCommand([
    "schedule",
    "create",
    "e2e-probe",
    "--name",
    "E2E probe",
    "--mode",
    "detect",
    "--every",
    "30m",
    "--agent",
    "probe-agent",

    "--mission",
    "Run the probe",
    "--fast",
    "--disabled",
    "--idempotency-key",
    "seed-e2e-probe",
  ]);
  assert.equal(created.ok, true);
  if (created.ok)
    assert.deepEqual(created.command.action, {
      kind: "schedule-create",
      scheduleId: "e2e-probe",
      name: "E2E probe",
      mode: "detect",
      everyMs: 1_800_000,
      agentId: "probe-agent",
      mission: "Run the probe",
      fast: true,
      disabled: true,
      idempotencyKey: "seed-e2e-probe",
    });
  for (const verb of ["enable", "disable", "run-now"] as const) {
    const parsed = parseThinCommand(["schedule", verb, "e2e-probe"]);
    assert.equal(parsed.ok, true, verb);
    if (parsed.ok) assert.deepEqual(parsed.command.action, { kind: `schedule-${verb}`, scheduleId: "e2e-probe" });
  }
  assert.equal(parseThinCommand(["schedule", "list"]).ok, true);
  const reckon = parseThinCommand(["schedule", "reckon", "--window-hours", "48"]);
  assert.equal(reckon.ok, true);
  if (reckon.ok) assert.deepEqual(reckon.command.action, { kind: "schedule-reckon", windowHours: 48 });
  const shown = parseThinCommand(["schedule", "show", "e2e-probe"]);
  assert.equal(shown.ok, true);
  if (shown.ok) assert.deepEqual(shown.command.action, { kind: "schedule-show", scheduleId: "e2e-probe" });
  const runs = parseThinCommand(["schedule", "runs", "e2e-probe", "--limit", "25"]);
  assert.equal(runs.ok, true);
  if (runs.ok) assert.deepEqual(runs.command.action, { kind: "schedule-runs", scheduleId: "e2e-probe", limit: 25 });
  const updated = parseThinCommand([
    "schedule",
    "update",
    "e2e-probe",
    "--name",
    "Updated probe",
    "--every",
    "2h",
    "--mission",
    "Run the updated probe",

    "--effort",
    "high",
    "--fast",
    "--idempotency-key",
    "update-e2e-probe",
  ]);
  assert.equal(updated.ok, true);
  if (updated.ok)
    assert.deepEqual(updated.command.action, {
      kind: "schedule-update",
      scheduleId: "e2e-probe",
      name: "Updated probe",
      everyMs: 7_200_000,
      mission: "Run the updated probe",
      reasoningEffort: "high",
      fast: true,
      idempotencyKey: "update-e2e-probe",
    });
  const deleted = parseThinCommand([
    "schedule",
    "delete",
    "e2e-probe",
    "--reason",
    "retired",
    "--idempotency-key",
    "delete-e2e-probe",
  ]);
  assert.equal(deleted.ok, true);
  if (deleted.ok)
    assert.deepEqual(deleted.command.action, {
      kind: "schedule-delete",
      scheduleId: "e2e-probe",
      reason: "retired",
      idempotencyKey: "delete-e2e-probe",
    });
  const settled = parseThinCommand([
    "schedule",
    "settle",
    "e2e-probe",
    "--claim-fence",
    "claim_abc123",
    "--outcome",
    "cancelled",
    "--reason",
    "offline node retired",
    "--force",
    "--idempotency-key",
    "settle-e2e-probe",
  ]);
  assert.equal(settled.ok, true);
  if (settled.ok)
    assert.deepEqual(settled.command.action, {
      kind: "schedule-settle",
      scheduleId: "e2e-probe",
      claimFence: "claim_abc123",
      outcome: "cancelled",
      detail: "offline node retired",
      force: true,
      idempotencyKey: "settle-e2e-probe",
    });
  const settledDefaults = parseThinCommand(["schedule", "settle", "e2e-probe", "--force"]);
  assert.equal(settledDefaults.ok, true);
  if (settledDefaults.ok)
    assert.deepEqual(settledDefaults.command.action, {
      kind: "schedule-settle",
      scheduleId: "e2e-probe",
      outcome: "unknown",
      force: true,
    });
  assert.equal(parseThinCommand(["schedule", "settle", "e2e-probe", "--outcome", "succeeded"]).ok, false);
  assert.equal(parseThinCommand(["schedule", "settle", "e2e-probe", "--outcome", "bogus"]).ok, false);
  assert.equal(parseThinCommand(["schedule", "settle"]).ok, false);
  const listWithOption = parseThinCommand(["schedule", "list", "--unknown"]);
  assert.equal(listWithOption.ok, false);
  if (!listWithOption.ok) assert.match(listWithOption.nextAction, /takes no options/u);
  // `--every` 与 daemon/GUI 共用 protocol 的唯一词表;这里断言的是 CLI 入口读的就是那一份。
  assert.equal(parseScheduleDuration("60s"), 60_000);
  assert.equal(parseScheduleDuration("90s"), 90_000);
  assert.equal(parseScheduleDuration("1m"), 60_000);
  assert.equal(parseScheduleDuration("2h"), 7_200_000);
  assert.equal(parseScheduleDuration("1d"), 86_400_000);
  assert.equal(parseScheduleDuration("30s"), null);
});

test("Schedule reckon renders its structured read result", () => {
  const evidence = { schema: "reckoning-signals/v1", generatedAt: "2026-09-19T23:30:00.000Z", signals: [] };
  assert.equal(
    renderScheduleReckon({ command: "schedule-reckon", evidence: JSON.stringify(evidence) }),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
});

test("Schedule CLI accepts cron and rejects ambiguous triggers, sub-minute intervals, and missions", () => {
  const base = [
    "schedule",
    "create",
    "probe",
    "--name",
    "Probe",
    "--mode",
    "detect",
    "--every",
    "5m",
    "--agent",
    "agent",
  ];
  assert.equal(parseThinCommand([...base, "--mission", "one", "--mission-file", "mission.md"]).ok, false);
  assert.equal(parseThinCommand([...base, "--cron", "* * * * *", "--mission", "one"]).ok, false);
  assert.equal(parseThinCommand([...base, "--timezone", "UTC", "--mission", "one"]).ok, false);
  const subMinute = [...base];
  subMinute[subMinute.indexOf("5m")] = "30s";
  assert.equal(parseThinCommand([...subMinute, "--mission", "one"]).ok, false);
  const cron = parseThinCommand([
    "schedule",
    "create",
    "daily",
    "--name",
    "Daily",
    "--mode",
    "detect",
    "--cron",
    "30 2 * * *",
    "--timezone",
    "Asia/Taipei",
    "--agent",
    "agent",

    "--mission",
    "one",
  ]);
  assert.equal(cron.ok, true);
  if (cron.ok)
    assert.deepEqual(cron.command.action, {
      kind: "schedule-create",
      scheduleId: "daily",
      name: "Daily",
      mode: "detect",
      cronExpression: "30 2 * * *",
      timezone: "Asia/Taipei",
      agentId: "agent",
      mission: "one",
    });
  assert.equal(parseThinCommand(["schedule", "update", "probe"]).ok, false);
  // Retention parameters ride the update verb; the kernel admits them on built-in schedules only.
  const retention = parseThinCommand([
    "schedule",
    "update",
    "builtin-ledger-backup",
    "--keep-days",
    "5",
    "--keep-monthly",
    "--idempotency-key",
    "retention-1",
  ]);
  assert.equal(retention.ok, true);
  if (retention.ok)
    assert.deepEqual(retention.command.action, {
      kind: "schedule-update",
      scheduleId: "builtin-ledger-backup",
      keepDays: 5,
      keepMonthly: true,
      idempotencyKey: "retention-1",
    });
  const noMonthly = parseThinCommand(["schedule", "update", "builtin-ledger-backup", "--no-keep-monthly"]);
  assert.equal(noMonthly.ok, true);
  if (noMonthly.ok)
    assert.deepEqual(noMonthly.command.action, {
      kind: "schedule-update",
      scheduleId: "builtin-ledger-backup",
      keepMonthly: false,
    });
  assert.equal(
    parseThinCommand(["schedule", "update", "builtin-ledger-backup", "--keep-monthly", "--no-keep-monthly"]).ok,
    false,
  );
  assert.equal(parseThinCommand(["schedule", "update", "builtin-ledger-backup", "--keep-days", "0"]).ok, false);
  assert.equal(parseThinCommand(["schedule", "update", "builtin-ledger-backup", "--keep-days", "soon"]).ok, false);
  assert.equal(
    parseThinCommand(["schedule", "update", "probe", "--mission", "one", "--mission-file", "mission.md"]).ok,
    false,
  );
});

test("Schedule runs human renderer uses the occurrence projection", () => {
  assert.equal(
    renderScheduleRuns({
      command: "schedule-runs",
      evidence: JSON.stringify({
        schema: "schedule-runs/v1",
        ok: true,
        status: "ready",
        scheduleId: "daily",
        runs: [
          {
            occurrenceId: "occurrence-1",
            kind: "scheduled",
            scheduledFor: "2026-08-27T18:30:00.000Z",
            claimedAt: "2026-08-27T18:30:01.000Z",
            endedAt: "2026-08-27T18:30:03.000Z",
            nodeId: "local",
            claimFence: "claim-1",
            outcome: "succeeded",
            durationMs: 2_000,
            reportRef: `artifact:runtime-result/sha256/${"a".repeat(64)}`,
            missedReason: null,
            dispatchId: "dispatch-1",
            runtimeSessionId: "runtime-1",
            reportText: null,
            detail: null,
            attemptIndex: 0,
            outputs: { facts: [], decisions: [], tasks: [] },
          },
        ],
        totals: { runs: 1, missed: 0, failed: 0 },
        truncated: false,
        watermark: 4,
        sourceRevision: 4,
      }),
    }),
    `occurrence-1\t2026-08-27T18:30:00.000Z\tsucceeded\tlocal\t2000ms\tartifact:runtime-result/sha256/${"a".repeat(64)}`,
  );
});

test("Schedule runs human renderer exposes failed occurrence detail", () => {
  assert.equal(
    renderScheduleRuns({
      command: "schedule-runs",
      evidence: JSON.stringify({
        schema: "schedule-runs/v1",
        ok: true,
        status: "ready",
        scheduleId: "daily",
        runs: [
          {
            occurrenceId: "occurrence-failed",
            kind: "manual",
            scheduledFor: "2026-08-27T18:30:00.000Z",
            claimedAt: "2026-08-27T18:30:01.000Z",
            endedAt: "2026-08-27T18:30:03.000Z",
            nodeId: "local",
            claimFence: "claim-failed",
            outcome: "failed",
            durationMs: 2_000,
            reportRef: null,
            reportText: null,
            detail: "invalid_result: invalid CI diagnostics",
            missedReason: null,
            dispatchId: null,
            runtimeSessionId: null,
            attemptIndex: 0,
            outputs: { facts: [], decisions: [], tasks: [] },
          },
        ],
        totals: { runs: 1, missed: 0, failed: 1 },
        truncated: false,
        watermark: 4,
        sourceRevision: 4,
      }),
    }),
    "occurrence-failed\t2026-08-27T18:30:00.000Z\tfailed\tlocal\t2000ms\tinvalid_result: invalid CI diagnostics",
  );
});

test("Schedule show, update, and delete expose closed structured packet inputs", () => {
  for (const [verb, packet] of [
    ["show", "show.json"],
    ["update", "update.json"],
    ["delete", "delete.json"],
  ] as const) {
    const parsed = parseThinCommand(["schedule", verb, "--from-file", packet]);
    assert.equal(parsed.ok, true, verb);
    if (parsed.ok)
      assert.deepEqual(parsed.command.action, {
        kind: `schedule-${verb}`,
        fromFile: packet,
      });
  }
  const packet = '{"scheduleId":"probe"}',
    inline = parseThinCommand(["schedule", "show", "--json-input", packet]),
    stdin = parseThinCommand(["schedule", "show", "--json-input", "@-"]);
  assert.equal(inline.ok, true);
  assert.equal(stdin.ok, true);
  if (inline.ok) assert.deepEqual(inline.command.action, { kind: "schedule-show", jsonInput: packet });
  if (stdin.ok)
    assert.deepEqual(materializePacketStdin(stdin.command, () => packet).action, {
      kind: "schedule-show",
      jsonInput: packet,
    });
  assert.equal(parseThinCommand(["schedule", "update", "probe", "--from-file", "update.json"]).ok, false);
  assert.equal(parseThinCommand(["schedule", "show", "--from-file", "show.json", "--json-input", packet]).ok, false);
  assert.equal(parseThinCommand(["schedule", "update", "probe", "--mode", "observe"]).ok, false);
});

test("Schedule show human renderer returns the complete schedule snapshot", () => {
  assert.equal(
    renderScheduleShow({ command: "schedule-show", schedule: { scheduleId: "probe", state: "armed" } }),
    '{\n  "scheduleId": "probe",\n  "state": "armed"\n}',
  );
});

test("Schedule list human renderer shows state, next occurrence, and single-flight state", () => {
  const actor = { principal: { personId: "schedule-cli-test" }, executor: null } as const,
    armed = createScheduleV1({
      scheduleId: "armed",
      name: "Armed",
      mode: "detect",
      spec: {
        trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-08-26T13:59:00.000Z" },
        target: { kind: "agent", agentId: "codex" },
        mission: "Run the armed Schedule.",
      },
      actor,
      occurredAt: "2026-08-26T13:59:00.000Z",
    }),
    paused = createScheduleV1({
      scheduleId: "paused",
      name: "Paused",
      state: "paused",
      mode: "detect",
      spec: {
        trigger: { kind: "interval", everyMs: 60_000, anchorAt: "2026-08-26T13:59:00.000Z" },
        target: { kind: "agent", agentId: "codex" },
        mission: "Run the paused Schedule.",
      },
      actor,
      occurredAt: "2026-08-26T13:59:00.000Z",
    });
  assert.equal(
    renderScheduleList({
      schema: "command-receipt/v2",
      ok: true,
      command: "schedule-list",
      outcome: "applied",
      evidence: "schedule-list:3",
      schedules: [
        {
          ...armed,
          status: {
            ...armed.status,
            activeRun: {
              occurrenceId: "manual-active",
              kind: "manual",
              scheduledFor: "2026-08-26T13:59:00.000Z",
              claimedAt: "2026-08-26T13:59:00.000Z",
              nodeId: "local",
              claimFence: "claim-active",
              attemptIndex: 0,
            },
          },
          definitionRevision: 1,
          nextRunAt: "2026-08-26T14:00:00.000Z",
        },
        { ...paused, definitionRevision: 2, nextRunAt: null },
        {
          scheduleId: "legacy",
          state: "invalid",
          invalidReason: 'schedule is missing required field "mode".',
          definitionRevision: 3,
        },
      ],
    }),
    'armed\tarmed\t2026-08-26T14:00:00.000Z\tactive\npaused\tpaused\tnone\tidle\nlegacy\tinvalid\tschedule is missing required field "mode".',
  );
  assert.equal(
    renderScheduleList({
      schema: "command-receipt/v2",
      ok: true,
      command: "schedule-list",
      outcome: "applied",
      evidence: "schedule-list:0",
      schedules: [],
    }),
    "No schedules.",
  );
  assert.equal(renderScheduleList({ command: "schedule-list", schedules: [] }), null);
  assert.equal(
    renderScheduleList({
      schema: "command-receipt/v2",
      ok: true,
      command: "schedule-list",
      outcome: "applied",
      evidence: "schedule-list:0",
      schedules: {},
    }),
    null,
  );
});
