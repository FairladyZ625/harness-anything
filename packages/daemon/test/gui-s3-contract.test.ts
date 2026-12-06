// harness-test-tier: contract
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { attachReceiptAcceptance } from "@harness-anything/kernel";
import {
  parseDaemonActionResult,
  parseDaemonReadResponse,
  parseDaemonReadResult,
} from "../src/daemon-host/protocol/daemon-result-validation.ts";
import {
  validateAgentDispatchPreview,
  validateCatalogPreset,
  validateCatalogRereadReceipt,
  validateCatalogSnapshot,
  validateDaemonControlReceipt,
  validateRuntimeSpawnReceipt,
  validateSystemStatus,
  validateTerminalAttach,
  validateTerminalAttachEvent,
  validateTerminalControlReceipt,
  validateTerminalDetachAck,
  validateTerminalInputAck,
  validateTerminalSessionList,
} from "../src/daemon-host/gui-s3-control.ts";

test("daemon Settings reads use the exact canonical Settings shape", () => {
  const settings = {
    schema: "settings/v1",
    settingsId: "repository",
    defaultVertical: "software/coding",
    defaultPreset: "standard-task",
    defaultProfile: "baseline",
    reviewIndependence: "execution",
    locale: "en-US",
    scaffolds: {
      task: "governance/task-scaffold.json",
      repository: "governance/repository-scaffold.json",
    },
  };
  const valid = {
    schema: "daemon.settings-read/v1",
    decisionPoints: [],
    ok: true,
    settings,
    values: {
      defaultVertical: settings.defaultVertical,
      reviewIndependence: settings.reviewIndependence,
      closeoutProfile: "standard",
    },
    revision: 7,
    lastChanged: "initial",
  };
  assert.equal(parseDaemonReadResult("repo.settings.read", valid), valid);
  assert.throws(() =>
    parseDaemonReadResult("repo.settings.read", {
      schema: "daemon.settings-read/v1",
      decisionPoints: [],
      ok: true,
      settings: {
        ...settings,
        scaffolds: { ...settings.scaffolds, unknown: "rejected" },
      },
    }),
  );
  // The retired walFlush group is no longer part of the Settings shape a read may carry.
  assert.throws(() =>
    parseDaemonReadResult("repo.settings.read", {
      ...valid,
      settings: { ...settings, walFlush: { adaptive: true, events: 256, bytes: 8_388_608, milliseconds: 3_600_000 } },
    }),
  );
});

test("client inbound tolerates additive settings fields while the daemon exit stays exact", () => {
  const settings = {
      schema: "settings/v1",
      settingsId: "repository",
      defaultVertical: "software/coding",
      defaultPreset: "standard-task",
      defaultProfile: "baseline",
      reviewIndependence: "execution",
      locale: "en-US",
      scaffolds: {
        task: "governance/task-scaffold.json",
        repository: "governance/repository-scaffold.json",
      },
    },
    newer = {
      schema: "daemon.settings-read/v1",
      decisionPoints: [],
      ok: true,
      settings: {
        ...settings,
        daemonAddedSection: { enabled: true },
        scaffolds: { ...settings.scaffolds, daemonAddedScaffold: "new" },
      },
      values: {
        defaultVertical: settings.defaultVertical,
        reviewIndependence: settings.reviewIndependence,
        closeoutProfile: "standard",
        daemonAddedActionValue: [{ id: "new" }],
      },
      revision: 7,
      lastChanged: "initial",
    };
  assert.throws(
    () => parseDaemonReadResult("repo.settings.read", newer),
    "the daemon exit keeps the exact canonical Settings shape",
  );
  const parsed = parseDaemonReadResponse("repo.settings.read", newer);
  assert.equal(parsed.ok, true);
  assert.equal(
    Object.hasOwn((parsed as { readonly values: Record<string, unknown> }).values, "daemonAddedActionValue"),
    false,
  );
});

test("runtime task context v3 requires tier policy and rejects the retired v2 shape", () => {
  const result = {
    schema: "task-runtime-context-read/v3",
    ok: true,
    taskId: "task-runtime-context",
    causalContext: null,
    riskTier: "medium",
    riskTierFlowVersion: 1,
    profileId: null,
    reviewerNote: null,
    worktree: null,
    continuationContext: null,
    snapshot: {},
  };
  assert.equal(parseDaemonReadResult("repo.tasks.runtimeContext.read", result), result);
  const withRuling = { ...result, escalationContext: "Question: boundary?\nAnswer: keep it" };
  assert.equal(parseDaemonReadResult("repo.tasks.runtimeContext.read", withRuling), withRuling);
  assert.throws(() => parseDaemonReadResult("repo.tasks.runtimeContext.read", { ...result, escalationContext: 42 }));

  assert.throws(() =>
    parseDaemonReadResult("repo.tasks.runtimeContext.read", { ...result, schema: "task-runtime-context-read/v2" }),
  );
  const { riskTier: _riskTier, ...missingTier } = result;
  assert.throws(() => parseDaemonReadResult("repo.tasks.runtimeContext.read", missingTier));
  const { riskTierFlowVersion: _flowVersion, ...missingFlowVersion } = result;
  assert.throws(() => parseDaemonReadResult("repo.tasks.runtimeContext.read", missingFlowVersion));
});

test("GUI S3 contracts reject unknown and secret-like fields recursively", () => {
  assert.notDeepEqual(validateSystemStatus({ ok: true, token: "x" }), []);
  assert.notDeepEqual(validateCatalogSnapshot({ ok: true, nested: { apiToken: "x" } }), []);
  assert.notDeepEqual(validateRuntimeSpawnReceipt({ schema: "command-receipt/v2", ok: true, token: "x" }), []);
});

test("an agent dispatch preview carrying effort passes its validator", () => {
  const preview = {
    schema: "agent-dispatch-preview/v1",
    ok: true,
    command: "runtime-spawn",
    dispatchId: "dispatch_x",
    runtimeSessionId: "runtime_x",
    prompt: "prompt",
    mission: "mission",
  };
  assert.deepEqual(validateAgentDispatchPreview({ ...preview, effort: "high" }), []);
  assert.deepEqual(validateAgentDispatchPreview({ ...preview, effort: null }), []);
  assert.deepEqual(
    validateAgentDispatchPreview({
      ...preview,
      effort: "high",
      agentDeclarationDigest: `sha256:${"a".repeat(64)}`,
      skillSnapshotDigest: `sha256:${"b".repeat(64)}`,
    }),
    [],
  );
  assert.notDeepEqual(validateAgentDispatchPreview({ ...preview, effort: "high", skillSnapshotDigest: "invalid" }), []);
});

test("a produced terminal op_rejected receipt passes its validator", () => {
  assert.deepEqual(
    validateTerminalControlReceipt({
      schema: "terminal-control-receipt/v1",
      ok: false,
      outcome: "op_rejected",
      operationId: "terminal-op-x",
      sessionId: "s1",
      daemonGeneration: 1,
      state: "exited",
      error: { code: "terminal_exited", hint: "Start a new terminal session." },
    }),
    [],
  );
});

test("every GUI S3 result validator fails closed", () => {
  for (const validate of [
    validateDaemonControlReceipt,
    validateCatalogRereadReceipt,
    validateTerminalControlReceipt,
    validateTerminalInputAck,
    validateTerminalSessionList,
    validateTerminalAttach,
    validateTerminalAttachEvent,
  ])
    assert.notDeepEqual(validate({ ok: true, unexpected: true }), []);
});

test("every pinned GUI S3 negative fixture is rejected by its declared validator", () => {
  const cases = [
    ["gui-system-status-invalid.json", validateSystemStatus],
    ["daemon-control-receipt-invalid.json", validateDaemonControlReceipt],
    ["gui-catalog-snapshot-invalid.json", validateCatalogSnapshot],
    ["gui-catalog-preset-invalid.json", validateCatalogPreset],
    ["catalog-reread-receipt-v1-invalid.json", validateCatalogRereadReceipt],
    ["terminal-session-list-invalid.json", validateTerminalSessionList],
    ["terminal-control-receipt-v1-invalid.json", validateTerminalControlReceipt],
    ["terminal-input-ack-v1-invalid.json", validateTerminalInputAck],
    ["terminal-detach-ack-v1-invalid.json", validateTerminalDetachAck],
    ["terminal-attach-v1-invalid.json", validateTerminalAttach],
    ["terminal-attach-event-v1-invalid.json", validateTerminalAttachEvent],
  ] as const;
  for (const [fixture, validate] of cases)
    assert.notDeepEqual(
      validate(JSON.parse(readFileSync(new URL(`../fixtures/contracts/${fixture}`, import.meta.url), "utf8"))),
      [],
      fixture,
    );
});

test("runtime spawn receipts without receipt.git (no harness Git / fleet mode) pass validation and RPC parsing", () => {
  const cut = { repoId: "repo-fleet", generation: 1, revision: 3, headDigest: `sha256:${"a".repeat(64)}` };
  const event = { schema: "task-event/v1", type: "runtime_dispatch_requested", opId: "op-spawn-nogit" };
  const wire = attachReceiptAcceptance(
    {
      schema: "command-receipt/v2",
      ok: true,
      command: "runtime-spawn",
      outcome: "applied",
      opId: event.opId,
      runtimeSessionId: "runtime_nogit",
      dispatchId: "dispatch_nogit",
      steerSupported: true,
      revision: cut.revision,
      evidence: `event-object:${event.opId}`,
      visibility: "center",
      proof: {
        committedRevision: cut.revision,
        appliedCut: cut.revision,
        durable: true,
        canonicalVisible: true,
        worktreeVisible: null,
      },
      authorizationDecision: null,
    } as never,
    {
      readCommandOutcome: () => ({
        status: "accepted_durable",
        firstRevision: cut.revision,
        lastRevision: cut.revision,
        recordedAt: "2026-12-06T00:00:00.000Z",
        memberOpIds: [event.opId],
        opId: event.opId,
      }),
      readEvent: () => event,
      publication: () => ({ cut: { ...cut, opId: event.opId } }),
      ledgerMetadata: () => ({ generation: 1, storage: "sqlite" }),
      followerStatus: () => ({
        worktree: { status: "pending", cut: null },
        replica: { status: "pending", cut: null },
      }),
    } as never,
    { readCut: () => ({ watermark: cut.revision }) } as never,
  ) as unknown as Record<string, unknown>;

  assert.equal(Object.hasOwn(wire, "git"), false);
  assert.deepEqual(validateRuntimeSpawnReceipt(wire), []);
  assert.equal(parseDaemonActionResult("repo.agentRuntime.spawn", wire).ok, true);
  assert.notDeepEqual(validateRuntimeSpawnReceipt({ ...wire, git: null }), []);
  assert.notDeepEqual(validateRuntimeSpawnReceipt({ ...wire, git: {} }), []);
  assert.throws(() => parseDaemonActionResult("repo.agentRuntime.spawn", { ...wire, git: {} }), {
    code: "invalid_result",
  });
});
