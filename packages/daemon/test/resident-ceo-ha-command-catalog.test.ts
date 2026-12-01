// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateResidentCeoHaCommandAuthorization,
  isResidentCeoHaCommandRiskTier,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { daemonProtocolCommands } from "../src/daemon-host/protocol/daemon-protocol-commands.ts";
import {
  residentCeoHaCommandCatalog,
  residentCeoHaCommandCatalogEntry,
  staleResidentCeoRiskDeclarations,
} from "../src/daemon-host/protocol/daemon-protocol-commands-resident-ceo-risk.ts";
import {
  parseResidentCeoTrustedSendersPayload,
  residentCeoHaCommandProtocolLines,
} from "../src/daemon-host/resident-ceo-ha-broker.ts";

test("single-source daemonProtocolCommands has 100% explicit Resident CEO risk tier coverage and zero stale entries", () => {
  const catalog = residentCeoHaCommandCatalog();
  assert.equal(catalog.length, daemonProtocolCommands.length);
  assert.ok(catalog.length > 200, `expected full protocol registry, got ${catalog.length}`);

  const unclassified = catalog.filter((entry) => entry.riskTier === null).map((entry) => entry.command);
  assert.deepEqual(
    unclassified,
    [],
    `Every registered daemonProtocolCommand must declare a Resident CEO risk tier; missing: ${unclassified.join(", ")}`,
  );

  for (const entry of catalog) {
    assert.equal(
      isResidentCeoHaCommandRiskTier(entry.riskTier),
      true,
      `Invalid risk tier for ${entry.command}: ${String(entry.riskTier)}`,
    );
  }

  assert.deepEqual(
    staleResidentCeoRiskDeclarations(),
    [],
    "Declared Resident CEO risk tiers must not contain stale command IDs absent from daemonProtocolCommands.",
  );

  // Critical safety invariants: self-escalation and host-admin commands remain forbidden.
  for (const forbiddenId of [
    "daemon-stop",
    "daemon-start",
    "ceo-config",
    "ceo-chat",
    "ceo-approve",
    "ceo-reject",
    "runtime-run",
    "runtime-batch",
    "script-run",
    "rbac-bootstrap",
    "migrate-storage",
  ]) {
    const entry = residentCeoHaCommandCatalogEntry(forbiddenId);
    assert.ok(entry, `expected ${forbiddenId} in catalog`);
    assert.equal(entry.riskTier, "host_admin_forbidden", `${forbiddenId} must be host_admin_forbidden`);
  }

  // Operational commands for routine coordination and recovery.
  for (const operationalId of [
    "runtime-cancel",
    "task-release",
    "task-start",
    "agent-run",
    "runtime-instance-update",
    "ceo-stop",
    "ceo-start",
  ]) {
    const entry = residentCeoHaCommandCatalogEntry(operationalId);
    assert.ok(entry, `expected ${operationalId} in catalog`);
    assert.equal(entry.riskTier, "operational", `${operationalId} must be operational`);
  }

  // High-impact governance commands require ha-full-trusted or owner approval.
  for (const governanceId of [
    "task-review-consent",
    "task-complete",
    "peer-takeover",
    "task-delete",
    "decision-accept",
  ]) {
    const entry = residentCeoHaCommandCatalogEntry(governanceId);
    assert.ok(entry, `expected ${governanceId} in catalog`);
    assert.equal(entry.riskTier, "high_impact_governance", `${governanceId} must be high_impact_governance`);
  }
});

test("negative control: an unclassified synthetic write command resolves to riskTier=null and fails closed", () => {
  const syntheticCommand = {
    id: "synthetic-unclassified-write",
    commandClass: "repo-write",
    method: "repo.task.run",
    path: ["synthetic", "write"],
    usage: "ha synthetic write",
    phase: "test",
    summary: "Synthetic unclassified write command",
    inputs: [],
  } as unknown as (typeof daemonProtocolCommands)[number];

  const syntheticRegistry = new Map([[syntheticCommand.id, syntheticCommand]]);
  const entry = residentCeoHaCommandCatalogEntry("synthetic-unclassified-write", syntheticRegistry);
  assert.ok(entry);
  assert.equal(entry.riskTier, null);

  const authz = evaluateResidentCeoHaCommandAuthorization({
    approvalGated: true,
    channel: "human-chat",
    actorIsPrincipal: true,
    trust: "ha-full-trusted",
    riskTier: entry.riskTier,
    ownership: "own",
    gateMode: "off",
  });
  assert.equal(authz.decision, "deny");
  if (authz.decision === "deny") {
    assert.equal(authz.code, "resident_ceo_ha_command_unclassified");
  }
});

test("residentCeoHaCommandProtocolLines derives advertised commands directly from the catalog", () => {
  const lines = residentCeoHaCommandProtocolLines();
  const joined = lines.join("\n");
  assert.ok(joined.includes("runtime-cancel"));
  assert.ok(joined.includes("task-release"));
  assert.ok(joined.includes("runtime-instance-update"));
  assert.ok(joined.includes("task-complete"));
  // Forbidden host-admin commands must never be listed as operational or governance.
  const operationalLine = lines.find((line) => line.startsWith("Operational commands")) ?? "";
  const governanceLine = lines.find((line) => line.startsWith("Governance commands")) ?? "";
  assert.equal(operationalLine.includes("daemon-stop"), false);
  assert.equal(governanceLine.includes("daemon-stop"), false);
  assert.equal(operationalLine.includes("ceo-config"), false);
});

test("parseResidentCeoTrustedSendersPayload parses CLI strings and object rows and rejects malformed inputs", () => {
  const codedError = (code: string, message: string) => Object.assign(new Error(message), { code });
  assert.equal(parseResidentCeoTrustedSendersPayload(undefined, codedError), undefined);
  assert.deepEqual(
    parseResidentCeoTrustedSendersPayload(
      ["person_a=ha-operational", { personId: "person_b", trust: "ha-full-trusted" }],
      codedError,
    ),
    [
      { personId: "person_a", trust: "ha-operational" },
      { personId: "person_b", trust: "ha-full-trusted" },
    ],
  );
  assert.throws(() => parseResidentCeoTrustedSendersPayload("not-an-array", codedError), { code: "invalid_field" });
  assert.throws(() => parseResidentCeoTrustedSendersPayload(["person_a=root"], codedError), { code: "invalid_field" });
  assert.throws(() => parseResidentCeoTrustedSendersPayload(["=ha-operational"], codedError), {
    code: "invalid_field",
  });
});
