// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  createScheduleV1,
  nextScheduleOccurrence,
  validateScheduleV1,
  type ScheduleV1,
} from "../src/domain/schedule.ts";
import { judgeScheduleOrphanReap, scheduleOrphanReapPolicy } from "../src/domain/schedule-orphan-reap-policy.ts";

const actor = { principal: { personId: "person-schedule" }, executor: null } as const;

test("Schedule interval occurrences keep the creation anchor without fixed-delay drift", () => {
  const trigger = { kind: "interval" as const, everyMs: 60_000, anchorAt: "2026-08-26T10:00:00.000Z" };
  assert.equal(nextScheduleOccurrence(trigger, trigger.anchorAt), "2026-08-26T10:01:00.000Z");
  assert.equal(nextScheduleOccurrence(trigger, "2026-08-26T10:05:30.000Z"), "2026-08-26T10:06:00.000Z");
});

test("Schedule cron occurrences preserve daily wall-clock time in the declared timezone", () => {
  const trigger = { kind: "cron" as const, expression: "30 2 * * *", timezone: "Asia/Taipei" };
  assert.equal(nextScheduleOccurrence(trigger, "2026-08-26T18:29:00.000Z"), "2026-08-26T18:30:00.000Z");
  assert.equal(nextScheduleOccurrence(trigger, "2026-08-26T18:30:00.000Z"), "2026-08-27T18:30:00.000Z");
});

test("Schedule validates cron, mode, squad placeholders, and UTC instants", () => {
  const schedule = fixtureSchedule();
  assert.notDeepEqual(
    validateScheduleV1({
      ...schedule,
      spec: {
        ...schedule.spec,
        trigger: { kind: "cron", expression: "not cron", timezone: "Asia/Taipei" },
      },
    }),
    [],
  );
  assert.deepEqual(
    validateScheduleV1({
      ...schedule,
      spec: {
        ...schedule.spec,
        target: { kind: "squad", squadId: "squad-heartbeat" },
      },
    }),
    [],
  );
  assert.notDeepEqual(validateScheduleV1({ ...schedule, mode: "observe" }), []);
  assert.notDeepEqual(validateScheduleV1({ ...schedule, createdAt: "2026-08-26T18:00:00+08:00" }), []);
});

test("Schedule creation trims authored text and starts with an empty projected run view", () => {
  const schedule = createScheduleV1({
    scheduleId: "schedule-heartbeat",
    name: "  Repository heartbeat  ",
    mode: "detect",
    spec: {
      trigger: { kind: "interval", everyMs: 1_800_000, anchorAt: "2026-08-26T10:00:00.000Z" },
      target: { kind: "agent", agentId: "codex" },
      mission: "  Check repository health.  ",
    },
    actor,
    occurredAt: "2026-08-26T10:00:00.000Z",
  });
  assert.equal(schedule.name, "Repository heartbeat");
  assert.equal(schedule.spec.mission, "Check repository health.");
  assert.deepEqual(schedule.status, {
    automaticEvaluatedThrough: "2026-08-26T10:00:00.000Z",
    activeRun: null,
    lastRun: null,
    missedCount: 0,
    lastMissedAt: null,
    lastMissedReason: null,
  });
});

test("Schedule writable roots are read-side tolerated on remediate schedules only", () => {
  // The write path that produced spec.writableRoots is retired; recorded events still replay
  // into projections that re-validate strictly, so the recorded shape must stay acceptable.
  const legacy = {
    ...fixtureSchedule(),
    mode: "remediate" as const,
    spec: {
      ...fixtureSchedule().spec,
      writableRoots: ["tmp/harness-backup", ".harness/restore-drills"],
    },
  };
  for (const root of [".git", "tmp/.GiT/HEAD", "tmp/../outside"])
    assert.notDeepEqual(validateScheduleV1({ ...legacy, spec: { ...legacy.spec, writableRoots: [root] } }), [], root);
  for (const root of ["tmp/.github", "tmp/foo.git", "tmp/git~1", "tmp/.g\u200cit"])
    assert.deepEqual(validateScheduleV1({ ...legacy, spec: { ...legacy.spec, writableRoots: [root] } }), [], root);
  assert.deepEqual(validateScheduleV1(legacy), []);
  assert.notDeepEqual(validateScheduleV1({ ...legacy, mode: "detect" }), []);
  assert.notDeepEqual(
    validateScheduleV1({
      ...legacy,
      spec: { ...legacy.spec, writableRoots: ["../escape", "tmp/harness-backup"] },
    }),
    [],
  );
  assert.notDeepEqual(
    validateScheduleV1({
      ...legacy,
      spec: { ...legacy.spec, writableRoots: ["tmp//harness-backup", "tmp/harness-backup"] },
    }),
    [],
  );
});

test("Schedule builtin targets carry a builtin id and bounded retention params", () => {
  const builtin = createScheduleV1({
    scheduleId: "builtin-ledger-backup",
    name: "Ledger backup",
    mode: "detect",
    spec: {
      trigger: { kind: "cron", expression: "17 3 * * *", timezone: "UTC" },
      target: { kind: "builtin", builtinId: "ledger-backup", params: { keepDays: 3, keepMonthly: true } },
      mission: "System ledger backup.",
    },
    actor,
    occurredAt: "2026-09-19T00:00:00.000Z",
  });
  assert.deepEqual(validateScheduleV1(builtin), []);
  assert.deepEqual(
    validateScheduleV1({
      ...builtin,
      spec: {
        ...builtin.spec,
        target: { kind: "builtin", builtinId: "ledger-backup" },
      },
    }),
    [],
  );
  for (const params of [{ keepDays: 0 }, { keepDays: 3.5 }, { keepDays: 3, keepMonthly: "yes" }, { other: 1 }])
    assert.notDeepEqual(
      validateScheduleV1({
        ...builtin,
        spec: { ...builtin.spec, target: { kind: "builtin", builtinId: "ledger-backup", params } },
      }),
      [],
      JSON.stringify(params),
    );
  assert.notDeepEqual(
    validateScheduleV1({
      ...builtin,
      spec: { ...builtin.spec, target: { kind: "builtin", builtinId: "", params: {} } },
    }),
    [],
  );
});

test("an unconfigured system preset is valid only while paused", () => {
  const schedule = createScheduleV1({
    scheduleId: "builtin-nightly-reckoning",
    name: "Nightly reckoning",
    state: "paused",
    mode: "detect",
    systemPresetId: "nightly-reckoning",
    spec: {
      trigger: { kind: "cron", expression: "30 23 * * *", timezone: "UTC" },
      target: { kind: "agent-unconfigured" },
      mission: "Review recent friction.",
    },
    actor,
    occurredAt: "2026-08-26T10:00:00.000Z",
  });
  assert.deepEqual(validateScheduleV1(schedule), []);
  assert.notDeepEqual(validateScheduleV1({ ...schedule, state: "armed" }), []);
});

function fixtureSchedule(): ScheduleV1 {
  return createScheduleV1({
    scheduleId: "schedule-heartbeat",
    name: "Repository heartbeat",
    mode: "detect",
    spec: {
      trigger: { kind: "interval", everyMs: 1_800_000, anchorAt: "2026-08-26T10:00:00.000Z" },
      target: { kind: "agent", agentId: "codex" },
      mission: "Check repository health.",
    },
    actor,
    occurredAt: "2026-08-26T10:00:00.000Z",
  });
}

test("Schedule rejects retired CI observation state", () => {
  const base = fixtureSchedule();
  assert.deepEqual(validateScheduleV1(base), []);
  assert.notDeepEqual(
    validateScheduleV1({ ...base, status: { ...base.status, ciObserve: { workflow: "rewrite-ci" } } }),
    [],
  );
});

test("new schedule inputs reject retired pins and historical projection removes them", async () => {
  const { projectScheduleHistory } = await import("../src/domain/schedule.ts"),
    schedule = fixtureSchedule(),
    pinned = {
      ...schedule,
      spec: {
        ...schedule.spec,
        target: { ...schedule.spec.target, runtimeInstanceId: "disabled-old-instance", model: "old-model" },
      },
    };
  assert.ok(validateScheduleV1(pinned).length > 0);
  assert.deepEqual(projectScheduleHistory(pinned), schedule);
  const { status: _oldStatus, ...pinnedDefinition } = pinned;
  const { status: _status, ...definition } = schedule;
  assert.deepEqual(projectScheduleHistory(pinnedDefinition), definition);
  assert.deepEqual(validateScheduleV1(projectScheduleHistory(pinned)), []);
});

test("judgeScheduleOrphanReap protects online nodes and reaps offline/unlinked claims after policy grace windows", () => {
  const { offlineNodeGraceMs, unlinkedClaimGraceMs } = scheduleOrphanReapPolicy.defaultValue,
    claimedAt = "2026-12-06T18:00:00.000Z",
    lastObservedAt = "2026-12-06T18:05:00.000Z",
    linkedRemote = {
      occurrenceId: "occurrence_1",
      kind: "scheduled" as const,
      scheduledFor: claimedAt,
      claimedAt,
      nodeId: "edge-offline-1",
      claimFence: "claim_fence_1",
      attemptIndex: 0,
      dispatchId: "dispatch_1",
      runtimeSessionId: "runtime_1",
    },
    unlinkedRemote = {
      occurrenceId: "occurrence_2",
      kind: "scheduled" as const,
      scheduledFor: claimedAt,
      claimedAt,
      nodeId: "edge-offline-1",
      claimFence: "claim_fence_2",
      attemptIndex: 0,
    },
    unlinkedLocal = { ...unlinkedRemote, nodeId: "local", claimFence: "claim_fence_3" },
    linkedLocal = { ...linkedRemote, nodeId: "local", claimFence: "claim_fence_4" };

  // Negative controls: online remote node, unknown liveness, and linked local run are never reaped.
  assert.deepEqual(
    judgeScheduleOrphanReap({
      active: linkedRemote,
      observedAt: new Date(Date.parse(lastObservedAt) + offlineNodeGraceMs * 4).toISOString(),
      activeNodeOnline: true,
      lastObservedAt,
    }),
    { decision: "keep" },
  );
  assert.deepEqual(
    judgeScheduleOrphanReap({
      active: linkedRemote,
      observedAt: new Date(Date.parse(lastObservedAt) + offlineNodeGraceMs * 4).toISOString(),
      activeNodeOnline: undefined,
      lastObservedAt,
    }),
    { decision: "keep" },
  );
  assert.deepEqual(
    judgeScheduleOrphanReap({
      active: unlinkedRemote,
      observedAt: new Date(Date.parse(claimedAt) + unlinkedClaimGraceMs * 4).toISOString(),
      activeNodeOnline: true,
    }),
    { decision: "keep" },
  );
  assert.deepEqual(
    judgeScheduleOrphanReap({
      active: linkedLocal,
      observedAt: new Date(Date.parse(lastObservedAt) + offlineNodeGraceMs * 4).toISOString(),
      activeNodeOnline: true,
      lastObservedAt,
      runtimeSettlement: { outcome: "succeeded", reason: null },
    }),
    { decision: "keep" },
  );
  // Negative controls: settled runtime on online or unknown-liveness remote node is never auto-reaped.
  assert.deepEqual(
    judgeScheduleOrphanReap({
      active: linkedRemote,
      observedAt: new Date(Date.parse(lastObservedAt) + 1_000).toISOString(),
      activeNodeOnline: true,
      lastObservedAt,
      runtimeSettlement: { outcome: "succeeded", reason: "Completed." },
    }),
    { decision: "keep" },
  );
  assert.deepEqual(
    judgeScheduleOrphanReap({
      active: linkedRemote,
      observedAt: new Date(Date.parse(lastObservedAt) + 1_000).toISOString(),
      activeNodeOnline: undefined,
      lastObservedAt,
      runtimeSettlement: { outcome: "succeeded", reason: null },
    }),
    { decision: "keep" },
  );

  // Positive controls: settled runtime on an offline remote node is reaped immediately before offlineNodeGraceMs.
  const reapedSettledWithReason = judgeScheduleOrphanReap({
    active: linkedRemote,
    observedAt: new Date(Date.parse(lastObservedAt) + 1_000).toISOString(),
    activeNodeOnline: false,
    lastObservedAt,
    runtimeSettlement: { outcome: "succeeded", reason: "Completed before disconnect." },
  });
  assert.equal(reapedSettledWithReason.decision, "reap");
  if (reapedSettledWithReason.decision === "reap") {
    assert.equal(reapedSettledWithReason.reason, "settled_remote_runtime");
    assert.equal(reapedSettledWithReason.idempotencyKey, "orphan-reap:claim_fence_1");
    assert.match(reapedSettledWithReason.detail, /edge-offline-1/u);
    assert.match(reapedSettledWithReason.detail, /runtime_1/u);
    assert.match(reapedSettledWithReason.detail, /succeeded/u);
    assert.match(reapedSettledWithReason.detail, /Completed before disconnect\./u);
  }
  const reapedSettledWithoutReason = judgeScheduleOrphanReap({
    active: linkedRemote,
    observedAt: new Date(Date.parse(lastObservedAt) + 1_000).toISOString(),
    activeNodeOnline: false,
    lastObservedAt,
    runtimeSettlement: { outcome: "succeeded", reason: null },
  });
  assert.equal(reapedSettledWithoutReason.decision, "reap");
  if (reapedSettledWithoutReason.decision === "reap") {
    assert.equal(reapedSettledWithoutReason.reason, "settled_remote_runtime");
    assert.equal(reapedSettledWithoutReason.idempotencyKey, "orphan-reap:claim_fence_1");
    assert.match(reapedSettledWithoutReason.detail, /edge-offline-1/u);
    assert.match(reapedSettledWithoutReason.detail, /runtime_1/u);
    assert.match(reapedSettledWithoutReason.detail, /succeeded/u);
    assert.doesNotMatch(reapedSettledWithoutReason.detail, /\b(?:null|undefined)\b/u);
  }

  // Offline remote linked run: wait before grace expiry, reap at/after expiry.
  const linkedDeadline = Date.parse(lastObservedAt) + offlineNodeGraceMs;
  assert.deepEqual(
    judgeScheduleOrphanReap({
      active: linkedRemote,
      observedAt: new Date(linkedDeadline - 1).toISOString(),
      activeNodeOnline: false,
      lastObservedAt,
    }),
    { decision: "wait", wakeAtMs: linkedDeadline },
  );
  const reapedLinked = judgeScheduleOrphanReap({
    active: linkedRemote,
    observedAt: new Date(linkedDeadline).toISOString(),
    activeNodeOnline: false,
    lastObservedAt,
  });
  assert.equal(reapedLinked.decision, "reap");
  if (reapedLinked.decision === "reap") {
    assert.equal(reapedLinked.reason, "offline_node");
    assert.equal(reapedLinked.idempotencyKey, "orphan-reap:claim_fence_1");
    assert.match(reapedLinked.detail, /edge-offline-1/u);
  }

  // Unlinked claim on offline remote node and local unlinked claim follow unlinkedClaimGraceMs.
  const unlinkedDeadline = Date.parse(claimedAt) + unlinkedClaimGraceMs;
  assert.deepEqual(
    judgeScheduleOrphanReap({
      active: unlinkedRemote,
      observedAt: new Date(unlinkedDeadline - 1).toISOString(),
      activeNodeOnline: false,
    }),
    { decision: "wait", wakeAtMs: unlinkedDeadline },
  );
  const reapedUnlinkedRemote = judgeScheduleOrphanReap({
    active: unlinkedRemote,
    observedAt: new Date(unlinkedDeadline).toISOString(),
    activeNodeOnline: false,
  });
  assert.equal(reapedUnlinkedRemote.decision, "reap");
  if (reapedUnlinkedRemote.decision === "reap") {
    assert.equal(reapedUnlinkedRemote.reason, "unlinked_claim_offline_node");
    assert.equal(reapedUnlinkedRemote.idempotencyKey, "orphan-reap:claim_fence_2");
  }
  const reapedUnlinkedLocal = judgeScheduleOrphanReap({
    active: unlinkedLocal,
    observedAt: new Date(unlinkedDeadline).toISOString(),
    activeNodeOnline: true,
  });
  assert.equal(reapedUnlinkedLocal.decision, "reap");
  if (reapedUnlinkedLocal.decision === "reap") {
    assert.equal(reapedUnlinkedLocal.reason, "unlinked_claim_local");
    assert.equal(reapedUnlinkedLocal.idempotencyKey, "orphan-reap:claim_fence_3");
  }
});
