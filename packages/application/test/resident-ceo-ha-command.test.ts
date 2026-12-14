// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type {
  ResidentCeoGateObservation,
  ResidentCeoProfile,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import {
  makeResidentCeoService,
  type ResidentCeoHaCommandPort,
  type ResidentCeoHaCommandPreparation,
} from "../src/commands/resident-ceo.ts";

const NOW = "2026-12-01T12:00:00.000Z";

function makeFixture(options?: {
  readonly prepare?: ResidentCeoHaCommandPort["prepare"];
  readonly execute?: ResidentCeoHaCommandPort["execute"];
  readonly gate?: (input: { readonly command: string }) => Promise<ResidentCeoGateObservation>;
}) {
  let profile: ResidentCeoProfile | null = null;
  let seq = 0;
  const executed: { readonly command: string; readonly args: Readonly<Record<string, unknown>> }[] = [];
  const rejectedPeers: string[] = [];

  const service = makeResidentCeoService({
    profiles: {
      read: async () => profile,
      write: async (next, expectedUpdatedAt) => {
        assert.equal(expectedUpdatedAt, profile?.updatedAt ?? null);
        profile = next;
      },
    },
    runtime: {
      run: async () => ({
        runtimeSessionId: "session-1",
        awaitResponse: async () => ({ response: "ok", persistentSessionId: "p-1" }),
      }),
    },
    delegation: {
      promote: async () => ({ promotedTaskId: "task_promoted_1" }),
      rejectPeerRequest: async (req) => {
        rejectedPeers.push(req.peerRequestId);
      },
      reportTerminalOutcome: async () => undefined,
      haCommands: {
        prepare:
          options?.prepare ??
          (async ({ command, args }): Promise<ResidentCeoHaCommandPreparation> => ({
            known: true,
            internal: false,
            routable: true,
            riskTier:
              command === "task-complete"
                ? "high_impact_governance"
                : command === "daemon-stop"
                  ? "host_admin_forbidden"
                  : "operational",
            argErrors: [],
            ownership: "own",
            targetRef: typeof args.taskId === "string" ? `task/${args.taskId}` : null,
          })),
        execute:
          options?.execute ??
          (async ({ command, args }) => {
            executed.push({ command, args });
            return {
              resultRef: typeof args.taskId === "string" ? `task/${args.taskId}` : "ok",
              detail: `${command} applied.`,
              taskId: typeof args.taskId === "string" ? args.taskId : null,
            };
          }),
      },
    },
    ...(options?.gate
      ? {
          approvalGate: {
            evaluate: async ({ proposal }) => options.gate!({ command: proposal.haCommand?.command ?? "" }),
          },
        }
      : {}),
    now: () => NOW,
    createId: () => `ha${String(++seq).padStart(4, "0")}abcdef0123456789`,
  });

  return {
    service,
    getProfile: () => profile,
    executed,
    rejectedPeers,
  };
}

test("executeHaCommand executes operational commands for ha-operational peers, denies forbidden/foreign, and queues governance for approval", async () => {
  let ownership: ResidentCeoHaCommandPreparation["ownership"] = "own";
  const fx = makeFixture({
    prepare: async ({ command, args }) => ({
      known: command !== "unknown-cmd",
      internal: false,
      routable: true,
      riskTier:
        command === "unclassified-cmd"
          ? null
          : command === "daemon-stop"
            ? "host_admin_forbidden"
            : command === "task-complete"
              ? "high_impact_governance"
              : "operational",
      argErrors: [],
      ownership,
      targetRef: typeof args.taskId === "string" ? `task/${args.taskId}` : null,
    }),
  });

  await fx.service.configure("person_owner", {
    runtimeInstanceId: "inst-1",
    model: "model-1",
    heartbeatIntervalSec: 0,
    executionPolicy: "approval-gated",
    autoApproveSenders: ["person_legacy"],
    trustedSenders: [
      { personId: "person_ops", trust: "ha-operational" },
      { personId: "person_full", trust: "ha-full-trusted" },
    ],
  });

  // 1. Operational command by ha-operational peer executes directly and writes full audit entry.
  const ok = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_1",
    channel: "peer-request",
    actorPersonId: "person_ops",
    triggerPeerRequestId: "peer_req_1",
    sequence: 0,
    command: "task-release",
    args: { taskId: "task_1", reason: "Cutover quiesce" },
    rationale: "Release own lease",
    summary: "Stop workers before cutover",
  });
  assert.equal(ok.outcome, "executed");
  assert.equal(ok.approvalMode, "allowlist-auto");
  assert.equal(fx.executed.length, 1);
  const lastAudit = fx.getProfile()?.actionAuditLog?.at(-1);
  assert.equal(lastAudit?.commandKind, "task-release");
  assert.equal(lastAudit?.triggerPeerRequestId, "peer_req_1");
  assert.equal(lastAudit?.senderTrust, "ha-operational");
  assert.equal(lastAudit?.riskTier, "operational");

  // 2. Host-admin forbidden and unclassified commands fail closed even for ha-full-trusted.
  const forbidden = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_2",
    channel: "peer-request",
    actorPersonId: "person_full",
    sequence: 0,
    command: "daemon-stop",
    args: {},
    rationale: "Stop daemon",
    summary: "Stop daemon",
  });
  assert.equal(forbidden.outcome, "denied");
  assert.equal(forbidden.errorCode, "resident_ceo_ha_command_forbidden");

  const unclassified = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_2",
    channel: "peer-request",
    actorPersonId: "person_full",
    sequence: 1,
    command: "unclassified-cmd",
    args: {},
    rationale: "Unclassified",
    summary: "Unclassified",
  });
  assert.equal(unclassified.outcome, "denied");
  assert.equal(unclassified.errorCode, "resident_ceo_ha_command_unclassified");

  // 3. Foreign lease fails closed with zero side effects.
  ownership = "foreign";
  const foreign = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_3",
    channel: "peer-request",
    actorPersonId: "person_full",
    sequence: 0,
    command: "task-release",
    args: { taskId: "task_foreign" },
    rationale: "Try foreign release",
    summary: "Release foreign lease",
  });
  assert.equal(foreign.outcome, "denied");
  assert.equal(foreign.errorCode, "resident_ceo_foreign_lease_blocked");
  assert.equal(fx.executed.length, 1);

  // 4. Governance command by ha-operational peer queues pending_approval; owner manual approval executes it.
  ownership = "own";
  const proposed = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_4",
    channel: "peer-request",
    actorPersonId: "person_ops",
    triggerPeerRequestId: "peer_req_4",
    sequence: 0,
    command: "task-complete",
    args: { taskId: "task_1" },
    rationale: "Complete task",
    summary: "Complete task_1",
  });
  assert.equal(proposed.outcome, "proposed");
  assert.ok(proposed.proposalId);

  const approved = await fx.service.approveProposal("person_owner", { proposalId: proposed.proposalId! });
  assert.equal(approved.proposal.status, "promoted");
  assert.equal(approved.proposal.haCommand?.receiptOutcome, "executed");
  assert.equal(fx.executed.length, 2);

  // 5. Rejecting a pending ha_command proposal does not call rejectPeerRequest on synthetic id.
  const proposed2 = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_5",
    channel: "peer-request",
    actorPersonId: "person_legacy",
    triggerPeerRequestId: "peer_req_5",
    sequence: 0,
    command: "task-release",
    args: { taskId: "task_2" },
    rationale: "Legacy allowlist sender",
    summary: "Release task_2",
  });
  assert.equal(proposed2.outcome, "proposed");
  const rejected = await fx.service.rejectProposal("person_owner", {
    proposalId: proposed2.proposalId!,
    reason: "Not ready yet",
  });
  assert.equal(rejected.proposal.status, "rejected");
  assert.deepEqual(fx.rejectedPeers, []);
});

test("executeHaCommand integrates Decision Model Approval Gate in secondary-guard and auto-promote modes", async () => {
  let nextObservation: ResidentCeoGateObservation = {
    selected: "approve_low_risk",
    distribution: { approve_low_risk: 0.94, require_human_approval: 0.04, insufficient_information: 0.02 },
    providerId: "decider-1",
    model: "decider-v1",
    evaluatedAt: NOW,
  };
  const fx = makeFixture({ gate: async () => nextObservation });

  await fx.service.configure("person_owner", {
    runtimeInstanceId: "inst-1",
    model: "model-1",
    heartbeatIntervalSec: 0,
    executionPolicy: "approval-gated",
    trustedSenders: [{ personId: "person_ops", trust: "ha-operational" }],
    approvalGate: { mode: "secondary-guard", providerId: "decider-1", minConfidence: 0.85 },
  });

  // secondary-guard + approve_low_risk (0.94 >= 0.85) -> auto-executes with decider-auto
  const r1 = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_g1",
    channel: "peer-request",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "task-release",
    args: { taskId: "task_g1" },
    rationale: "Routine release",
    summary: "Release task_g1",
  });
  assert.equal(r1.outcome, "executed");
  assert.equal(r1.approvalMode, "decider-auto");

  // secondary-guard + require_human_approval -> held as pending_approval with gateVerdict recorded
  nextObservation = {
    selected: "require_human_approval",
    distribution: { approve_low_risk: 0.1, require_human_approval: 0.85, insufficient_information: 0.05 },
    providerId: "decider-1",
    model: "decider-v1",
    evaluatedAt: NOW,
  };
  const r2 = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_g2",
    channel: "peer-request",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "task-release",
    args: { taskId: "task_g2" },
    rationale: "Unclear release",
    summary: "Release task_g2",
  });
  assert.equal(r2.outcome, "proposed");
  const heldProposal = fx.getProfile()?.proposals?.find((p) => p.proposalId === r2.proposalId);
  assert.equal(heldProposal?.gateVerdict?.selected, "require_human_approval");

  // auto-promote + untrusted sender + confidence below threshold -> held
  await fx.service.configure("person_owner", {
    runtimeInstanceId: "inst-1",
    model: "model-1",
    heartbeatIntervalSec: 0,
    executionPolicy: "approval-gated",
    approvalGate: { mode: "auto-promote", providerId: "decider-1", minConfidence: 0.85 },
  });
  // Verify previous trustedSenders was preserved when omitted in configure.
  assert.deepEqual(fx.getProfile()?.trustedSenders, [{ personId: "person_ops", trust: "ha-operational" }]);

  nextObservation = {
    selected: "approve_low_risk",
    distribution: { approve_low_risk: 0.72, require_human_approval: 0.2, insufficient_information: 0.08 },
    providerId: "decider-1",
    model: "decider-v1",
    evaluatedAt: NOW,
  };
  const r3 = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_g3",
    channel: "peer-request",
    actorPersonId: "person_stranger",
    sequence: 0,
    command: "task-annotate",
    args: { taskId: "task_g3", note: "Note" },
    rationale: "Annotate",
    summary: "Annotate task_g3",
  });
  assert.equal(r3.outcome, "proposed");
  assert.equal(
    fx.getProfile()?.proposals?.find((p) => p.proposalId === r3.proposalId)?.gateVerdict?.fallbackReason,
    "confidence_below_threshold",
  );
});

test("configure supports --mode presets, rejects unsafe/conflicting mode combos, and secondary-guard accepts trustedSenders", async () => {
  let gateCalls = 0;
  const fx = makeFixture({
    gate: async () => {
      gateCalls += 1;
      return {
        selected: "approve_low_risk",
        distribution: { approve_low_risk: 0.95, require_human_approval: 0.03, insufficient_information: 0.02 },
        providerId: "decider-1",
        model: "decider-v1",
        evaluatedAt: NOW,
      };
    },
  });

  // Autonomous mode without operational trust or auto-promote fails closed.
  await assert.rejects(
    () =>
      fx.service.configure("person_owner", {
        runtimeInstanceId: "inst-1",
        model: "model-1",
        heartbeatIntervalSec: 0,
        mode: "autonomous",
        autoApproveSenders: ["person_ops"],
      }),
    { code: "resident_ceo_invalid_profile" },
  );

  // Autonomous mode with ha-operational collaborator succeeds and executes operational commands.
  await fx.service.configure("person_owner", {
    runtimeInstanceId: "inst-1",
    model: "model-1",
    heartbeatIntervalSec: 0,
    mode: "autonomous",
    trustedSenders: [{ personId: "person_ops", trust: "ha-operational" }],
    defaultWorkId: "task_work_1",
  });
  const opExec = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_m1",
    channel: "peer-request",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "task-release",
    args: { taskId: "task_m1" },
    rationale: "Operational release",
    summary: "Release task_m1",
  });
  assert.equal(opExec.outcome, "executed");

  // secondary-guard evaluates trustedSenders even when absent from autoApproveSenders.
  await fx.service.configure("person_owner", {
    runtimeInstanceId: "inst-1",
    model: "model-1",
    heartbeatIntervalSec: 0,
    mode: "supervised",
    approvalGate: { mode: "secondary-guard", providerId: "decider-1", minConfidence: 0.85 },
    trustedSenders: [{ personId: "person_ops", trust: "delegation-only" }],
    defaultWorkId: "task_work_1",
  });
  const gatedTier1 = await fx.service.recordProposal("person_owner", {
    peerRequestId: "peer_sec_guard_trusted",
    fromPersonId: "person_ops",
    summary: "Trusted sender under secondary-guard",
    proposedTitle: "Trusted sender under secondary-guard",
    proposedWorkId: null,
    proposedAgentId: null,
    proposedPrompt: "Run check",
    rationale: "Needs secondary guard",
    wakeId: "wake_m2",
  });
  assert.equal(gateCalls, 1);
  assert.equal(gatedTier1.autoApproved, true);
  assert.equal(gatedTier1.proposal.approvalMode, "decider-auto");
});

test("controlled PR hosting commands enforce trust boundaries across delegation-only, ha-operational, and ha-full-trusted", async () => {
  const executedCommands: string[] = [];
  const fx = makeFixture({
    execute: async (input) => {
      executedCommands.push(input.command);
      return {
        resultRef: `task/${String(input.args.taskId ?? "")}`,
        taskId: typeof input.args.taskId === "string" ? input.args.taskId : null,
        detail: `${input.command} applied on task/${String(input.args.taskId ?? "")}`,
      };
    },
    prepare: async (input) => ({
      known: true,
      internal: false,
      routable: true,
      riskTier:
        input.command === "task-pr-status"
          ? "read_only"
          : input.command === "task-land"
            ? "high_impact_governance"
            : "operational",
      argErrors: [],
      ownership: "own",
      targetRef: typeof input.args.taskId === "string" ? `task/${input.args.taskId}` : null,
    }),
  });

  await fx.service.configure("person_owner", {
    runtimeInstanceId: "inst-1",
    model: "model-1",
    heartbeatIntervalSec: 0,
    mode: "autonomous",
    trustedSenders: [
      { personId: "person_reader", trust: "delegation-only" },
      { personId: "person_ops", trust: "ha-operational" },
      { personId: "person_trusted", trust: "ha-full-trusted" },
    ],
    defaultWorkId: "task_work_1",
  });

  // delegation-only: read-only PR status executes; operational & governance queue for approval.
  const readRes = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_pr_1",
    channel: "peer-request",
    actorPersonId: "person_reader",
    sequence: 0,
    command: "task-pr-status",
    args: { taskId: "task_pr_1" },
    rationale: "Check PR CI status",
    summary: "Check PR status",
  });
  assert.equal(readRes.outcome, "executed");

  const blockedRerun = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_pr_2",
    channel: "peer-request",
    actorPersonId: "person_reader",
    sequence: 1,
    command: "task-pr-rerun-failed",
    args: { taskId: "task_pr_1" },
    rationale: "Retry failed CI",
    summary: "Retry failed CI",
  });
  assert.equal(blockedRerun.outcome, "proposed");

  // ha-operational: rerun-failed & update-branch execute; task-land queues pending_approval.
  const rerunRes = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_pr_3",
    channel: "peer-request",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "task-pr-rerun-failed",
    args: { taskId: "task_pr_1" },
    rationale: "Retry failed CI",
    summary: "Retry failed CI",
  });
  assert.equal(rerunRes.outcome, "executed");

  const updateRes = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_pr_4",
    channel: "peer-request",
    actorPersonId: "person_ops",
    sequence: 1,
    command: "task-pr-update-branch",
    args: { taskId: "task_pr_1" },
    rationale: "Update branch onto main",
    summary: "Update branch",
  });
  assert.equal(updateRes.outcome, "executed");

  const queuedLand = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_pr_5",
    channel: "peer-request",
    actorPersonId: "person_ops",
    sequence: 2,
    command: "task-land",
    args: { taskId: "task_pr_1" },
    rationale: "Land green PR",
    summary: "Land PR",
  });
  assert.equal(queuedLand.outcome, "proposed");
  assert.equal(
    fx.getProfile()?.proposals?.find((p) => p.proposalId === queuedLand.proposalId)?.status,
    "pending_approval",
  );

  // ha-full-trusted: task-land executes directly and logs audit entry.
  const trustedLand = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_pr_6",
    channel: "peer-request",
    actorPersonId: "person_trusted",
    sequence: 0,
    command: "task-land",
    args: { taskId: "task_pr_1" },
    rationale: "Land approved green PR",
    summary: "Land PR",
  });
  assert.equal(trustedLand.outcome, "executed");
  assert.deepEqual(executedCommands, ["task-pr-status", "task-pr-rerun-failed", "task-pr-update-branch", "task-land"]);
  const audit = fx.getProfile()?.actionAuditLog ?? [];
  assert.ok(
    audit.some(
      (entry) => entry.actionKind === "ha_command" && entry.commandKind === "task-land" && entry.outcome === "executed",
    ),
  );
  assert.ok(
    audit.some(
      (entry) => entry.actionKind === "ha_command" && entry.commandKind === "task-land" && entry.outcome === "proposed",
    ),
  );
});

test("executeHaCommand exposes riskTier on receipts, recordChildRuntimeSession is idempotent, and wake preserves multi-turn sessionTurnCount", async () => {
  let turnMetrics = 2;
  const fx = makeFixture({
    prepare: async ({ command, args }) => ({
      known: command !== "unknown-cmd",
      internal: false,
      routable: command !== "daemon-stop",
      riskTier:
        command === "task-list"
          ? "read_only"
          : command === "task-complete"
            ? "high_impact_governance"
            : command === "daemon-stop"
              ? "host_admin_forbidden"
              : command === "unclassified-cmd"
                ? null
                : "operational",
      argErrors: [],
      ownership: "own",
      targetRef: typeof args.taskId === "string" ? `task/${args.taskId}` : null,
    }),
  });
  await fx.service.configure("person_owner", {
    runtimeInstanceId: "inst-1",
    model: "model-1",
    heartbeatIntervalSec: 0,
    executionPolicy: "approval-gated",
    trustedSenders: [{ personId: "person_ops", trust: "ha-operational" }],
  });
  await fx.service.start("person_owner");

  const readReceipt = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_rt_1",
    channel: "delegation",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "task-list",
    args: {},
    rationale: "Check open tasks",
    summary: "Check tasks",
  });
  assert.equal(readReceipt.outcome, "executed");
  assert.equal(readReceipt.riskTier, "read_only");

  const opReceipt = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_rt_2",
    channel: "delegation",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "task-release",
    args: { taskId: "task_1" },
    rationale: "Release",
    summary: "Release",
  });
  assert.equal(opReceipt.outcome, "executed");
  assert.equal(opReceipt.riskTier, "operational");

  const proposedReceipt = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_rt_3",
    channel: "delegation",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "task-complete",
    args: { taskId: "task_1" },
    rationale: "Complete",
    summary: "Complete",
  });
  assert.equal(proposedReceipt.outcome, "proposed");
  assert.equal(proposedReceipt.riskTier, "high_impact_governance");

  const deniedReceipt = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_rt_4",
    channel: "delegation",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "daemon-stop",
    args: {},
    rationale: "Stop",
    summary: "Stop",
  });
  assert.equal(deniedReceipt.outcome, "denied");
  assert.equal(deniedReceipt.riskTier, "host_admin_forbidden");

  const unclassifiedReceipt = await fx.service.executeHaCommand("person_owner", {
    wakeId: "wake_rt_5",
    channel: "delegation",
    actorPersonId: "person_ops",
    sequence: 0,
    command: "unclassified-cmd",
    args: {},
    rationale: "Unknown",
    summary: "Unknown",
  });
  assert.equal(unclassifiedReceipt.outcome, "denied");
  assert.equal(unclassifiedReceipt.riskTier, null);

  // recordChildRuntimeSession + multi-turn execution.sessionTurnCount preservation
  let profile: ResidentCeoProfile | null = null;
  let seq = 0;
  const service = makeResidentCeoService({
    profiles: {
      read: async () => profile,
      write: async (next, expectedUpdatedAt) => {
        assert.equal(expectedUpdatedAt, profile?.updatedAt ?? null);
        profile = next;
      },
    },
    runtime: {
      run: async (req) => ({
        runtimeSessionId: `wake-session-${req.wakeId}`,
        awaitResponse: async () => ({
          response: "done",
          persistentSessionId: "ps-1",
          execution:
            req.cause === "delegation"
              ? {
                  model: req.model,
                  runtimeInstanceId: req.runtimeInstanceId,
                  permissionMode: "read-only",
                  inputTokens: 200,
                  outputTokens: 80,
                  sessionTurnCount: turnMetrics,
                }
              : {
                  model: req.model,
                  runtimeInstanceId: req.runtimeInstanceId,
                  permissionMode: "read-only",
                  inputTokens: 10,
                  outputTokens: 5,
                },
        }),
      }),
    },
    now: () => NOW,
    createId: () => `id${String(++seq).padStart(4, "0")}`,
  });
  await service.configure("person_owner", {
    runtimeInstanceId: "inst-1",
    model: "model-1",
    heartbeatIntervalSec: 0,
    executionPolicy: "approval-gated",
  });
  await service.start("person_owner");
  const del = await service.submitDelegation("person_owner", {
    external: true,
    callerId: "lab-runner",
    callerKind: "agent",
    idempotencyKey: "k-rta-1",
    message: "do work",
    prompt: "do work",
  });
  await service.recordChildRuntimeSession("person_owner", undefined, del.delegation.wake.wakeId, "child-r1");
  await service.recordChildRuntimeSession("person_owner", undefined, del.delegation.wake.wakeId, "child-r1");
  await service.recordChildRuntimeSession("person_owner", undefined, del.delegation.wake.wakeId, "child-r2");
  const shown = await service.getDelegation("person_owner", del.delegationId);
  assert.deepEqual(shown.delegation.childRuntimeSessionIds, ["child-r1", "child-r2"]);

  const delHistory = await service.listHistoryPage("person_owner", { cause: "delegation" });
  assert.equal(delHistory.entries[0]?.execution?.sessionTurnCount, 2);
  turnMetrics = 3;
  const chat = await service.submitDelegation("person_owner", {
    external: false,
    message: "hello",
    prompt: "hello",
  });
  assert.equal(chat.delegation.wake.cause, "human-chat");
  const chatHistory = await service.listHistoryPage("person_owner", { cause: "human-chat" });
  assert.equal(chatHistory.entries[0]?.execution?.sessionTurnCount, 1);
});
