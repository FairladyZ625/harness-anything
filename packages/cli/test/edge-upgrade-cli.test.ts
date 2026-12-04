// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { EdgeUpgradeReceipt } from "@harness-anything/daemon/internal/client/edge-upgrade";
import {
  readEdgeAutoUpgradePolicy,
  recordBlockedCommitFailure,
} from "@harness-anything/daemon/internal/edge-auto-upgrade-config";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  applyEdgeAutoUpgradeControl,
  parseEdgeAutoUpgradeControl,
  renderEdgeAutoUpgradeReceipt,
} from "../src/daemon/edge-auto-upgrade.ts";
import {
  parseEdgeUpgradeArgs,
  renderEdgeUpgradeReceipt,
  runEdgeUpgradeControl,
} from "../src/daemon/edge-upgrade-control.ts";
import { runDaemonControl } from "../src/daemon/control.ts";
import { cliCapabilities, renderThinHelp } from "../src/cli/thin-command.ts";
import { runDoctor } from "../src/cli/thin-command-doctor.ts";

test("parseEdgeUpgradeArgs parses valid flags and rejects conflicting or unknown options", () => {
  const parsed = parseEdgeUpgradeArgs([
    "edge",
    "upgrade",
    "--to",
    "abcdef123456",
    "--offline",
    "--repo",
    "demo",
    "--json",
  ]);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.args.toRef, "abcdef123456");
    assert.equal(parsed.args.offline, true);
    assert.equal(parsed.args.rollback, false);
    assert.equal(parsed.args.repoId, "demo");
    assert.equal(parsed.args.json, true);
  }

  const conflict = parseEdgeUpgradeArgs(["edge", "upgrade", "--rollback", "--to", "abcdef123456"]);
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.code, "invalid_field");

  const unknown = parseEdgeUpgradeArgs(["edge", "upgrade", "--bogus"]);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, "unknown_field");

  const missing = parseEdgeUpgradeArgs(["edge", "upgrade", "--to"]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "missing_field");

  const validAuto = parseEdgeUpgradeArgs(["edge", "upgrade", "--to", "a".repeat(40), "--auto", "--json"]);
  assert.equal(validAuto.ok, true);
  if (validAuto.ok) assert.equal(validAuto.args.auto, true);

  const invalidAutoShortSha = parseEdgeUpgradeArgs(["edge", "upgrade", "--to", "abcdef1", "--auto"]);
  assert.equal(invalidAutoShortSha.ok, false);
  if (!invalidAutoShortSha.ok) assert.equal(invalidAutoShortSha.code, "invalid_field");

  const autoRollbackConflict = parseEdgeUpgradeArgs(["edge", "upgrade", "--auto", "--rollback"]);
  assert.equal(autoRollbackConflict.ok, false);
  if (!autoRollbackConflict.ok) assert.equal(autoRollbackConflict.code, "invalid_field");
});

test("ha edge upgrade is declared in CLI capabilities, help, and doctor command validation", (t) => {
  assert.ok(cliCapabilities.edge?.includes("edge-upgrade"));
  assert.ok(cliCapabilities.edge?.includes("edge-auto-upgrade"));
  assert.ok(cliCapabilities.edge?.includes("edge-join"));
  const help = renderThinHelp([], "edge");
  assert.match(help, /ha edge upgrade/u);
  assert.match(help, /ha edge auto-upgrade/u);

  const root = mkdtempSync(path.join(tmpdir(), "ha-doctor-edge-upgrade-"));
  t.after(() => removeTempRepository(root));
  mkdirSync(path.join(root, "docs-release"), { recursive: true });
  writeFileSync(
    path.join(root, "docs-release", "edge.md"),
    "Run `ha edge upgrade`, `ha edge upgrade --to abcdef123456`, `ha edge upgrade --rollback`, or `ha edge auto-upgrade status` / `ha edge auto-upgrade enable` / `ha edge auto-upgrade disable` / `ha edge auto-upgrade unblock`.\n",
  );
  const report = runDoctor(root);
  assert.equal(report.checked, 7);
  assert.deepEqual(report.findings, []);
});

test("runEdgeUpgradeControl emits structured JSON receipt and renders readable text", async () => {
  const sample: EdgeUpgradeReceipt = {
    schema: "edge-upgrade-receipt/v1",
    ok: true,
    command: "edge-upgrade",
    outcome: "upgraded",
    installRoot: "/tmp/install",
    repoId: "demo",
    fromCommit: "a".repeat(40),
    toCommit: "b".repeat(40),
    targetCommit: "b".repeat(40),
    daemonPid: 4321,
    daemonBuildId: "b".repeat(40),
    daemonRestarted: true,
    syncedRepos: [{ repoId: "demo", revision: 99, lagRevisions: 0, mirrorOutcome: "materialized" }],
    rolledBack: false,
    guiRestartRequired: true,
  };
  let emitted: Record<string, unknown> | null = null;
  const code = await runEdgeUpgradeControl(
    ["edge", "upgrade", "--json"],
    "/tmp/user",
    "default",
    "/tmp/work",
    (receipt, exitCode) => {
      emitted = receipt;
      return exitCode;
    },
    async () => sample,
  );
  assert.equal(code, 0);
  assert.equal(emitted?.["outcome"], "upgraded");

  const text = renderEdgeUpgradeReceipt(sample);
  assert.match(text, /edge-upgrade: upgraded/u);
  assert.match(text, /sync: repo=demo revision=99/u);
  assert.match(text, /ha gui/u);
});

test("execution credentials cannot invoke ha edge upgrade", async () => {
  const prev = process.env.HARNESS_EXECUTION_CREDENTIAL;
  process.env.HARNESS_EXECUTION_CREDENTIAL = "exec-cred-token";
  let emitted: Record<string, unknown> | null = null;
  try {
    const code = await runDaemonControl(["edge", "upgrade", "--json"], (receipt) => {
      emitted = receipt;
    });
    assert.equal(code, 1);
    assert.equal(emitted?.["code"], "execution_credential_rejected");
  } finally {
    if (prev === undefined) delete process.env.HARNESS_EXECUTION_CREDENTIAL;
    else process.env.HARNESS_EXECUTION_CREDENTIAL = prev;
  }
});

test("ha edge auto-upgrade CLI parses, configures offline/online state, unblocks commits, and refuses execution credentials", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-cli-edge-auto-upgrade-"));
  t.after(() => removeTempRepository(userRoot));

  const badOp = parseEdgeAutoUpgradeControl(["unknown"]);
  assert.equal(typeof badOp, "string");
  const badDelay = parseEdgeAutoUpgradeControl(["enable", "--delay-ms", "-1"]);
  assert.equal(typeof badDelay, "string");
  const badCommit = parseEdgeAutoUpgradeControl(["unblock", "--commit", "not-hex"]);
  assert.equal(typeof badCommit, "string");

  const enableParsed = parseEdgeAutoUpgradeControl(["enable", "--delay-ms", "2500", "--json"]);
  assert.equal(typeof enableParsed, "object");
  if (typeof enableParsed === "string") return;
  const enabled = await applyEdgeAutoUpgradeControl(enableParsed, userRoot);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.stabilizeDelayMs, 2500);
  assert.equal(readEdgeAutoUpgradePolicy(userRoot).policy.enabled, true);

  const commit = "c".repeat(40);
  recordBlockedCommitFailure(userRoot, {
    targetCommit: commit,
    code: "edge_upgrade_sync_failed",
    hint: "sync failed",
    hardBlocked: true,
    outcome: "rolled_back",
  });
  const statusReceipt = await applyEdgeAutoUpgradeControl({ operation: "status" }, userRoot);
  assert.equal((statusReceipt.blockedCommits as unknown[]).length, 1);
  assert.match(renderEdgeAutoUpgradeReceipt(statusReceipt), /blocked: commit=cccccccccccc/u);

  const unblocked = await applyEdgeAutoUpgradeControl({ operation: "unblock", commit: commit.slice(0, 12) }, userRoot);
  assert.deepEqual(unblocked.unblockedCommits, [commit]);
  assert.equal(readEdgeAutoUpgradePolicy(userRoot).policy.blockedCommits.length, 0);

  const disabled = await applyEdgeAutoUpgradeControl({ operation: "disable" }, userRoot);
  assert.equal(disabled.enabled, false);

  const prev = process.env.HARNESS_EXECUTION_CREDENTIAL;
  process.env.HARNESS_EXECUTION_CREDENTIAL = "exec-cred-token";
  let emitted: Record<string, unknown> | null = null;
  try {
    const code = await runDaemonControl(["edge", "auto-upgrade", "enable", "--json"], (receipt) => {
      emitted = receipt;
    });
    assert.equal(code, 1);
    assert.equal(emitted?.["code"], "execution_credential_rejected");
  } finally {
    if (prev === undefined) delete process.env.HARNESS_EXECUTION_CREDENTIAL;
    else process.env.HARNESS_EXECUTION_CREDENTIAL = prev;
  }
});
