// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { parseThinCommand, renderThinHelp } from "../src/cli/thin-command.ts";

test("peer delegate CLI compiles to the canonical PeerRequest ask action", () => {
  const parsed = parseThinCommand(["peer", "delegate", "--to", "person_bob", "--title", "Review the migration"]);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.command.method, "repo.task.run");
  assert.deepEqual(parsed.command.action, {
    kind: "peer-ask",
    requestKind: "delegate",
    toPersonId: "person_bob",
    summary: "Review the migration",
    claim: "Review the migration",
    requestedAction: "Review the migration",
  });
});

test("resident CEO config CLI carries the selected instance, model, and heartbeat interval", () => {
  const parsed = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "600",
  ]);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.command.method, "repo.residentCeo.config");
  assert.deepEqual(parsed.command.action, {
    kind: "ceo-config",
    runtimeInstanceId: "instance_owner",
    model: "model-a",
    heartbeatIntervalSec: 600,
  });

  const disabledHeartbeat = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "0",
  ]);
  assert.equal(disabledHeartbeat.ok, true);
  if (!disabledHeartbeat.ok) return;
  assert.equal(disabledHeartbeat.command.method, "repo.residentCeo.config");
  assert.deepEqual(disabledHeartbeat.command.action, {
    kind: "ceo-config",
    runtimeInstanceId: "instance_owner",
    model: "model-a",
    heartbeatIntervalSec: 0,
  });
});

test("resident CEO config exposes session rotation settings and reset-session command", () => {
  const configured = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "60",
    "--session-idle-rotate-sec",
    "0",
    "--session-max-input-tokens",
    "80000",
    "--session-max-turns",
    "32",
  ]);
  assert.equal(configured.ok, true);
  if (!configured.ok) return;
  assert.deepEqual(configured.command.action, {
    kind: "ceo-config",
    runtimeInstanceId: "instance_owner",
    model: "model-a",
    heartbeatIntervalSec: 60,
    sessionIdleRotateSec: 0,
    sessionMaxInputTokens: 80_000,
    sessionMaxTurns: 32,
  });
  const reset = parseThinCommand(["ceo", "reset-session"]);
  assert.equal(reset.ok, true);
  if (!reset.ok) return;
  assert.equal(reset.command.method, "repo.residentCeo.reset-session");
  assert.deepEqual(reset.command.action, { kind: "ceo-reset-session" });
});

test("resident CEO Phase 2 CLI parses policy config, proposals, approve, and reject commands", () => {
  const configured = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "300",
    "--policy",
    "approval-gated",
    "--default-work",
    "task_work_1",
    "--default-agent",
    "neon",
    "--auto-approve-sender",
    "person_alice",
    "--auto-approve-sender",
    "person_carol",
  ]);
  assert.equal(configured.ok, true);
  if (!configured.ok) return;
  assert.equal(configured.command.method, "repo.residentCeo.config");
  assert.deepEqual(configured.command.action, {
    kind: "ceo-config",
    runtimeInstanceId: "instance_owner",
    model: "model-a",
    heartbeatIntervalSec: 300,
    executionPolicy: "approval-gated",
    defaultWorkId: "task_work_1",
    defaultAgentId: "neon",
    autoApproveSenders: ["person_alice", "person_carol"],
  });

  const proposals = parseThinCommand(["ceo", "proposals", "--status", "pending_approval"]);
  assert.equal(proposals.ok, true);
  if (!proposals.ok) return;
  assert.equal(proposals.command.method, "repo.residentCeo.proposals");
  assert.deepEqual(proposals.command.action, { kind: "ceo-proposals", status: "pending_approval" });

  const history = parseThinCommand(["ceo", "history", "--limit", "25", "--cause", "peer-request"]);
  assert.equal(history.ok, true);
  if (!history.ok) return;
  assert.equal(history.command.method, "repo.residentCeo.history");
  assert.deepEqual(history.command.action, { kind: "ceo-history", limit: 25, cause: "peer-request" });

  const pagedHistory = parseThinCommand([
    "ceo",
    "history",
    "--limit",
    "40",
    "--cause",
    "all",
    "--cursor",
    "v1:1700000000000:50:wake_50",
  ]);
  assert.equal(pagedHistory.ok, true);
  if (!pagedHistory.ok) return;
  assert.equal(pagedHistory.command.method, "repo.residentCeo.history");
  assert.deepEqual(pagedHistory.command.action, {
    kind: "ceo-history",
    limit: 40,
    cause: "all",
    cursor: "v1:1700000000000:50:wake_50",
  });

  const invalidHistoryCause = parseThinCommand(["ceo", "history", "--cause", "invalid"]);
  assert.equal(invalidHistoryCause.ok, false);

  const approved = parseThinCommand([
    "ceo",
    "approve",
    "prop_abc123",
    "--work",
    "task_work_1",
    "--title",
    "Custom promoted title",
    "--agent",
    "neon",
    "--target-node",
    "cea7e947",
    "--supersedes",
    "task_old_42",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--prompt",
    "Execute migration",
  ]);
  assert.equal(approved.ok, true);
  if (!approved.ok) return;
  assert.equal(approved.command.method, "repo.residentCeo.approve");
  assert.deepEqual(approved.command.action, {
    kind: "ceo-approve",
    proposalId: "prop_abc123",
    workId: "task_work_1",
    title: "Custom promoted title",
    agentId: "neon",
    targetNodeId: "cea7e947",
    supersedesTaskId: "task_old_42",
    runtimeInstanceId: "instance_owner",
    model: "model-a",
    prompt: "Execute migration",
  });

  // Explicitly ensure --to is NOT accepted on ceo approve (reserved for Squad targetAgentId in agent-run).
  const rejectedLegacyTo = parseThinCommand(["ceo", "approve", "prop_abc123", "--to", "cea7e947"]);
  assert.equal(rejectedLegacyTo.ok, false);

  const rejected = parseThinCommand(["ceo", "reject", "prop_abc123", "--reason", "Out of scope"]);
  assert.equal(rejected.ok, true);
  if (!rejected.ok) return;
  assert.equal(rejected.command.method, "repo.residentCeo.reject");
  assert.deepEqual(rejected.command.action, {
    kind: "ceo-reject",
    proposalId: "prop_abc123",
    reason: "Out of scope",
  });
});

test("resident CEO Phase 3 CLI parses approval gate flags and rejects invalid mode or confidence range", () => {
  const configured = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "300",
    "--policy",
    "approval-gated",
    "--gate-mode",
    "auto-promote",
    "--gate-provider",
    "openrouter-decider",
    "--gate-min-confidence",
    "0.88",
  ]);
  assert.equal(configured.ok, true);
  if (!configured.ok) return;
  assert.equal(configured.command.method, "repo.residentCeo.config");
  assert.deepEqual(configured.command.action, {
    kind: "ceo-config",
    runtimeInstanceId: "instance_owner",
    model: "model-a",
    heartbeatIntervalSec: 300,
    executionPolicy: "approval-gated",
    gateMode: "auto-promote",
    gateProviderId: "openrouter-decider",
    gateMinConfidence: 0.88,
  });

  const boundaryOne = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "300",
    "--gate-mode",
    "secondary-guard",
    "--gate-min-confidence",
    "1",
  ]);
  assert.equal(boundaryOne.ok, true);
  if (boundaryOne.ok) assert.equal(boundaryOne.command.action.gateMinConfidence, 1);

  const badMode = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "300",
    "--gate-mode",
    "yolo",
  ]);
  assert.equal(badMode.ok, false);

  for (const invalidConfidence of ["0", "0.0", "1.2", "-0.5", "not-a-number"]) {
    const badConfidence = parseThinCommand([
      "ceo",
      "config",
      "--instance",
      "instance_owner",
      "--model",
      "model-a",
      "--heartbeat-interval-sec",
      "300",
      "--gate-min-confidence",
      invalidConfidence,
    ]);
    assert.equal(badConfidence.ok, false, `expected --gate-min-confidence ${invalidConfidence} to be rejected`);
  }
});

test("resident CEO CLI parses --trust-sender trust tiers and runtime instance --clear-freeze", () => {
  const configured = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "0",
    "--policy",
    "approval-gated",
    "--trust-sender",
    "person_chenyirun=ha-operational",
    "--trust-sender",
    "person_zeyu=ha-full-trusted",
  ]);
  assert.equal(configured.ok, true);
  if (!configured.ok) return;
  assert.equal(configured.command.method, "repo.residentCeo.config");
  assert.deepEqual(configured.command.action, {
    kind: "ceo-config",
    runtimeInstanceId: "instance_owner",
    model: "model-a",
    heartbeatIntervalSec: 0,
    executionPolicy: "approval-gated",
    trustedSenders: ["person_chenyirun=ha-operational", "person_zeyu=ha-full-trusted"],
  });

  for (const invalidTrust of ["person_a", "person_a=root", "=ha-operational", "bad id=ha-operational"]) {
    const rejected = parseThinCommand([
      "ceo",
      "config",
      "--instance",
      "instance_owner",
      "--model",
      "model-a",
      "--heartbeat-interval-sec",
      "0",
      "--trust-sender",
      invalidTrust,
    ]);
    assert.equal(rejected.ok, false, `expected --trust-sender ${invalidTrust} to be rejected`);
  }

  const clearFreeze = parseThinCommand(["runtime", "instance", "update", "inst_codex", "--clear-freeze"]);
  assert.equal(clearFreeze.ok, true);
  if (!clearFreeze.ok) return;
  assert.equal(clearFreeze.command.method, "daemon.runtimeInstance.update");
  assert.deepEqual(clearFreeze.command.action, {
    kind: "runtime-instance-update",
    instanceId: "inst_codex",
    clearFreeze: true,
  });
});

test("resident CEO CLI parses --mode preset, --clear-senders, rejects invalid mode, and renders clear --help", () => {
  for (const mode of ["advisory", "supervised", "autonomous"] as const) {
    const parsed = parseThinCommand([
      "ceo",
      "config",
      "--instance",
      "instance_owner",
      "--model",
      "model-a",
      "--heartbeat-interval-sec",
      "0",
      "--mode",
      mode,
    ]);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) continue;
    assert.equal(parsed.command.method, "repo.residentCeo.config");
    assert.equal(parsed.command.action.mode, mode);
  }

  const invalidMode = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "0",
    "--mode",
    "yolo",
  ]);
  assert.equal(invalidMode.ok, false);

  const cleared = parseThinCommand([
    "ceo",
    "config",
    "--instance",
    "instance_owner",
    "--model",
    "model-a",
    "--heartbeat-interval-sec",
    "0",
    "--mode",
    "supervised",
    "--clear-senders",
  ]);
  assert.equal(cleared.ok, true);
  if (cleared.ok) {
    assert.equal(cleared.command.action.clearSenders, true);
  }

  const help = renderThinHelp([], "ceo", "ha ceo config");
  assert.ok(help.includes("--mode"), help);
  assert.ok(help.includes("advisory, supervised, autonomous"), help);
  assert.ok(help.includes("--trust-sender"), help);
  assert.ok(help.includes("--auto-approve-sender"), help);
  assert.ok(help.includes("--clear-senders"), help);
});

test("single delegation commands project identity, filters and scoped cancellation", () => {
  for (const verb of ["delegate", "chat"]) {
    const parsed = parseThinCommand([
      "ceo",
      verb,
      "--message",
      "run",
      "--idempotency-key",
      "k",
      "--caller-id",
      "sender",
      "--caller-kind",
      "service",
    ]);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.command.method, "repo.residentCeo." + verb);
    assert.deepEqual(parsed.command.action, {
      kind: "ceo-" + verb,
      message: "run",
      idempotencyKey: "k",
      callerId: "sender",
      callerKind: "service",
    });
  }
  for (const [args, method, fields] of [
    [["delegation", "show", "d"], "delegation.read", { delegationId: "d" }],
    [["delegations", "--status", "running", "--limit", "2"], "delegations.list", { status: "running", limit: 2 }],
    [
      ["cancel", "--delegation-id", "d", "--reason", "done"],
      "delegation.cancel",
      { delegationId: "d", reason: "done" },
    ],
    [["stop", "--delegation-id", "d"], "stop", { delegationId: "d" }],
    [["stop"], "stop", {}],
  ] as const) {
    const parsed = parseThinCommand(["ceo", ...args]);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.command.method, "repo.residentCeo." + method);
    assert.deepEqual(parsed.command.action, { kind: parsed.command.action.kind, ...fields });
  }
  for (const args of [
    ["cancel"],
    ["delegations", "--status", "stale"],
    ["delegations", "--limit", "0"],
    ["delegate", "--message", "ping", "--caller-kind", "owner"],
  ])
    assert.equal(parseThinCommand(["ceo", ...args]).ok, false);
});

test("ceo config emits ordered fallback instances and an explicit clear", () => {
  const base = ["ceo", "config", "--instance", "main", "--model", "m", "--heartbeat-interval-sec", "0"];
  const configured = parseThinCommand([...base, "--fallback-instance", "b", "--fallback-instance", "c:m:2"]);
  assert.ok(configured.ok);
  assert.deepEqual(configured.command.action.fallbackRuntimeInstances, [
    { runtimeInstanceId: "b" },
    { runtimeInstanceId: "c", model: "m:2" },
  ]);
  const clear = parseThinCommand([...base, "--clear-fallback-instances"]);
  assert.ok(clear.ok);
  assert.deepEqual(clear.command.action.fallbackRuntimeInstances, []);
  assert.equal(parseThinCommand([...base, "--fallback-instance", "b", "--clear-fallback-instances"]).ok, false);
  assert.equal(parseThinCommand([...base, "--fallback-instance", "b:"]).ok, false);
});
