// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateResidentCeoLeaseOwnership,
  classifyResidentCeoLeaseOwnership,
  createResidentCeoProfile,
  effectiveResidentCeoSenderTrust,
  evaluateResidentCeoAutoApproval,
  evaluateResidentCeoHaCommandAuthorization,
  evaluateResidentCeoHaCommandGateDecision,
  parseResidentCeoTurnActions,
  RESIDENT_CEO_DEFAULT_OWNER_TRUST,
  RESIDENT_CEO_MAX_HA_COMMAND_ARGS_CHARS,
  residentCeoDelegationAllowlist,
  ResidentCeoProfileError,
} from "../../src/domain/resident-ceo.ts";

const NOW = "2026-12-01T12:00:00.000Z";
const FUTURE = "2026-12-01T13:00:00.000Z";
const PAST = "2026-12-01T11:00:00.000Z";

test("trustedSenders normalization and N/N-1 autoApproveSenders compatibility", () => {
  const legacyProfile = createResidentCeoProfile(
    {
      principalPersonId: "person_owner",
      runtimeInstanceId: "inst-1",
      model: "model-1",
      heartbeatIntervalSec: 60,
      executionPolicy: "approval-gated",
      defaultWorkId: "task_work_1",
      autoApproveSenders: ["person_legacy"],
    },
    NOW,
  );
  assert.equal(effectiveResidentCeoSenderTrust(legacyProfile, "person_owner"), RESIDENT_CEO_DEFAULT_OWNER_TRUST);
  assert.equal(effectiveResidentCeoSenderTrust(legacyProfile, "person_legacy"), "delegation-only");
  assert.equal(effectiveResidentCeoSenderTrust(legacyProfile, "person_stranger"), "untrusted");
  assert.deepEqual(residentCeoDelegationAllowlist(legacyProfile), ["person_legacy"]);

  const upgraded = createResidentCeoProfile(
    {
      principalPersonId: "person_owner",
      runtimeInstanceId: "inst-1",
      model: "model-1",
      heartbeatIntervalSec: 60,
      executionPolicy: "approval-gated",
      defaultWorkId: "task_work_1",
      autoApproveSenders: ["person_legacy", "person_ops"],
      trustedSenders: [
        { personId: "person_ops", trust: "ha-operational" },
        { personId: "person_full", trust: "ha-full-trusted" },
        { personId: "person_owner", trust: "ha-full-trusted" },
        // Later duplicate entry wins during normalization.
        { personId: "person_ops", trust: "ha-operational" },
      ],
    },
    NOW,
  );
  assert.equal(effectiveResidentCeoSenderTrust(upgraded, "person_owner"), "ha-full-trusted");
  assert.equal(effectiveResidentCeoSenderTrust(upgraded, "person_ops"), "ha-operational");
  assert.equal(effectiveResidentCeoSenderTrust(upgraded, "person_full"), "ha-full-trusted");
  assert.equal(effectiveResidentCeoSenderTrust(upgraded, "person_legacy"), "delegation-only");
  // Delegation allowlist includes legacy + trusted non-owner senders without duplicates.
  assert.deepEqual(residentCeoDelegationAllowlist(upgraded), ["person_legacy", "person_ops", "person_full"]);
  // Legacy Tier 1 auto-approval still works for trustedSenders even when absent from autoApproveSenders.
  assert.deepEqual(
    evaluateResidentCeoAutoApproval(upgraded, {
      fromPersonId: "person_full",
      proposedWorkId: null,
      actionKind: "promote_and_dispatch",
      targetTaskId: null,
      planContent: null,
    }),
    { autoApprove: true, workId: "task_work_1" },
  );

  // Invalid sender ID or invalid trust level fails closed.
  assert.throws(
    () =>
      createResidentCeoProfile(
        {
          principalPersonId: "person_owner",
          runtimeInstanceId: "inst-1",
          model: "model-1",
          heartbeatIntervalSec: 60,
          trustedSenders: [{ personId: "bad id!", trust: "ha-operational" }],
        },
        NOW,
      ),
    (error: unknown) => error instanceof ResidentCeoProfileError && error.code === "resident_ceo_invalid_profile",
  );
  assert.throws(
    () =>
      createResidentCeoProfile(
        {
          principalPersonId: "person_owner",
          runtimeInstanceId: "inst-1",
          model: "model-1",
          heartbeatIntervalSec: 60,
          trustedSenders: [{ personId: "person_a", trust: "root" as never }],
        },
        NOW,
      ),
    (error: unknown) => error instanceof ResidentCeoProfileError && error.code === "resident_ceo_invalid_profile",
  );
});

test("lease ownership classifies own vs foreign vs unattributed leases fail-closed", () => {
  assert.equal(
    classifyResidentCeoLeaseOwnership({ lease: null, principalPersonId: "person_owner", nowIso: NOW }),
    "none",
  );
  assert.equal(
    classifyResidentCeoLeaseOwnership({
      lease: { phase: "released", expiresAt: FUTURE, actor: { principal: { personId: "person_other" } } },
      principalPersonId: "person_owner",
      nowIso: NOW,
    }),
    "none",
  );
  assert.equal(
    classifyResidentCeoLeaseOwnership({
      lease: { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_owner" } } },
      principalPersonId: "person_owner",
      nowIso: NOW,
    }),
    "own_active",
  );
  assert.equal(
    classifyResidentCeoLeaseOwnership({
      lease: { phase: "held", expiresAt: PAST, actor: { principal: { personId: "person_owner" } } },
      principalPersonId: "person_owner",
      nowIso: NOW,
    }),
    "own_expired",
  );
  assert.equal(
    classifyResidentCeoLeaseOwnership({
      lease: { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_other" } } },
      principalPersonId: "person_owner",
      nowIso: NOW,
    }),
    "foreign_active",
  );
  assert.equal(
    classifyResidentCeoLeaseOwnership({
      lease: { phase: "orphaned", expiresAt: FUTURE, actor: { principal: { personId: "person_other" } } },
      principalPersonId: "person_owner",
      nowIso: NOW,
    }),
    "foreign_expired",
  );
  assert.equal(
    classifyResidentCeoLeaseOwnership({
      lease: { phase: "held", expiresAt: FUTURE, actor: null },
      principalPersonId: "person_owner",
      nowIso: NOW,
    }),
    "unattributed_active",
  );

  assert.equal(aggregateResidentCeoLeaseOwnership(["none", "own_active"]), "own");
  assert.equal(aggregateResidentCeoLeaseOwnership(["own_active", "foreign_active"]), "foreign");
  assert.equal(aggregateResidentCeoLeaseOwnership(["own_active", "unattributed_active"]), "foreign");
  assert.equal(aggregateResidentCeoLeaseOwnership(["none"]), "none");
});

test("brokered HA command authorization matrix enforces trust x risk x ownership x gate invariants", () => {
  const base = {
    approvalGated: true,
    channel: "peer-request" as const,
    actorIsPrincipal: false,
    trust: "ha-operational" as const,
    riskTier: "operational" as const,
    ownership: "own" as const,
    gateMode: "off" as const,
  };

  // Pre-trust hard fail-closed denials.
  assert.equal(evaluateResidentCeoHaCommandAuthorization({ ...base, approvalGated: false }).decision, "deny");
  assert.deepEqual(evaluateResidentCeoHaCommandAuthorization({ ...base, channel: "heartbeat" }), {
    decision: "deny",
    code: "resident_ceo_ha_command_channel_denied",
    reason: "Heartbeat turns have no requesting person and cannot run brokered HA commands.",
  });
  assert.equal(evaluateResidentCeoHaCommandAuthorization({ ...base, riskTier: null }).decision, "deny");
  assert.equal(
    evaluateResidentCeoHaCommandAuthorization({ ...base, riskTier: "host_admin_forbidden" }).decision,
    "deny",
  );
  const foreign = evaluateResidentCeoHaCommandAuthorization({ ...base, ownership: "foreign" });
  assert.equal(foreign.decision, "deny");
  if (foreign.decision === "deny") assert.equal(foreign.code, "resident_ceo_foreign_lease_blocked");
  const unresolved = evaluateResidentCeoHaCommandAuthorization({ ...base, ownership: "unresolved" });
  assert.equal(unresolved.decision, "deny");
  if (unresolved.decision === "deny") assert.equal(unresolved.code, "resident_ceo_ha_command_target_unresolved");

  // Operational command on own lease by ha-operational peer executes directly when gate is off.
  assert.deepEqual(evaluateResidentCeoHaCommandAuthorization(base), {
    decision: "execute",
    approvalMode: "allowlist-auto",
  });

  // High-impact governance by ha-operational peer queues for owner approval; ha-full-trusted executes.
  assert.equal(
    evaluateResidentCeoHaCommandAuthorization({ ...base, riskTier: "high_impact_governance" }).decision,
    "propose",
  );
  assert.deepEqual(
    evaluateResidentCeoHaCommandAuthorization({
      ...base,
      riskTier: "high_impact_governance",
      trust: "ha-full-trusted",
    }),
    { decision: "execute", approvalMode: "allowlist-auto" },
  );

  // Legacy delegation-only sender can run read_only, but operational queues for approval.
  assert.deepEqual(
    evaluateResidentCeoHaCommandAuthorization({ ...base, trust: "delegation-only", riskTier: "read_only" }),
    { decision: "execute", approvalMode: "allowlist-auto" },
  );
  assert.equal(
    evaluateResidentCeoHaCommandAuthorization({ ...base, trust: "delegation-only", riskTier: "operational" }).decision,
    "propose",
  );

  // Human chat executes owner-direct within trust floor, otherwise proposes.
  assert.deepEqual(
    evaluateResidentCeoHaCommandAuthorization({
      ...base,
      channel: "human-chat",
      actorIsPrincipal: true,
      trust: "ha-operational",
      riskTier: "operational",
    }),
    { decision: "execute", approvalMode: "owner-direct" },
  );
  assert.equal(
    evaluateResidentCeoHaCommandAuthorization({
      ...base,
      channel: "human-chat",
      actorIsPrincipal: true,
      trust: "ha-operational",
      riskTier: "high_impact_governance",
    }).decision,
    "propose",
  );
  assert.equal(
    evaluateResidentCeoHaCommandAuthorization({
      ...base,
      channel: "human-chat",
      actorIsPrincipal: false,
    }).decision,
    "deny",
  );

  // Gate modes: secondary-guard gates trusted peers and proposes untrusted; auto-promote gates both.
  assert.deepEqual(evaluateResidentCeoHaCommandAuthorization({ ...base, gateMode: "secondary-guard" }), {
    decision: "gate",
    reason: "secondary_guard",
  });
  assert.equal(
    evaluateResidentCeoHaCommandAuthorization({ ...base, trust: "untrusted", gateMode: "secondary-guard" }).decision,
    "propose",
  );
  assert.deepEqual(
    evaluateResidentCeoHaCommandAuthorization({ ...base, trust: "untrusted", gateMode: "auto-promote" }),
    { decision: "gate", reason: "auto_promote_untrusted" },
  );
});

test("parseResidentCeoTurnActions parses ha_command actions and rejects malformed or oversized payloads", () => {
  const opts = { channel: "peer-request" as const, fallback: { summary: "test" } };
  const valid = parseResidentCeoTurnActions(
    JSON.stringify({
      actions: [
        {
          action: "ha_command",
          command: "runtime-cancel",
          args: { runtimeSessionId: "rs_1" },
          rationale: "Stop my worker before cutover",
        },
        {
          action: "ha_command",
          command: "task-release",
          args: { taskId: "task_1", reason: "Handing off" },
          rationale: "Release own lease",
        },
      ],
    }),
    opts,
  );
  assert.equal(valid.actions.length, 2);
  assert.equal(valid.actions[0]?.tier, "ha_command");
  if (valid.actions[0]?.tier === "ha_command") {
    assert.equal(valid.actions[0].command, "runtime-cancel");
    assert.deepEqual(valid.actions[0].args, { runtimeSessionId: "rs_1" });
  }

  // Reject kind inside args, non-object args, bad command id, and oversized args.
  const badKind = parseResidentCeoTurnActions(
    JSON.stringify({ action: "ha_command", command: "task-release", args: { kind: "daemon-stop", taskId: "task_1" } }),
    opts,
  );
  assert.equal(badKind.actions[0]?.tier, "rejected");

  const badId = parseResidentCeoTurnActions(
    JSON.stringify({ action: "ha_command", command: "rm -rf /", args: {} }),
    opts,
  );
  assert.equal(badId.actions[0]?.tier, "rejected");

  const oversized = parseResidentCeoTurnActions(
    JSON.stringify({
      action: "ha_command",
      command: "task-annotate",
      args: { taskId: "task_1", note: "x".repeat(RESIDENT_CEO_MAX_HA_COMMAND_ARGS_CHARS + 10) },
    }),
    opts,
  );
  assert.equal(oversized.actions[0]?.tier, "rejected");
});

test("evaluateResidentCeoHaCommandGateDecision scores decision model verdicts fail-closed", () => {
  const profile = { approvalGate: { mode: "auto-promote" as const, providerId: "decider-1", minConfidence: 0.85 } };

  const approved = evaluateResidentCeoHaCommandGateDecision({
    profile,
    observation: {
      selected: "approve_low_risk",
      distribution: { approve_low_risk: 0.92, require_human_approval: 0.05, insufficient_information: 0.03 },
      providerId: "decider-1",
      model: "decider-v1",
      evaluatedAt: NOW,
    },
  });
  assert.equal(approved.allowAutoPromote, true);
  assert.equal(approved.verdict.confidence, 0.92);

  const lowConfidence = evaluateResidentCeoHaCommandGateDecision({
    profile,
    observation: {
      selected: "approve_low_risk",
      distribution: { approve_low_risk: 0.7, require_human_approval: 0.2, insufficient_information: 0.1 },
      providerId: "decider-1",
      model: "decider-v1",
      evaluatedAt: NOW,
    },
  });
  assert.equal(lowConfidence.allowAutoPromote, false);
  assert.equal(lowConfidence.verdict.fallbackReason, "confidence_below_threshold");

  const held = evaluateResidentCeoHaCommandGateDecision({
    profile,
    observation: {
      selected: "require_human_approval",
      distribution: { approve_low_risk: 0.05, require_human_approval: 0.9, insufficient_information: 0.05 },
      providerId: "decider-1",
      model: "decider-v1",
      evaluatedAt: NOW,
    },
  });
  assert.equal(held.allowAutoPromote, false);
  assert.equal(held.verdict.fallbackReason, "selected_require_human_approval");

  const abstained = evaluateResidentCeoHaCommandGateDecision({
    profile,
    observation: {
      selected: "insufficient_information",
      distribution: { approve_low_risk: 0.1, require_human_approval: 0.2, insufficient_information: 0.7 },
      providerId: "decider-1",
      model: "decider-v1",
      evaluatedAt: NOW,
    },
  });
  assert.equal(abstained.allowAutoPromote, false);
  assert.equal(abstained.verdict.fallbackReason, "abstained_insufficient_information");
});
