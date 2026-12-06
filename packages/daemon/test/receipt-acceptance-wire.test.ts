// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { validateReceiptAcceptance } from "@harness-anything/kernel";
import { validateDaemonGuiCommandReceipt } from "../src/daemon-host/protocol/daemon-protocol-validate-results.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";

test("GUI command receipt wire validation delegates receipt acceptance to kernel validateReceiptAcceptance", () => {
  const cut = { repoId: "repo", generation: 1, revision: 2, headDigest: `sha256:${"a".repeat(64)}` };
  const receipt: JsonObject = {
    opId: "op-2",
    outcome: "applied",
    status: "accepted_durable",
    acceptance: {
      storage: "sqlite",
      durability: "local_fsync",
      recordedAt: "2026-09-06T00:00:00Z",
      revisionFrom: 1,
      revisionTo: 2,
      memberOpIds: ["op-1", "op-2"],
      cut,
    },
    projection: { state: "verified", cut },
    git: { state: "verified", cut, commitSha: "b".repeat(40) },
    worktree: { state: "pending", cut: null, reason: "pending" },
    replica: { state: "not_configured", cut: null },
    wait: { state: "timed_out", unsatisfied: ["worktree_visible"] },
  };
  const guiEnvelope = (value: Readonly<Record<string, unknown>>): JsonObject => {
    const outcome = value.outcome,
      ok = outcome === "applied" || outcome === "pending" || outcome === "no_changes",
      accepted = value.acceptance !== null && value.acceptance !== undefined;
    return {
      schema: "command-receipt/v2",
      command: "task-start",
      ok,
      ...(ok
        ? {
            visibility: "center",
            evidence: "event-object:op-2",
            ...(accepted
              ? {
                  revision: 2,
                  proof: {
                    committedRevision: 2,
                    appliedCut: 2,
                    durable: true,
                    canonicalVisible: true,
                    worktreeVisible: false,
                  },
                }
              : {}),
          }
        : {
            code: "op_rejected",
            origin: "daemon",
            error: { code: "op_rejected" },
          }),
      ...(outcome === "no_changes" ? { code: "no_changes", origin: "daemon" } : {}),
      ...value,
    };
  };
  const check = (value: Readonly<Record<string, unknown>>, valid: boolean) => {
    const domain = validateReceiptAcceptance(value),
      wire = validateDaemonGuiCommandReceipt(guiEnvelope(value));
    assert.equal(domain.length === 0, valid, JSON.stringify(value));
    if (valid) {
      assert.deepEqual(wire, [], JSON.stringify(value));
    } else {
      assert.equal(wire.length, domain.length, JSON.stringify({ value, domain, wire }));
      for (const [index, expected] of domain.entries()) {
        assert.ok(wire[index]?.includes(expected), `expected ${JSON.stringify(wire[index])} to include ${expected}`);
      }
    }
  };
  check(receipt, true);
  for (const storage of ["sqlite", "postgres"]) {
    check({ ...receipt, acceptance: { ...(receipt.acceptance as JsonObject), storage } }, true);
  }
  for (const status of ["rejected", "unknown"])
    check({ ...receipt, outcome: "op_rejected", status, acceptance: null }, true);
  const acceptance = receipt.acceptance as JsonObject;
  for (const changed of [
    { storage: "wal" },
    { storage: "pglite" },
    { storage: "" },
    { durability: "buffered" },
    { recordedAt: "invalid" },
    { revisionFrom: 0 },
    { revisionFrom: 3 },
    { revisionTo: 1.5 },
    { revisionTo: Number.MAX_SAFE_INTEGER + 1 },
    { memberOpIds: ["op-1", "op-1"] },
    { memberOpIds: ["op-1", " "] },
    { memberOpIds: ["op-1"] },
    { memberOpIds: ["op-3", "op-4"] },
    { extra: true },
    { cut: { ...cut, revision: 1 } },
    { cut: { ...cut, generation: 4 } },
    { cut: { ...cut, repoId: " " } },
    { cut: { ...cut, headDigest: "sha256:bad" } },
    { cut: { ...cut, extra: true } },
  ])
    check({ ...receipt, acceptance: { ...acceptance, ...changed } }, false);
  for (const generation of [1, 2, 3]) {
    check(
      {
        ...receipt,
        acceptance: { ...acceptance, cut: { ...cut, generation } },
        projection: { state: "verified", cut: { ...cut, generation } },
        git: { state: "verified", cut: { ...cut, generation }, commitSha: "b".repeat(40) },
      },
      true,
    );
  }
  for (const key of Object.keys(acceptance)) {
    const missing = { ...acceptance };
    delete missing[key];
    check({ ...receipt, acceptance: missing }, false);
  }
  check({ ...receipt, status: "unknown", acceptance: null }, false);
  const noWrite: JsonObject = {
    opId: "op-2",
    outcome: "no_changes",
    acceptance: null,
    projection: { state: "pending", cut: null },
    git: { state: "pending", cut: null, commitSha: null },
    worktree: { state: "pending", cut: null },
    replica: { state: "not_configured", cut: null },
  };
  check({ ...noWrite, status: "settled_no_write" }, true);
  check({ ...noWrite, status: "unknown" }, false);
  check({ ...noWrite, status: "settled_no_write", outcome: "pending" }, false);
  // A finished local action that wrote nothing to the ledger is a determinate applied no-write.
  check({ ...noWrite, status: "settled_no_write", outcome: "applied" }, true);
  check({ ...noWrite, status: "unknown", outcome: "applied" }, false);
  check({ ...receipt, status: "settled_no_write" }, false);
  check({ ...receipt, outcome: "no_changes", status: "settled_no_write" }, false);
  check({ ...receipt, status: "rejected" }, false);
  check({ ...receipt, status: "invalid" }, false);
  for (const name of ["projection", "git", "worktree", "replica"]) {
    const facet = receipt[name] as JsonObject;
    for (const changed of [
      { extra: true },
      { reason: " " },
      { state: "invalid" },
      { state: "verified", cut: null },
      { state: "pending", cut },
      { cut: { ...cut, revision: -1 } },
    ])
      check({ ...receipt, [name]: { ...facet, ...changed } }, false);
  }
  check({ ...receipt, projection: { state: "not_configured", cut: null } }, false);
  check({ ...receipt, git: { state: "verified", cut, commitSha: "bad" } }, false);
  check({ ...receipt, git: { state: "pending", cut: null, commitSha: "b".repeat(40) } }, false);
  for (const wait of [
    { state: "satisfied", unsatisfied: ["git_verified"] },
    { state: "timed_out", unsatisfied: [] },
    { state: "timed_out", unsatisfied: ["made_up"] },
    { state: "satisfied", unsatisfied: [], extra: true },
  ])
    check({ ...receipt, wait }, false);
});

test("GUI command receipts accept only the declared Fleet version-warning shape", () => {
  const receipt = {
    schema: "command-receipt/v2",
    command: "runtime-cancel",
    ok: true,
    outcome: "applied",
    opId: "fleet-cancel",
    origin: "daemon",
    revision: 3,
    visibility: "center",
    evidence: "cancelled",
    proof: {
      committedRevision: 3,
      appliedCut: 3,
      durable: true,
      canonicalVisible: true,
      worktreeVisible: false,
    },
    versionWarning: {
      centerBuildCommit: "a".repeat(40),
      localBuildCommit: "b".repeat(40),
      upgradeCommand: "ha edge upgrade",
    },
  };
  assert.deepEqual(validateDaemonGuiCommandReceipt(receipt), []);
  assert.ok(
    validateDaemonGuiCommandReceipt({
      ...receipt,
      versionWarning: { ...receipt.versionWarning, upgradeCommand: "ha daemon update" },
    }).length > 0,
  );
  assert.ok(
    validateDaemonGuiCommandReceipt({
      ...receipt,
      versionWarning: { ...receipt.versionWarning, unrelated: true },
    }).length > 0,
  );
});

test("Decision wire fidelity follows the verified worktree cut independently of acceptance", () => {
  const cut = { repoId: "repo", generation: 1, revision: 2, headDigest: `sha256:${"a".repeat(64)}` },
    receipt = {
      schema: "command-receipt/v2",
      command: "decision-propose",
      ok: true,
      opId: "op-2",
      outcome: "applied",
      status: "accepted_durable",
      revision: 2,
      acceptance: {
        storage: "sqlite",
        durability: "local_fsync",
        recordedAt: "2026-09-06T00:00:00Z",
        revisionFrom: 2,
        revisionTo: 2,
        memberOpIds: ["op-2"],
        cut,
      },
      projection: { state: "verified", cut },
      git: { state: "pending", cut: null, commitSha: null },
      worktree: { state: "pending", cut: null },
      replica: { state: "not_configured", cut: null },
      visibility: "center",
      evidence: "decision",
      path: "decisions/decision.md",
      commitSha: null,
      documentSha256: "b".repeat(64),
      consentId: null,
      worktreeVisible: false,
      proof: { committedRevision: 2, appliedCut: 2, durable: true, canonicalVisible: true, worktreeVisible: false },
    };
  assert.deepEqual(validateDaemonGuiCommandReceipt(receipt), []);
  assert.ok(validateDaemonGuiCommandReceipt({ ...receipt, worktreeVisible: true }).length > 0);
  const verified = {
    ...receipt,
    worktreeVisible: true,
    proof: { ...receipt.proof, worktreeVisible: true },
    worktree: { state: "verified", cut },
  };
  assert.deepEqual(validateDaemonGuiCommandReceipt(verified), []);
  for (const wrongCut of [
    { ...cut, revision: 1 },
    { ...cut, repoId: "another" },
  ]) {
    assert.ok(
      validateDaemonGuiCommandReceipt({ ...verified, worktree: { state: "verified", cut: wrongCut } }).length > 0,
    );
    assert.deepEqual(
      validateDaemonGuiCommandReceipt({ ...receipt, worktree: { state: "verified", cut: wrongCut } }),
      [],
    );
  }
});

// runtime-spawn receipts state which instance the selection rule chose. The GUI envelope is a
// named ingress onto that same spawn, so it must accept the field the CLI channel already emits;
// before this was declared the whole receipt failed with "field is not declared".
test("runtime-spawn wire receipts accept the instance selection and reject undeclared extras", () => {
  const receipt = {
    schema: "command-receipt/v2",
    command: "runtime-spawn",
    ok: true,
    opId: "op-spawn-selection",
    outcome: "applied",
    revision: 3,
    runtimeSessionId: "runtime_selection",
    dispatchId: "dispatch_selection",
    evidence: "event-object:op-spawn-selection",
    visibility: "center",
    proof: { committedRevision: 3, appliedCut: 3, durable: true, canonicalVisible: true, worktreeVisible: null },
    webSearch: "disabled",
    runtimeSelection: {
      instanceId: "ds-bailian",
      basis: "exact-model",
      reason:
        "Instance ds-bailian (deepseek-harness) lists the declared model deepseek-v4.1-flash verbatim, " +
        "which ranks ahead of any instance matching it only case-insensitively.",
      model: "deepseek-v4.1-flash",
    },
  };
  assert.deepEqual(validateDaemonGuiCommandReceipt(receipt), []);
  // The selection is optional: a pre-change receipt without it stays valid.
  const { runtimeSelection: _omitted, ...withoutSelection } = receipt;
  assert.deepEqual(validateDaemonGuiCommandReceipt(withoutSelection), []);
  // Declaring one extension field must not open the envelope to arbitrary ones.
  assert.ok(validateDaemonGuiCommandReceipt({ ...receipt, undeclaredRuntimeField: "x" }).length > 0);
});
