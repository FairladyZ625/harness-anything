// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CanonicalEventV1, ScheduleV1 } from "@harness-anything/kernel";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import { fleetEdgeConfigPath, writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { compileScheduleRunEvent } from "@harness-anything/kernel/internal/domain/schedule-event";
import {
  daemonActionRoutes,
  daemonReadRoutes,
  validateDaemonRpcCall,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { daemonGuiReadSchemas } from "../src/daemon-host/protocol/daemon-protocol-schema-registry.ts";
import {
  DAEMON_SCHEDULES_LIST_SCHEMA,
  DAEMON_SCHEDULE_RUNS_SCHEMA,
  DAEMON_USE_CASE_PROJECTION_SCHEMA,
} from "../src/daemon-host/protocol/daemon-protocol-schema-ids.ts";
import { validateDaemonUseCaseProjection } from "../src/daemon-host/protocol/daemon-protocol-use-case-projection.ts";
import { createRepoCellApi } from "../src/daemon-host/repo-cell-api.ts";
import { dispatchRead } from "../src/daemon-host/repo-cell-command.ts";
import { requiredCellText } from "../src/daemon-host/repo-cell-settlement.ts";
import type { RepoCellApiContext } from "../src/daemon-host/repo-cell-types.ts";
import {
  SCHEDULE_MIN_EVERY_MS,
  formatScheduleDuration,
  parseScheduleDuration,
  scheduleDurationUnitMs,
  scheduleDurationUnits,
} from "../src/daemon-host/protocol/daemon-protocol-vocabulary.ts";
import { deriveUseCaseProjectionInputs } from "@harness-anything/kernel";
import {
  deriveScheduleExecutionAvailability,
  readSchedulesGui,
  type SchedulesGuiReadContext,
} from "../src/daemon-host/schedules-gui-read.ts";
import {
  serializeSchedulesList,
  validateSchedulesList,
  type ScheduleGuiRowDto,
  type SchedulesListResult,
} from "../src/daemon-host/protocol/schedules-contract.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
const now = "2026-08-27T08:00:00.000Z";
const actor = { principal: { personId: "schedule-gui" }, executor: null } as const;

const armedSchedule = createScheduleV1({
  scheduleId: "heartbeat-probe",
  name: "Heartbeat probe",
  mode: "detect",
  spec: {
    trigger: { kind: "interval", everyMs: 1_800_000, anchorAt: "2026-08-27T07:00:00.000Z" },
    target: { kind: "agent", agentId: "probe-agent", fast: true },
    mission: "Scan the previous day of pull requests.",
  },
  actor,
  occurredAt: "2026-08-27T07:00:00.000Z",
});
const probeAgent = {
  schema: "agent-declaration/v1",
  id: "probe-agent",
  name: "Probe Agent",
  instructions: "Inspect scheduled work.",
  runtimes: [{ type: "codex" }],
};

function guiContext(overrides: Partial<SchedulesGuiReadContext> = {}): SchedulesGuiReadContext {
  return {
    mode: "local",
    rootDir: "/tmp/schedule-gui-unused",
    now: () => now,
    input: { repoId: "schedule-gui" },
    projection: {
      readRuntimeSession: () => null,
      readRuntimeDispatch: () => null,
      listEntities: (kind) =>
        kind === "schedule"
          ? [{ id: armedSchedule.scheduleId, value: armedSchedule, workspaceRevision: 3 }]
          : kind === "agent"
            ? [{ id: probeAgent.id, value: probeAgent, workspaceRevision: 2 }]
            : [],
      readTaskStatuses: () => ({ status: "ready", watermark: 9, sourceRevision: 9 }),
      readScheduleEvents: () => ({ status: "ready", events: [], watermark: 0, sourceRevision: 0 }),
    },
    ...overrides,
  };
}

test("the schedule plane is served by the schedule-plane use-case projection, payload-closed", () => {
  // The per-store `repo.schedules.list` read is gone; the plane now arrives as a named projection.
  assert.equal(
    daemonReadRoutes.some(({ method }) => method === "repo.schedules.list"),
    false,
    "repo.schedules.list must no longer be a read method",
  );
  const facet = daemonReadRoutes.find(({ method }) => method === "repo.projection.read");
  assert.ok(facet, "repo.projection.read must be registered");
  assert.deepEqual(
    validateDaemonRpcCall({
      method: "repo.projection.read",
      params: { repo: { repoId: "schedule-gui" }, payload: { name: "schedule-plane" } },
    }),
    [],
  );
  // schedule-plane admits no selector at all, so a scheduleId is rejected at the one boundary.
  assert.notDeepEqual(
    validateDaemonRpcCall({
      method: "repo.projection.read",
      params: { repo: { repoId: "schedule-gui" }, payload: { name: "schedule-plane", scheduleId: "heartbeat-probe" } },
    }),
    [],
  );
});

test("the schedule run history projection keeps a closed occurrence query", () => {
  assert.equal(
    daemonReadRoutes.some(({ method }) => method === "repo.schedules.runs"),
    false,
    "repo.schedules.runs must no longer be a read method",
  );
  assert.deepEqual(
    validateDaemonRpcCall({
      method: "repo.projection.read",
      params: {
        repo: { repoId: "schedule-gui" },
        payload: { name: "schedule-run-history", scheduleId: "heartbeat-probe", limit: 25 },
      },
    }),
    [],
  );
  assert.notDeepEqual(
    validateDaemonRpcCall({
      method: "repo.projection.read",
      params: {
        repo: { repoId: "schedule-gui" },
        payload: { name: "schedule-run-history", scheduleId: "heartbeat-probe", limit: 25, includeSecrets: true },
      },
    }),
    [],
  );
  // A run history read without its schedule id is rejected rather than silently listing nothing.
  assert.notDeepEqual(
    validateDaemonRpcCall({
      method: "repo.projection.read",
      params: { repo: { repoId: "schedule-gui" }, payload: { name: "schedule-run-history" } },
    }),
    [],
  );
  // A facet that belongs to another projection is rejected at the same boundary.
  assert.notDeepEqual(
    validateDaemonRpcCall({
      method: "repo.projection.read",
      params: { repo: { repoId: "schedule-gui" }, payload: { name: "schedule-plane", facet: "groups" } },
    }),
    [],
  );
});

test("a builtin schedule row exposes its effective retention and a protected delete facet", () => {
  const builtin = createScheduleV1({
    scheduleId: "builtin-ledger-backup",
    name: "Ledger backup",
    mode: "detect",
    systemPresetId: "ledger-backup",
    spec: {
      trigger: { kind: "cron", expression: "17 3 * * *", timezone: "UTC" },
      target: { kind: "builtin", builtinId: "ledger-backup" },
      mission: "System ledger backup.",
    },
    actor,
    occurredAt: "2026-08-27T07:00:00.000Z",
  });
  const result = readSchedulesGui(
    guiContext({
      projection: {
        readRuntimeSession: () => null,
        readRuntimeDispatch: () => null,
        ...guiContext().projection,
        listEntities: (kind) =>
          kind === "schedule"
            ? [
                { id: armedSchedule.scheduleId, value: armedSchedule, workspaceRevision: 3 },
                { id: builtin.scheduleId, value: builtin, workspaceRevision: 1 },
              ]
            : kind === "agent"
              ? [{ id: probeAgent.id, value: probeAgent, workspaceRevision: 2 }]
              : [],
      },
    }),
  );
  assert.deepEqual(validateSchedulesList(result), []);
  const row = result.schedules.find(({ scheduleId }) => scheduleId === builtin.scheduleId) as ScheduleGuiRowDto;
  assert.deepEqual(row.target, { kind: "builtin", builtinId: "ledger-backup", keepDays: 3, keepMonthly: true });
  assert.equal(row.actions.edit.available, true);
  assert.equal(row.actions.enable.available, false);
  assert.equal(row.actions.enable.code, "no_changes");
  assert.equal(row.actions.runNow.available, true);
  assert.deepEqual(row.actions.delete, {
    available: false,
    code: "schedule_builtin_protected",
    nextAction: "schedule_builtin_protected",
  });
  // The joined wire shape stays closed around the builtin target: a bad retention value or an
  // extra field must fail validation instead of reaching the renderer.
  for (const mutate of [
    (target: ScheduleGuiRowDto["target"]) => ({ ...target, keepDays: 0 }),
    (target: ScheduleGuiRowDto["target"]) => ({ ...target, keepMonthly: "yes" }),
    (target: ScheduleGuiRowDto["target"]) => ({ ...target, params: {} }),
  ])
    assert.notDeepEqual(
      validateSchedulesList({
        ...result,
        schedules: result.schedules.map((candidate) =>
          candidate.scheduleId === builtin.scheduleId ? { ...candidate, target: mutate(row.target) } : candidate,
        ),
      }),
      [],
    );
});

test("the six schedule GUI actions reuse the canonical action kinds", () => {
  const methods = daemonActionRoutes
    .filter(({ method }) => method.startsWith("repo.schedule."))
    .map(({ method, actionKind }) => ({ method, actionKind }));
  assert.deepEqual(methods, [
    { method: "repo.schedule.create", actionKind: "schedule-create" },
    { method: "repo.schedule.update", actionKind: "schedule-update" },
    { method: "repo.schedule.delete", actionKind: "schedule-delete" },
    { method: "repo.schedule.enable", actionKind: "schedule-enable" },
    { method: "repo.schedule.disable", actionKind: "schedule-disable" },
    { method: "repo.schedule.runNow", actionKind: "schedule-run-now" },
  ]);
  const validate = (method: string, payload: Record<string, unknown>) =>
    validateDaemonRpcCall({ method, params: { repo: { repoId: "schedule-gui" }, payload } });
  for (const method of ["repo.schedule.enable", "repo.schedule.disable", "repo.schedule.runNow"]) {
    assert.deepEqual(validate(method, { scheduleId: "heartbeat-probe", idempotencyKey: "retry-1" }), []);
    assert.notDeepEqual(validate(method, { scheduleId: "heartbeat-probe" }), []);
    assert.notDeepEqual(validate(method, { scheduleId: "heartbeat-probe", idempotencyKey: 7 }), []);
    assert.notDeepEqual(validate(method, { scheduleId: "heartbeat-probe", idempotencyKey: "k", extra: true }), []);
  }
  const definition = {
    scheduleId: "heartbeat-probe",
    name: "Heartbeat probe",
    mode: "detect",
    everyMs: 300_000,
    agentId: "probe-agent",
    mission: "Run the probe.",
    fast: true,
    idempotencyKey: "retry-1",
  };
  assert.deepEqual(validate("repo.schedule.create", definition), []);
  assert.match(validate("repo.schedule.update", { ...definition, cwd: null })[0] ?? "", /unknown field "cwd"/u);
  assert.notDeepEqual(validate("repo.schedule.update", { ...definition, model: null }), []);
  assert.notDeepEqual(validate("repo.schedule.create", { ...definition, runtimeInstanceId: "retired" }), []);
  assert.deepEqual(
    validate("repo.schedule.delete", {
      scheduleId: "heartbeat-probe",
      reason: "retired",
      idempotencyKey: "retry-1",
    }),
    [],
  );
  const { mission: _mission, ...missingMission } = definition;
  assert.notDeepEqual(validate("repo.schedule.create", missingMission), []);
  assert.notDeepEqual(validate("repo.schedule.delete", { scheduleId: "heartbeat-probe" }), []);
});

test("the schedules list validator locks the joined wire shape", () => {
  const result = readSchedulesGui(guiContext());
  assert.deepEqual(validateSchedulesList(result), []);
  assert.deepEqual(validateDaemonUseCaseProjection(schedulePlaneEnvelope(result)), []);
  assert.equal(serializeSchedulesList(result), `${JSON.stringify(result)}\n`);
  const row = result.schedules[0] as ScheduleGuiRowDto;
  assert.equal(row.scheduleId, "heartbeat-probe");
  assert.equal(row.state, "armed");
  assert.equal(row.definitionResidency, "ledger");
  assert.equal(row.definitionRevision, 3);
  assert.deepEqual(row.trigger, {
    kind: "interval",
    everyMs: 1_800_000,
    expression: null,
    timezone: null,
    summary: "every 30m",
  });
  assert.equal(row.executionAvailability, "local");
  assert.equal(row.target.kind === "agent" && row.target.fast, true);
  // A schedule with no run history still carries a (empty) daemon-side health rollup —
  // the renderer has no "pending projection" state left to render.
  assert.deepEqual(row.health, { recent: [], bucket: "clean", failedCount: 0, lastFailureDetail: null });
  assert.deepEqual(row.claim, { nodeId: null, claimFence: null });
  assert.equal(row.nextRunAt, "2026-08-27T08:30:00.000Z");
  assert.equal(row.actions.runNow.available, true);
  assert.equal(row.actions.edit.available, true);
  assert.equal(row.actions.delete.available, true);
  assert.equal(row.actions.enable.available, false);
  assert.equal(row.actions.enable.code, "no_changes");
  assert.equal(result.actions.create.available, true);
  assert.deepEqual(result.options, {
    agents: [{ agentId: "probe-agent", name: "Probe Agent", runtimes: [{ type: "codex" }] }],
    instances: [],
  });
  assert.equal(row.watermarkParent, undefined);
  for (const mutation of [
    (value: SchedulesListResult) => ({ ...value, repoMode: "fleet" }),
    (value: SchedulesListResult) => ({ ...value, schedules: "many" }),
    (value: SchedulesListResult) => ({ ...value, assignmentResolution: "roster" }),
    (value: SchedulesListResult) => ({ ...value, apiKey: "secret" }),
  ])
    assert.notDeepEqual(validateSchedulesList(mutation(result)), []);
  const rowMutations = [
    (row: ScheduleGuiRowDto) => ({ ...row, state: "running" }),
    (row: ScheduleGuiRowDto) => ({ ...row, executionAvailability: "remote" }),
    (row: ScheduleGuiRowDto) => ({ ...row, claim: { nodeId: null, assignmentId: null } }),
    (row: ScheduleGuiRowDto) => ({ ...row, nextRunAt: "tomorrow" }),
    (row: ScheduleGuiRowDto) => ({ ...row, target: { ...row.target, extra: 1 } }),
    (row: ScheduleGuiRowDto) => ({
      ...row,
      actions: { ...row.actions, runNow: { available: false, code: null, nextAction: null } },
    }),
    (row: ScheduleGuiRowDto) => ({ ...row, missed: { ...row.missed, lastMissedReason: "vibes" } }),
    (row: ScheduleGuiRowDto) => ({ ...row, health: { ...row.health, bucket: "iffy" } }),
    (row: ScheduleGuiRowDto) => ({ ...row, health: { ...row.health, recent: ["vibes"] } }),
    (row: ScheduleGuiRowDto) => ({ ...row, activeRun: { occurrenceId: "x" } }),
  ];
  for (const mutate of rowMutations)
    assert.notDeepEqual(
      validateSchedulesList({ ...result, schedules: [mutate(row)] }),
      [],
      `mutation ${mutate.toString()} must be rejected`,
    );
});

test("rows with a claimed-but-unlinked activeRun and a detail-less lastRun pass the wire contract", async (t) => {
  const claimed = {
    ...armedSchedule,
    status: {
      ...armedSchedule.status,
      activeRun: {
        occurrenceId: "occurrence_active",
        kind: "scheduled" as const,
        scheduledFor: now,
        claimedAt: now,
        nodeId: "edge-one",
        claimFence: "claim_fence",
        attemptIndex: 0,
      },
      lastRun: {
        occurrenceId: "occurrence_last",
        scheduledFor: "2026-08-27T07:00:00.000Z",
        endedAt: "2026-08-27T07:01:00.000Z",
        outcome: "succeeded" as const,
        nodeId: "local",
        claimFence: "claim_fence",
        attemptIndex: 0,
      },
    },
  };
  const result = readSchedulesGui(
    guiContext({
      projection: {
        readRuntimeSession: () => null,
        readRuntimeDispatch: () => null,
        listEntities: (kind) => (kind === "schedule" ? [{ value: claimed, workspaceRevision: 2 }] : []),
        readTaskStatuses: guiContext().projection.readTaskStatuses,
        readScheduleEvents: guiContext().projection.readScheduleEvents,
      },
    }),
  );
  // The join always emits the three link fields as null until a run is dispatched,
  // linked, or settles with a detail — that shape must validate, or every real GUI
  // read (which parses through this contract) would fail once a schedule has run.
  assert.deepEqual(validateSchedulesList(result), []);
  assert.deepEqual(validateDaemonUseCaseProjection(schedulePlaneEnvelope(result)), []);
  assert.equal(result.schedules[0]!.activeRun!.dispatchId, null);
  assert.equal(result.schedules[0]!.activeRun!.runtimeSessionId, null);
  assert.equal(result.schedules[0]!.lastRun!.detail, null);
  const activeRun = result.schedules[0]!.activeRun as unknown as ScheduleGuiRowDto["activeRun"];
  for (const claimFence of [null, "", undefined])
    assert.notDeepEqual(
      validateSchedulesList({
        ...result,
        schedules: [{ ...result.schedules[0]!, activeRun: { ...activeRun!, claimFence } }],
      }),
      [],
      "an actual occurrence must retain its non-empty claim fence",
    );
  assert.notDeepEqual(
    validateSchedulesList({
      ...result,
      schedules: [{ ...result.schedules[0]!, activeRun: { ...activeRun!, dispatchId: "" } }],
    }),
    [],
    "a blank dispatchId must stay invalid",
  );

  await t.test("the schedule plane scopes rows by creator, origin node, and current run node", async () => {
    const context = guiContext();
    const creator = actor.principal.personId;
    let schedule: ScheduleV1 = claimed;
    const cell = createRepoCellApi({
      ...context,
      extracted: {},
      state: "attached",
      dispatchRead,
      requiredCellText,
      cellCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      projection: {
        ...context.projection,
        listEntities: (kind: string, withAttribution = false) =>
          kind === "schedule"
            ? [
                {
                  id: schedule.scheduleId,
                  value: schedule,
                  workspaceRevision: 2,
                  ...(withAttribution ? { createdByPersonId: creator, originNodeId: "edge-origin" } : {}),
                },
              ]
            : context.projection.listEntities(kind),
      },
    } as unknown as RepoCellApiContext);
    const scheduleIds = async (scope: { scopePersonId?: string; filterNodeId?: string }) => {
      const envelope = await cell.read("repo.projection.read", { name: "schedule-plane", ...scope });
      assert.deepEqual(validateDaemonUseCaseProjection(envelope), []);
      return (envelope.projection as SchedulesListResult).schedules.map(({ scheduleId }) => scheduleId);
    };
    const scopedCreator = { scopePersonId: creator };
    const ids = [claimed.scheduleId];
    assert.deepEqual(await scheduleIds(scopedCreator), ids);
    assert.deepEqual(await scheduleIds({ filterNodeId: "edge-origin" }), ids);
    assert.deepEqual(await scheduleIds({ ...scopedCreator, filterNodeId: "edge-one" }), ids);
    assert.deepEqual(await scheduleIds({ scopePersonId: "person-other", filterNodeId: "edge-one" }), []);
    assert.deepEqual(await scheduleIds({ filterNodeId: "local" }), []);

    schedule = { ...claimed, status: { ...claimed.status, activeRun: null } };
    assert.deepEqual(await scheduleIds({ ...scopedCreator, filterNodeId: "local" }), ids);
    assert.deepEqual(await scheduleIds({ filterNodeId: "edge-one" }), []);
  });
});

test("malformed definitions degrade to invalid rows while trigger DTO variants remain closed", () => {
  const malformed = {
    ...armedSchedule,
    spec: {
      ...armedSchedule.spec,
      trigger: { kind: "interval", everyMs: 30_000, anchorAt: "2026-08-27T07:00:00.000Z" },
    },
  };
  const degraded = readSchedulesGui(
      guiContext({
        projection: {
          readRuntimeSession: () => null,
          readRuntimeDispatch: () => null,
          listEntities: (kind) => (kind === "schedule" ? [{ value: malformed, workspaceRevision: 1 }] : []),
          readTaskStatuses: guiContext().projection.readTaskStatuses,
          readScheduleEvents: guiContext().projection.readScheduleEvents,
        },
      }),
    ),
    invalid = degraded.schedules[0];
  assert.equal(invalid?.state, "invalid");
  if (invalid?.state === "invalid") assert.match(invalid.invalidReason, /everyMs.*at least 60000/u);
  assert.deepEqual(validateSchedulesList(degraded), []);
  const result = readSchedulesGui(guiContext());
  assert.notDeepEqual(
    validateSchedulesList({
      ...result,
      schedules: [
        {
          ...result.schedules[0]!,
          trigger: { kind: "cron", expression: "* * * * *", timezone: null, summary: "* * * * *" },
        },
      ],
    }),
    [],
    "a cron trigger DTO without its required timezone must stay invalid on the wire",
  );
});

test("invalid Agent options and schedules with unavailable Agent targets degrade row by row", () => {
  const invalidAgent = { ...probeAgent, id: "broken-agent", name: "Broken Agent", runtimes: [{ type: "NOT VALID" }] },
    invalidTarget = {
      ...armedSchedule,
      scheduleId: "invalid-target",
      name: "Invalid target",
      spec: {
        ...armedSchedule.spec,
        target: { ...armedSchedule.spec.target, agentId: "broken-agent" },
      },
    },
    missingTarget = {
      ...armedSchedule,
      scheduleId: "missing-target",
      name: "Missing target",
      spec: {
        ...armedSchedule.spec,
        target: { ...armedSchedule.spec.target, agentId: "ghost-agent" },
      },
    },
    result = readSchedulesGui(
      guiContext({
        projection: {
          readRuntimeSession: () => null,
          readRuntimeDispatch: () => null,
          listEntities: (kind) =>
            kind === "schedule"
              ? [armedSchedule, invalidTarget, missingTarget].map((value, index) => ({
                  id: value.scheduleId,
                  value,
                  workspaceRevision: index + 1,
                }))
              : kind === "agent"
                ? [
                    { id: probeAgent.id, value: probeAgent, workspaceRevision: 1 },
                    { id: invalidAgent.id, value: invalidAgent, workspaceRevision: 2 },
                  ]
                : [],
          readTaskStatuses: guiContext().projection.readTaskStatuses,
          readScheduleEvents: guiContext().projection.readScheduleEvents,
        },
      }),
    );

  assert.equal(result.options.agents.length, 2);
  assert.deepEqual(result.options.agents[0], {
    agentId: "broken-agent",
    state: "invalid",
    error: {
      code: "invalid_entity_contract",
      hint: (result.options.agents[0] as { readonly error: { readonly hint: string } }).error.hint,
    },
  });
  assert.match((result.options.agents[0] as { readonly error: { readonly hint: string } }).error.hint, /runtimes/u);
  assert.deepEqual(result.options.agents[1], {
    agentId: "probe-agent",
    name: "Probe Agent",
    runtimes: [{ type: "codex" }],
  });
  const healthy = result.schedules.find((row) => row.scheduleId === "heartbeat-probe")!,
    invalid = result.schedules.find((row) => row.scheduleId === "invalid-target")!,
    missing = result.schedules.find((row) => row.scheduleId === "missing-target")!;
  assert.equal(Object.hasOwn(healthy, "targetState"), false);
  assert.equal(invalid.state, "armed");
  assert.equal((invalid as ScheduleGuiRowDto).targetState, "invalid");
  assert.equal((invalid as ScheduleGuiRowDto).targetError?.code, "invalid_entity_contract");
  assert.equal((invalid as ScheduleGuiRowDto).actions.runNow.available, false);
  assert.equal(missing.state, "armed");
  assert.equal((missing as ScheduleGuiRowDto).targetState, "missing");
  assert.equal((missing as ScheduleGuiRowDto).targetError?.code, "agent_not_found");
  assert.equal((missing as ScheduleGuiRowDto).actions.runNow.available, false);
  assert.deepEqual(validateSchedulesList(result), []);
});

test("availability follows occurrence node ownership, without a static assignment", () => {
  for (const mode of ["local", "remote-center", "remote-edge"] as const) {
    const viewerNodeId = mode === "remote-edge" ? "edge-one" : "local";
    for (const targetKind of ["agent", "builtin"] as const) {
      for (const activeNodeId of [null, viewerNodeId, "other-node"]) {
        const expected =
          targetKind === "builtin"
            ? mode === "remote-edge"
              ? "not-on-this-node"
              : "local"
            : activeNodeId === null || activeNodeId === viewerNodeId
              ? "local"
              : "claimed-elsewhere";
        assert.equal(deriveScheduleExecutionAvailability({ mode, viewerNodeId, targetKind, activeNodeId }), expected);
      }
    }
  }
});

test("a remote-edge read resolves viewer node without a roster", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-schedules-edge-")),
    userRoot = path.join(root, "user");
  try {
    writeFleetEdgeConfig(userRoot, "schedule-gui", {
      repoId: "schedule-gui",
      host: "127.0.0.1",
      port: 1,
      caPath: "/tmp/ca.pem",
      nodeId: "edge-one",
      credential: "credential-edge-one",
      viewRoot: path.join(root, "view"),
      quotaBytes: 1024,
    });
    const result = readSchedulesGui(guiContext({ mode: "remote-edge", rootDir: root, userRoot }));
    assert.equal(result.repoMode, "remote-edge");
    assert.equal(result.viewerNodeId, "edge-one");
    const row = result.schedules[0]!;
    assert.equal(row.executionAvailability, "local");
    assert.deepEqual(row.claim, { nodeId: null, claimFence: null });
    assert.equal(row.actions.runNow.available, true);
    assert.equal(row.actions.enable.available, false);
    assert.equal(row.actions.enable.nextAction, "no_changes");
    assert.equal(result.actions.create.available, true);
    for (const facet of [row.actions.edit, row.actions.delete, row.actions.disable])
      assert.equal(facet.available, true);
    const read = (schedule: ScheduleV1): ScheduleGuiRowDto =>
      readSchedulesGui(
        guiContext({
          mode: "remote-edge",
          rootDir: root,
          userRoot,
          projection: {
            ...guiContext().projection,
            listEntities: (kind) =>
              kind === "schedule"
                ? [{ id: schedule.scheduleId, value: schedule, workspaceRevision: 3 }]
                : guiContext().projection.listEntities(kind),
          },
        }),
      ).schedules[0] as ScheduleGuiRowDto;
    const paused = read({ ...armedSchedule, state: "paused" });
    assert.equal(paused.actions.enable.available, true);
    assert.equal(paused.actions.disable.code, "no_changes");
    assert.equal(paused.actions.runNow.code, "schedule_paused");
    assert.equal(
      read({ ...armedSchedule, systemPresetId: "ledger-backup" }).actions.delete.code,
      "schedule_builtin_protected",
    );
    const claimed = read({
      ...armedSchedule,
      status: {
        ...armedSchedule.status,
        activeRun: {
          occurrenceId: "edge-active-occurrence",
          kind: "scheduled",
          scheduledFor: now,
          claimedAt: now,
          nodeId: "other-node",
          claimFence: "edge-active-fence",
          attemptIndex: 0,
        },
      },
    });
    assert.equal(claimed.actions.delete.code, "schedule_single_flight_active");
    assert.equal(claimed.actions.runNow.code, "schedule_single_flight_active");
  } finally {
    removeTempRepository(root);
  }
});

test("a remote-center read keeps the catalog blockers instead of faking an executor", () => {
  const result = readSchedulesGui(guiContext({ mode: "remote-center" }));
  assert.equal(result.repoMode, "remote-center");
  assert.equal(result.viewerNodeId, "local");
  const row = result.schedules[0]!;
  assert.equal(row.executionAvailability, "local");
  assert.deepEqual(row.claim, { nodeId: null, claimFence: null });
  // Topology does not bypass the declared center ingress admission.
  assert.equal(row.actions.runNow.available, false);
  assert.equal(row.actions.runNow.code, "repo_mode_requires_center_ingress");
  assert.equal(row.actions.enable.code, "no_changes");
  assert.deepEqual(row.actions.disable, { available: true, code: null, nextAction: null });
});

test("remote-edge reads propagate invalid edge configuration", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-schedules-edge-failure-")),
    userRoot = path.join(root, "user");
  try {
    assert.throws(
      () => readSchedulesGui(guiContext({ mode: "remote-edge", rootDir: root, userRoot })),
      /requires fleet-edge.json/u,
    );
    const configPath = fleetEdgeConfigPath(userRoot, "schedule-gui");
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(configPath, "{");
    assert.throws(
      () => readSchedulesGui(guiContext({ mode: "remote-edge", rootDir: root, userRoot })),
      /not valid JSON/u,
    );
  } finally {
    removeTempRepository(root);
  }
});

test("paused and single-flight states produce precise run-now blockers", () => {
  const pausedSchedule = {
      ...armedSchedule,
      state: "paused" as const,
    },
    singleFlight = {
      ...armedSchedule,
      status: {
        ...armedSchedule.status,
        activeRun: {
          occurrenceId: "occurrence_single",
          kind: "scheduled" as const,
          scheduledFor: now,
          claimedAt: now,
          nodeId: "edge-two",
          claimFence: "claim_fence",
          attemptIndex: 0,
        },
      },
    };
  const paused = readSchedulesGui(
    guiContext({
      projection: {
        readRuntimeSession: () => null,
        readRuntimeDispatch: () => null,
        listEntities: (kind) => (kind === "schedule" ? [{ value: pausedSchedule, workspaceRevision: 1 }] : []),
        readTaskStatuses: guiContext().projection.readTaskStatuses,
        readScheduleEvents: guiContext().projection.readScheduleEvents,
      },
    }),
  );
  assert.equal(paused.schedules[0]!.state, "paused");
  assert.equal(paused.schedules[0]!.nextRunAt, null);
  assert.equal(paused.schedules[0]!.actions.runNow.code, "schedule_paused");
  assert.equal(paused.schedules[0]!.actions.enable.available, true);
  const claimed = readSchedulesGui(
    guiContext({
      projection: {
        readRuntimeSession: () => null,
        readRuntimeDispatch: () => null,
        listEntities: (kind) => (kind === "schedule" ? [{ value: singleFlight, workspaceRevision: 1 }] : []),
        readTaskStatuses: guiContext().projection.readTaskStatuses,
        readScheduleEvents: guiContext().projection.readScheduleEvents,
      },
    }),
  );
  assert.equal(claimed.schedules[0]!.executionAvailability, "claimed-elsewhere");
  assert.equal(claimed.schedules[0]!.actions.runNow.code, "schedule_single_flight_active");
  assert.equal(claimed.schedules[0]!.actions.runNow.nextAction, "schedule_single_flight_active");
});

test("the health rollup aggregates recent outcomes daemon-side from canonical run events", () => {
  const healthy = {
      ...armedSchedule,
      scheduleId: "rollup-clean",
      status: {
        ...armedSchedule.status,
        lastRun: {
          occurrenceId: "occurrence_ok",
          scheduledFor: "2026-08-27T06:00:00.000Z",
          endedAt: "2026-08-27T06:01:00.000Z",
          outcome: "succeeded" as const,
          nodeId: "local",
          claimFence: "claim_ok",
          attemptIndex: 0,
        },
      },
    },
    failing = {
      ...armedSchedule,
      scheduleId: "rollup-degraded",
      status: {
        ...armedSchedule.status,
        lastRun: {
          occurrenceId: "occurrence_bad",
          scheduledFor: "2026-08-27T07:30:00.000Z",
          endedAt: "2026-08-27T07:31:00.000Z",
          outcome: "failed" as const,
          nodeId: "local",
          claimFence: "claim_bad",
          attemptIndex: 1,
          detail: "cwd /missing does not exist",
        },
      },
    },
    events: readonly CanonicalEventV1[] = [
      runEventOf(1, "schedule_run_settled", healthy),
      runEventOf(2, "schedule_run_settled", failing),
    ],
    result = readSchedulesGui(
      guiContext({
        projection: {
          readRuntimeSession: () => null,
          readRuntimeDispatch: () => null,
          listEntities: (kind) =>
            kind === "schedule"
              ? [healthy, failing].map((value) => ({ id: value.scheduleId, value, workspaceRevision: 1 }))
              : kind === "agent"
                ? [{ id: probeAgent.id, value: probeAgent, workspaceRevision: 2 }]
                : [],
          readTaskStatuses: guiContext().projection.readTaskStatuses,
          readScheduleEvents: () => ({
            status: "ready" as const,
            events,
            watermark: events.at(-1)?.workspaceRevision ?? 0,
            sourceRevision: events.at(-1)?.workspaceRevision ?? 0,
          }),
        },
      }),
    );
  assert.deepEqual(validateSchedulesList(result), []);
  const [cleanRow, degradedRow] = result.schedules as readonly ScheduleGuiRowDto[];
  assert.deepEqual(cleanRow.health, {
    recent: ["succeeded"],
    bucket: "clean",
    failedCount: 0,
    lastFailureDetail: null,
  });
  assert.deepEqual(degradedRow.health, {
    recent: ["failed"],
    bucket: "degraded",
    failedCount: 1,
    lastFailureDetail: "cwd /missing does not exist",
  });
});

function runEventOf(
  revision: number,
  type: "schedule_run_settled" | "schedule_occurrence_claimed" | "schedule_occurrences_missed",
  value: ScheduleV1,
): CanonicalEventV1 {
  return compileScheduleRunEvent({
    type,
    schedule: value,
    eventId: `event-rollup-${revision}`,
    opId: `op-rollup-${revision}`,
    workspaceRevision: revision,
    actor,
    source: "local",
    occurredAt: `2026-08-27T07:${String(revision).padStart(2, "0")}:00.000Z`,
  }).event;
}

test("the schedules list schema is registry-closed with a negative fixture", () => {
  const entry = daemonGuiReadSchemas.find(({ id }) => id === DAEMON_SCHEDULES_LIST_SCHEMA.id);
  assert.ok(entry, "the schedules list schema must be registered");
  assert.deepEqual(entry.negativeFixtures, ["packages/daemon/fixtures/contracts/daemon-schedules-list-invalid.json"]);
  assert.notDeepEqual(
    validateSchedulesList(
      JSON.parse(
        '{"ok":true,"status":"ready","repoId":"r","repoMode":"local","viewerNodeId":"local","schedules":[],"watermark":0,"sourceRevision":0,"schema":"daemon.schedules-list/v1"}',
      ),
    ),
    [],
  );
});

test("the Schedule runs schema is registry-closed with a negative fixture", () => {
  const entry = daemonGuiReadSchemas.find(({ id }) => id === DAEMON_SCHEDULE_RUNS_SCHEMA.id);
  assert.ok(entry, "the Schedule runs schema must be registered");
  assert.deepEqual(entry.negativeFixtures, ["packages/daemon/fixtures/contracts/daemon-schedule-runs-invalid.json"]);
});

test("the use-case projection envelope is registry-closed with a negative fixture", () => {
  const entry = daemonGuiReadSchemas.find(({ id }) => id === DAEMON_USE_CASE_PROJECTION_SCHEMA.id);
  assert.ok(entry, "the use-case projection schema must be registered");
  assert.deepEqual(entry.negativeFixtures, [
    "packages/daemon/fixtures/contracts/daemon-use-case-projection-invalid.json",
  ]);
  // The envelope's `inputs` are derived from the kind registry, so an envelope that restates them
  // by hand is rejected. This is the wire-level form of "inputs are not hand-copied".
  const result = readSchedulesGui(guiContext());
  assert.notDeepEqual(
    validateDaemonUseCaseProjection({
      ...schedulePlaneEnvelope(result),
      inputs: { entityKinds: ["schedule", "task"], relationTypes: [] },
    }),
    [],
  );
  // A projection whose inner shape is invalid is rejected through the envelope, not around it.
  assert.notDeepEqual(
    validateDaemonUseCaseProjection({
      ...schedulePlaneEnvelope(result),
      projection: {
        readRuntimeSession: () => null,
        readRuntimeDispatch: () => null,
        ok: true,
      },
    }),
    [],
  );
});

function schedulePlaneEnvelope(projection: unknown) {
  return {
    schema: "daemon.use-case-projection/v1" as const,
    ok: true as const,
    name: "schedule-plane" as const,
    facet: "plane" as const,
    version: 1,
    inputs: deriveUseCaseProjectionInputs("schedule-plane"),
    projection,
  };
}

test("the schedule duration vocabulary is one lossless bijection for every legal everyMs", () => {
  // 词表决定 nextRunAt,所以"格式化后读不回同一个毫秒数"就是节点之间算出不同 due 的入口。
  // 覆盖各单位、边界、以及非整分钟/非整秒的合法值。
  const samples = [
    SCHEDULE_MIN_EVERY_MS,
    90_000,
    300_000,
    3_600_000,
    3_660_000,
    86_400_000,
    172_800_000,
    60_001,
    Number.MAX_SAFE_INTEGER,
  ];
  for (const everyMs of samples)
    assert.equal(
      parseScheduleDuration(formatScheduleDuration(everyMs)),
      everyMs,
      `format→parse must be lossless for ${everyMs}`,
    );
  assert.deepEqual(
    samples.map((everyMs) => formatScheduleDuration(everyMs)),
    ["1m", "90s", "5m", "1h", "61m", "1d", "2d", "60001ms", "9007199254740991ms"],
  );
  // parse 与 format 认同一个单位集合:format 只会产出词表里的后缀,parse 认下每一个。
  for (const unit of scheduleDurationUnits) {
    const size = scheduleDurationUnitMs(unit),
      amount = Math.max(1, Math.ceil(SCHEDULE_MIN_EVERY_MS / size));
    assert.equal(parseScheduleDuration(`${amount}${unit}`), amount * size, unit);
  }
  assert.equal(parseScheduleDuration("1w"), null);
  assert.equal(parseScheduleDuration("30s"), null, "the domain minimum is the vocabulary minimum");
  assert.equal(parseScheduleDuration("59999ms"), null);
  assert.equal(parseScheduleDuration("-1m"), null);
  assert.equal(parseScheduleDuration("1.5m"), null);
});
