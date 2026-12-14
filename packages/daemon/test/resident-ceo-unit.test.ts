// harness-test-tier: fast
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createResidentCeoProfile,
  evaluateResidentCeoHaCommandAuthorization,
  isResidentCeoHaCommandRiskTier,
  RESIDENT_CEO_MAX_HEARTBEAT_HISTORY,
  type ResidentCeoHistoryEntry,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { daemonProtocolCommands } from "../src/daemon-host/protocol/daemon-protocol-commands.ts";
import {
  residentCeoHaCommandCatalog,
  residentCeoHaCommandCatalogEntry,
  staleResidentCeoRiskDeclarations,
} from "../src/daemon-host/protocol/daemon-protocol-commands-resident-ceo-risk.ts";
import { validateCatalogActionPayload } from "../src/daemon-host/protocol/daemon-protocol-validate-task.ts";
import {
  buildResidentCeoApprovalGateState,
  makeResidentCeoDelegationExecutor,
} from "../src/daemon-host/resident-ceo-delegation.ts";
import {
  buildResidentCeoHumanChatPrompt,
  buildResidentCeoReadFollowupPrompt,
  mergeResidentCeoExecutionSummaries,
  RESIDENT_CEO_MAX_DELEGATION_TURNS,
  RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS,
  settleResidentCeoHumanChatTurn,
  shouldContinueResidentCeoDelegationReadFollowup,
} from "../src/daemon-host/resident-ceo-action-executor.ts";
import {
  isResidentCeoAcceptedWriteOutcome,
  makeResidentCeoHaBroker,
  parseResidentCeoTrustedSendersPayload,
  residentCeoHaCommandProtocolLines,
  residentCeoReceiptFailureMessage,
  type ResidentCeoHaBrokerBridge,
} from "../src/daemon-host/resident-ceo-ha-broker.ts";
import { openResidentCeoHistoryStore } from "../src/daemon-host/resident-ceo-history-store.ts";
import { openResidentCeoProfileStore } from "../src/daemon-host/resident-ceo-profile-store.ts";
import type { DaemonAuthenticationContext } from "../src/daemon-host/transport/auth-context.ts";

const codedError = (code: string, message: string) => Object.assign(new Error(message), { code });
const unixAuth = { transportKind: "unix-socket" } as DaemonAuthenticationContext;

function makeStubBrokerHost(
  overrides: Partial<ResidentCeoHaBrokerBridge["host"]> = {},
): ResidentCeoHaBrokerBridge["host"] {
  return {
    run: async () => ({ outcome: "applied", evidence: "{}" }) as never,
    read: async () => ({ ok: true }) as never,
    spawnRuntime: async () => ({ runtimeSessionId: "rt_1" }),
    cancelRuntime: async () => ({ ok: true }),
    residentCeo: async () => ({ ok: true }),
    runtimeInstance: async () => ({ ok: true }),
    ...overrides,
  };
}

function historyEntry(input: {
  readonly wakeId: string;
  readonly cause: ResidentCeoHistoryEntry["cause"];
  readonly requestedAt: string;
  readonly status?: ResidentCeoHistoryEntry["status"];
  readonly requestText?: string | null;
  readonly responseText?: string | null;
  readonly detail?: string | null;
}): ResidentCeoHistoryEntry {
  return {
    wakeId: input.wakeId,
    cause: input.cause,
    requestedAt: input.requestedAt,
    completedAt: input.status === "running" ? null : input.requestedAt,
    status: input.status ?? "succeeded",
    runtimeSessionId: input.cause === "heartbeat" ? null : `session-${input.wakeId}`,
    requestText: input.requestText ?? null,
    responseText: input.responseText ?? null,
    detail: input.detail ?? null,
  };
}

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

  for (const forbiddenId of [
    "daemon-stop",
    "daemon-start",
    "daemon-service-status",
    "ceo-config",
    "ceo-chat",
    "ceo-approve",
    "ceo-reject",
    "runtime-run",
    "runtime-batch",
    "script-run",
    "rbac-bootstrap",
    "edge-auto-upgrade",
    "migrate-storage",
    "kb-import",
  ]) {
    const entry = residentCeoHaCommandCatalogEntry(forbiddenId);
    assert.ok(entry, `expected ${forbiddenId} in catalog`);
    assert.equal(entry.riskTier, "host_admin_forbidden", `${forbiddenId} must be host_admin_forbidden`);
  }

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

  for (const governanceId of [
    "task-review-consent",
    "task-complete",
    "peer-takeover",
    "task-delete",
    "decision-accept",
    "agent-rollback",
  ]) {
    const entry = residentCeoHaCommandCatalogEntry(governanceId);
    assert.ok(entry, `expected ${governanceId} in catalog`);
    assert.equal(entry.riskTier, "high_impact_governance", `${governanceId} must be high_impact_governance`);
  }

  for (const readOnlyId of ["task-dispatches", "task-list", "peer-inbox", "daemon-status", "preset-list"]) {
    const entry = residentCeoHaCommandCatalogEntry(readOnlyId);
    assert.ok(entry, `expected ${readOnlyId} in catalog`);
    assert.equal(entry.riskTier, "read_only", `${readOnlyId} must be explicitly declared read_only`);
  }
});

test("negative control: an unclassified synthetic repo-read command resolves to riskTier=null, is unroutable, and fails closed", async () => {
  const syntheticRead = {
    id: "synthetic-unclassified-read",
    commandClass: "repo-read",
    method: "repo.task.dispatches",
    path: ["synthetic", "read"],
    usage: "ha synthetic read",
    phase: "test",
    summary: "Synthetic unclassified repo-read command",
    inputs: [],
  } as unknown as (typeof daemonProtocolCommands)[number];

  const syntheticRegistry = new Map([[syntheticRead.id, syntheticRead]]);
  const lookup = (commandId: string) => residentCeoHaCommandCatalogEntry(commandId, syntheticRegistry);
  const entry = lookup("synthetic-unclassified-read");
  assert.ok(entry);
  assert.equal(entry.riskTier, null);

  const broker = makeResidentCeoHaBroker({ host: makeStubBrokerHost(), codedError }, "repo_1", unixAuth, lookup);

  const prep = await broker.prepare({
    command: "synthetic-unclassified-read",
    args: {},
    principalPersonId: "person_owner",
  });
  assert.equal(prep.known, true);
  assert.equal(prep.riskTier, null);
  assert.equal(prep.routable, false);

  await assert.rejects(
    () => broker.execute({ command: "synthetic-unclassified-read", args: {}, idempotencyKey: "deny-read-1" }),
    { code: "resident_ceo_ha_command_unroutable" },
  );

  for (const scenario of [
    { channel: "peer-request" as const, actorIsPrincipal: false, trust: "delegation-only" as const },
    { channel: "human-chat" as const, actorIsPrincipal: true, trust: "ha-full-trusted" as const },
  ]) {
    const authz = evaluateResidentCeoHaCommandAuthorization({
      approvalGated: true,
      channel: scenario.channel,
      actorIsPrincipal: scenario.actorIsPrincipal,
      trust: scenario.trust,
      riskTier: entry.riskTier,
      ownership: "none",
      gateMode: "off",
    });
    assert.equal(authz.decision, "deny");
    if (authz.decision === "deny") {
      assert.equal(authz.code, "resident_ceo_ha_command_unclassified");
    }
  }
});

test("broker task-release treats already-released executed task as truthful no_changes while keeping lease_not_found for never-started tasks", async () => {
  const snapshots: Record<string, { readonly executions: readonly unknown[]; readonly lease: unknown }> = {
    task_settled: { executions: [{ executionId: "exe_1" }], lease: null },
    task_planned: { executions: [], lease: null },
  };
  const host = makeStubBrokerHost({
    run: async (_repoId, action) => {
      if (action.kind === "task-release") {
        return {
          outcome: "op_rejected",
          code: "lease_not_found",
          rejectionExplanation: `Start task ${String(action.taskId)} before releasing its lease.`,
        } as never;
      }
      if (action.kind === "task-show") {
        const snap = snapshots[String(action.taskId)];
        return {
          outcome: "applied",
          evidence: JSON.stringify({ task: { taskId: action.taskId }, ...snap }),
        } as never;
      }
      return { outcome: "applied", evidence: "{}" } as never;
    },
  });
  const broker = makeResidentCeoHaBroker({ host, codedError }, "repo_1", unixAuth);

  const settled = await broker.execute({
    command: "task-release",
    args: { taskId: "task_settled", reason: "Post-cancel release" },
    idempotencyKey: "rel-settled",
  });
  assert.equal(settled.taskId, "task_settled");
  assert.equal(settled.resultRef, "task/task_settled");
  assert.ok(settled.detail.includes("no_changes") && settled.detail.includes("lease already released"), settled.detail);

  await assert.rejects(
    () =>
      broker.execute({
        command: "task-release",
        args: { taskId: "task_planned", reason: "Never started" },
        idempotencyKey: "rel-planned",
      }),
    { code: "lease_not_found" },
  );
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
  const operationalLine = lines.find((line) => line.startsWith("Operational commands")) ?? "";
  const governanceLine = lines.find((line) => line.startsWith("Governance commands")) ?? "";
  assert.equal(operationalLine.includes("daemon-stop"), false);
  assert.equal(governanceLine.includes("daemon-stop"), false);
  assert.equal(operationalLine.includes("ceo-config"), false);
});

test("parseResidentCeoTrustedSendersPayload parses CLI strings and object rows and rejects malformed inputs", () => {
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

test("single-source broker route coverage: 100% of non-internal non-forbidden commands are routable and all internal/forbidden commands fail closed", async () => {
  const calls: { readonly surface: string; readonly detail: Record<string, unknown> }[] = [];
  const host: ResidentCeoHaBrokerBridge["host"] = {
    run: async (repoId, action) => {
      calls.push({ surface: "run", detail: { repoId, action } });
      return { outcome: "applied", evidence: JSON.stringify({ ok: true, kind: action.kind }) } as never;
    },
    read: async (repoId, method, payload) => {
      calls.push({ surface: "read", detail: { repoId, method, payload } });
      if (method === "repo.agenda.read")
        return {
          summary: "Agenda rows ".repeat(200),
          awaitingAdjudication: [{ taskId: "task_owner_action", title: "Owner action remains readable" }],
          surfaceOverlaps: Array.from({ length: 12 }, (_, index) => ({
            taskId: `task_left_${index}`,
            title: `Long left task title ${index} ${"details ".repeat(8)}`,
            status: "active",
            targetTaskId: `task_right_${index}`,
            targetTitle: `Long right task title ${index} ${"details ".repeat(8)}`,
            paths: [`packages/shared-${index}/long-source-file.ts`],
            confidence: "high",
          })),
          surfaceOverlapsTruncated: true,
        } as never;
      return { ok: true, method } as never;
    },
    spawnRuntime: async (repoId, payload) => {
      calls.push({ surface: "spawnRuntime", detail: { repoId, payload } });
      return { runtimeSessionId: "rt_1" };
    },
    cancelRuntime: async (repoId, payload) => {
      calls.push({ surface: "cancelRuntime", detail: { repoId, payload } });
      return { ok: true };
    },
    steerRuntime: async (repoId, payload) => {
      calls.push({ surface: "steerRuntime", detail: { repoId, payload } });
      return { ok: true };
    },
    handoffRuntime: async (repoId, payload) => {
      calls.push({ surface: "handoffRuntime", detail: { repoId, payload } });
      return { ok: true };
    },
    residentCeo: async (repoId, operation, payload) => {
      calls.push({ surface: "residentCeo", detail: { repoId, operation, payload } });
      return { ok: true, summary: `ceo-${operation}` };
    },
    runtimeInstance: async (method, payload, _auth, repoId) => {
      calls.push({ surface: "runtimeInstance", detail: { method, payload, repoId } });
      return { ok: true, summary: method };
    },
    decisionProvider: async (method, payload) => {
      calls.push({ surface: "decisionProvider", detail: { method, payload } });
      return { ok: true, method };
    },
    status: () => {
      calls.push({ surface: "status", detail: {} });
      return {
        daemonId: "d1",
        pid: 1,
        startedAt: "2026-12-01T00:00:00.000Z",
        entry: "dev",
        build: { commit: "abc", version: "0.1.0" },
        connections: [],
        repos: [],
        summary: "daemon healthy",
      } as never;
    },
    configureNodeAutoClaim: async (policy) => {
      calls.push({ surface: "configureNodeAutoClaim", detail: { policy } });
      return { ok: true };
    },
  };
  const broker = makeResidentCeoHaBroker({ host, codedError }, "repo_1", unixAuth);

  const catalog = residentCeoHaCommandCatalog();
  const unroutableBrokerable: string[] = [];
  const leakedDenied: string[] = [];

  for (const entry of catalog) {
    const prep = await broker.prepare({ command: entry.command, args: {}, principalPersonId: "person_owner" });
    if (entry.internal || entry.riskTier === "host_admin_forbidden") {
      if (prep.routable) leakedDenied.push(`${entry.command} (${entry.method})`);
      await assert.rejects(
        () => broker.execute({ command: entry.command, args: {}, idempotencyKey: `deny-${entry.command}` }),
        { code: "resident_ceo_ha_command_unroutable" },
        `Denied command ${entry.command} must fail closed on direct execute`,
      );
    } else {
      if (!prep.routable) unroutableBrokerable.push(`${entry.command} (${entry.method})`);
    }
  }

  assert.deepEqual(
    unroutableBrokerable,
    [],
    `Every non-internal, non-host_admin_forbidden command must have a real broker route; unroutable: ${unroutableBrokerable.join(", ")}`,
  );
  assert.deepEqual(
    leakedDenied,
    [],
    `Internal and host_admin_forbidden commands must never be routable: ${leakedDenied.join(", ")}`,
  );

  calls.length = 0;
  await broker.execute({
    command: "task-witness-run",
    args: { taskId: "task_1", executionId: "exe_1", gateId: "g1" },
    idempotencyKey: "k1",
  });
  await broker.execute({
    command: "dossier-synthesize",
    args: { slotId: "slot_1", expectedWatermark: 1, watermark: 2, body: "summary" },
    idempotencyKey: "k2",
  });
  await broker.execute({ command: "task-dispatches", args: { taskId: "task_1" }, idempotencyKey: "k3" });
  await broker.execute({ command: "preset-list", args: {}, idempotencyKey: "k4" });
  await broker.execute({ command: "event-subscribe", args: { afterRevision: 0, limit: 10 }, idempotencyKey: "k5" });
  await broker.execute({ command: "provider-list", args: {}, idempotencyKey: "k6" });
  await broker.execute({ command: "provider-show", args: { providerId: "decider-1" }, idempotencyKey: "k7" });
  const daemonStatus = await broker.execute({ command: "daemon-status", args: {}, idempotencyKey: "k8" });
  await broker.execute({
    command: "daemon-node-auto-claim",
    args: { policy: { enabled: false } },
    idempotencyKey: "k9",
  });
  await broker.execute({
    command: "runtime-handoff-export",
    args: { dispatchId: "dispatch_1" },
    idempotencyKey: "k10",
  });
  await broker.execute({ command: "vertical-list", args: {}, idempotencyKey: "k11" });
  await broker.execute({ command: "template-list", args: {}, idempotencyKey: "k12" });
  await broker.execute({ command: "script-list", args: {}, idempotencyKey: "k13" });
  await broker.execute({ command: "work-create", args: { title: "Work A" }, idempotencyKey: "k14" });

  assert.equal(daemonStatus.detail, "daemon-status: daemon healthy");
  assert.deepEqual(
    calls.map((c) => c.surface),
    [
      "run",
      "run",
      "read",
      "run",
      "read",
      "decisionProvider",
      "decisionProvider",
      "status",
      "configureNodeAutoClaim",
      "handoffRuntime",
      "run",
      "run",
      "run",
      "run",
    ],
  );
  assert.equal((calls[0]!.detail.action as { kind: string }).kind, "task-witness-run");
  assert.equal((calls[1]!.detail.action as { kind: string }).kind, "dossier-synthesize");
  assert.equal(calls[2]!.detail.method, "repo.task.dispatches");
  assert.equal((calls[3]!.detail.action as { kind: string }).kind, "preset-list");
  assert.equal(calls[4]!.detail.method, "repo.events.read");
  assert.equal(calls[5]!.detail.method, "daemon.provider.list");
  assert.equal(calls[6]!.detail.method, "daemon.provider.show");
  assert.deepEqual(calls[8]!.detail.policy, { enabled: false });
  assert.equal((calls[9]!.detail.payload as { operation: string }).operation, "export");
  assert.equal((calls[10]!.detail.action as { kind: string }).kind, "vertical-list");
  assert.equal((calls[11]!.detail.action as { kind: string }).kind, "template-list");
  assert.equal((calls[12]!.detail.action as { kind: string }).kind, "script-list");
  assert.equal((calls[13]!.detail.action as { kind: string; taskClass?: string }).taskClass, "work");
  const agenda = await broker.execute({ command: "agenda", args: {}, idempotencyKey: "k15" });
  assert.equal(calls[14]!.detail.method, "repo.agenda.read");
  assert.match(agenda.detail, /^agenda: Agenda rows/u);
  assert.match(agenda.detail, /task_owner_action/u);
  assert.match(agenda.detail, /在制写面重叠/u);
  assert.match(agenda.detail, /task_left_0.*task_right_0.*packages\/shared-0\/long-source-file\.ts/u);
  assert.match(agenda.detail, /重叠摘要已截断/u);
  assert.ok(agenda.detail.length <= 1500);
});

test("controlled PR hosting commands enforce trust tiers, merge-commit guardrails, and receipt summary forwarding", async () => {
  for (const [command, expectedTier] of [
    ["task-pr-status", "read_only"],
    ["task-pr-rerun-failed", "operational"],
    ["task-pr-update-branch", "operational"],
    ["task-land", "high_impact_governance"],
  ] as const) {
    const entry = residentCeoHaCommandCatalogEntry(command);
    assert.ok(entry, `expected ${command} in catalog`);
    assert.equal(entry.riskTier, expectedTier, `${command} must have riskTier=${expectedTier}`);
  }

  const cases = [
    { trust: "delegation-only" as const, tier: "read_only" as const, decision: "execute" },
    { trust: "delegation-only" as const, tier: "operational" as const, decision: "propose" },
    { trust: "ha-operational" as const, tier: "operational" as const, decision: "execute" },
    { trust: "ha-operational" as const, tier: "high_impact_governance" as const, decision: "propose" },
    { trust: "ha-full-trusted" as const, tier: "high_impact_governance" as const, decision: "execute" },
  ] as const;
  for (const row of cases) {
    const authz = evaluateResidentCeoHaCommandAuthorization({
      approvalGated: true,
      channel: "peer-request",
      actorIsPrincipal: false,
      trust: row.trust,
      riskTier: row.tier,
      ownership: "own",
      gateMode: "off",
    });
    assert.equal(authz.decision, row.decision, JSON.stringify(row));
  }

  const invalidPayloadErrors = validateCatalogActionPayload({
    payload: {
      action: { kind: "task-land", taskId: "task_abc", mergeMethod: "squash" },
    },
  });
  assert.ok(invalidPayloadErrors.length > 0, "validateCatalogActionPayload must reject mergeMethod");

  const host = makeStubBrokerHost({
    run: async (_repoId, action) => {
      if (action.kind === "task-pr-status") {
        return {
          outcome: "applied",
          evidence: JSON.stringify({
            state: "OPEN",
            mergeability: "CLEAN",
            checks: { passed: 2, failed: 0, pending: 0 },
          }),
        } as never;
      }
      return {
        outcome: "applied",
        evidence: JSON.stringify({ ok: true }),
        summary: `Landed PR #42 (${"a".repeat(40)}) via merge-commit and completed task ${String(action.taskId)}.`,
      } as never;
    },
  });
  const broker = makeResidentCeoHaBroker({ host, codedError }, "repo_1", unixAuth);

  for (const [index, forbidden] of [
    { squash: true },
    { rebase: true },
    { mergeMethod: "squash" },
    { force: true },
  ].entries()) {
    const prep = await broker.prepare({
      command: "task-land",
      args: { taskId: "task_abc", ...forbidden },
      principalPersonId: "person_owner",
    });
    assert.ok(prep.argErrors.length > 0, `task-land with ${JSON.stringify(forbidden)} must report argErrors`);
    assert.match(prep.argErrors.join(" "), /accepts only|does not accept/u);
    await assert.rejects(
      () =>
        broker.execute({
          command: "task-land",
          args: { taskId: "task_abc", ...forbidden },
          idempotencyKey: `forbid-${index}`,
        }),
      /accepts only|does not accept/u,
    );
  }

  const landed = await broker.execute({
    command: "task-land",
    args: { taskId: "task_abc" },
    idempotencyKey: "land-summary-1",
  });
  assert.match(landed.detail, /Landed PR #42/u);
  assert.match(landed.detail, /a{40}/u);

  const lines = residentCeoHaCommandProtocolLines().join("\n");
  assert.match(lines, /task-pr-status/u);
  assert.match(lines, /task-pr-rerun-failed/u);
  assert.match(lines, /task-pr-update-branch/u);
  assert.match(lines, /task-land/u);

  const gateState = buildResidentCeoApprovalGateState({
    profile: { personId: "person_owner" } as never,
    proposal: {
      proposalId: "prop_land_1",
      kind: "ha_command",
      summary: "Land approved PR",
      haCommand: { command: "task-land", args: { taskId: "task_abc" } },
      rationale: "Green CI and approved review",
    } as never,
    mode: "secondary-guard",
    verifiedTaskContext: null,
  });
  assert.match(gateState, /LEDGER VERIFICATION UNAVAILABLE/u);
});

test("openResidentCeoHistoryStore splits segmented conversations from bounded heartbeats across restarts", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-history-store-"));
  const rootDir = path.join(parent, "repo");
  try {
    const store = openResidentCeoHistoryStore({ rootDir });
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");

    for (let i = 1; i <= 230; i += 1) {
      const wakeId = `conv-${i}`;
      const ts = new Date(baseMs + i * 1_000).toISOString();
      await store.appendOrUpdate(
        "person_owner",
        historyEntry({
          wakeId,
          cause: i % 5 === 0 ? "peer-request" : "human-chat",
          requestedAt: ts,
          status: "running",
          requestText: `Question ${i}`,
        }),
      );
      await store.appendOrUpdate(
        "person_owner",
        historyEntry({
          wakeId,
          cause: i % 5 === 0 ? "peer-request" : "human-chat",
          requestedAt: ts,
          status: "succeeded",
          requestText: `Question ${i}`,
          responseText: `Answer ${i}`,
        }),
      );
    }

    for (let h = 1; h <= 550; h += 1) {
      const ts = new Date(baseMs + (500 + h) * 1_000).toISOString();
      await store.appendOrUpdate(
        "person_owner",
        historyEntry({
          wakeId: `hb-${h}`,
          cause: "heartbeat",
          requestedAt: ts,
          detail: `Inbox checked #${h}`,
        }),
      );
    }

    const convDir = path.join(rootDir, ".harness", "runtime", "resident-ceo", "person_owner", "conversations");
    assert.equal(existsSync(convDir), true);
    assert.equal(readdirSync(convDir).filter((f) => f.endsWith(".jsonl")).length, 3);

    const reopened = openResidentCeoHistoryStore({ rootDir });
    const page1 = await reopened.queryPage("person_owner", { limit: 50 });
    assert.equal(page1.entries.length, 50);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);
    assert.equal(page1.entries[0]?.wakeId, "conv-181");
    assert.equal(page1.entries[49]?.wakeId, "conv-230");

    await reopened.appendOrUpdate(
      "person_owner",
      historyEntry({
        wakeId: "conv-231",
        cause: "human-chat",
        requestedAt: new Date(baseMs + 2_000_000).toISOString(),
        requestText: "Question 231",
        responseText: "Answer 231",
      }),
    );

    const collectedOlder: string[][] = [];
    let cursor: string | null = page1.nextCursor;
    while (cursor !== null) {
      const next = await reopened.queryPage("person_owner", { limit: 45, cursor });
      collectedOlder.push(next.entries.map((item) => item.wakeId));
      cursor = next.hasMore ? next.nextCursor : null;
    }
    const allIds = [...collectedOlder.reverse().flat(), ...page1.entries.map((item) => item.wakeId)];
    assert.equal(allIds.length, 230);
    assert.equal(new Set(allIds).size, 230);
    assert.equal(allIds[0], "conv-1");
    assert.equal(allIds[229], "conv-230");

    const hbPage = await reopened.queryPage("person_owner", { cause: "heartbeat", limit: 100 });
    assert.equal(hbPage.entries.length, RESIDENT_CEO_MAX_HEARTBEAT_HISTORY);
    assert.equal(hbPage.hasMore, false);
    assert.equal(hbPage.entries[0]?.wakeId, "hb-451");
    assert.equal(hbPage.entries[99]?.wakeId, "hb-550");

    const allPage = await reopened.queryPage("person_owner", { cause: "all", limit: 10 });
    assert.equal(allPage.entries.at(-1)?.wakeId, "conv-231");
    assert.equal(
      allPage.entries.some((item) => item.cause === "heartbeat"),
      true,
    );
  } finally {
    removeTempRepository(parent);
  }
});

test("openResidentCeoHistoryStore handles idempotent legacy import and mid-pagination migration cursor", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-legacy-migrate-"));
  const rootDir = path.join(parent, "repo");
  try {
    const store = openResidentCeoHistoryStore({ rootDir });
    const legacy: ResidentCeoHistoryEntry[] = [
      historyEntry({
        wakeId: "leg-1",
        cause: "human-chat",
        requestedAt: "2026-11-28T00:00:00.000Z",
        requestText: "Q1",
        responseText: "A1",
      }),
      historyEntry({
        wakeId: "leg-2",
        cause: "peer-request",
        requestedAt: "2026-11-28T00:01:00.000Z",
        requestText: "Q2",
        responseText: "A2",
      }),
      historyEntry({
        wakeId: "leg-3",
        cause: "human-chat",
        requestedAt: "2026-11-28T00:02:00.000Z",
        requestText: "Q3",
        responseText: "A3",
      }),
    ];

    const p1 = await store.queryPage("person_owner", { limit: 2, legacyEntries: legacy });
    assert.deepEqual(
      p1.entries.map((item) => item.wakeId),
      ["leg-2", "leg-3"],
    );
    assert.equal(p1.hasMore, true);
    assert.ok(p1.nextCursor);

    await store.importLegacyEntries?.("person_owner", legacy);
    await store.importLegacyEntries?.("person_owner", legacy);

    const p2 = await store.queryPage("person_owner", { limit: 2, cursor: p1.nextCursor });
    assert.deepEqual(
      p2.entries.map((item) => item.wakeId),
      ["leg-1"],
    );
    assert.equal(p2.hasMore, false);
    assert.equal(p2.nextCursor, null);
  } finally {
    removeTempRepository(parent);
  }
});

test("resident CEO profiles persist through the supplied repository-writer settings boundary", async () => {
  let serialized: string | undefined;
  const writes: string[] = [];
  const store = openResidentCeoProfileStore({
    key: "repo-a",
    readSerialized: async () => serialized,
    writeSerialized: async (value) => {
      writes.push(value);
      serialized = value;
    },
  });
  const profile = createResidentCeoProfile(
    {
      principalPersonId: "person_owner",
      runtimeInstanceId: "instance-one",
      model: "model-a",
      heartbeatIntervalSec: 60,
    },
    "2026-11-24T00:00:00.000Z",
  );
  await store.write(profile, null);
  assert.deepEqual(await store.read("person_owner"), profile);
  assert.equal(writes.length, 1);
  await assert.rejects(store.write({ ...profile, model: "model-b" }, null), /changed before write/u);
});

test("resident CEO profile store loads legacy JSON without rotation fields", async () => {
  const legacy = createResidentCeoProfile(
    {
      principalPersonId: "person_legacy",
      runtimeInstanceId: "instance-one",
      model: "model-a",
      heartbeatIntervalSec: 60,
    },
    "2026-11-24T00:00:00.000Z",
  );
  const legacyFields = new Set([
    "sessionIdleRotateSec",
    "sessionMaxInputTokens",
    "sessionMaxTurns",
    "sessionStartedAt",
    "sessionTurnCount",
    "lastInputTokens",
    "lastCachedInputTokens",
    "lastRotationReason",
  ]);
  const legacyShape = Object.fromEntries(Object.entries(legacy).filter(([field]) => !legacyFields.has(field)));
  let serialized = JSON.stringify({ person_legacy: legacyShape });
  const store = openResidentCeoProfileStore({
    key: "legacy-profile",
    readSerialized: async () => serialized,
    writeSerialized: async (value) => {
      serialized = value;
    },
  });
  const loaded = await store.read("person_legacy");
  assert.equal(loaded?.persistentSessionId, null);
  assert.equal(loaded?.sessionIdleRotateSec, undefined);
});

test("resident CEO profile writes preserve concurrent principals in one repository settings record", async () => {
  let serialized: string | undefined;
  const callbacks = {
    key: "repo-concurrent",
    readSerialized: async () => serialized,
    writeSerialized: async (value: string) => {
      serialized = value;
    },
  };
  const firstStore = openResidentCeoProfileStore(callbacks),
    secondStore = openResidentCeoProfileStore(callbacks),
    owner = createResidentCeoProfile(
      {
        principalPersonId: "person_owner",
        runtimeInstanceId: "instance-one",
        model: "model-a",
        heartbeatIntervalSec: 60,
      },
      "2026-11-24T00:00:00.000Z",
    ),
    peer = createResidentCeoProfile(
      {
        principalPersonId: "person_peer",
        runtimeInstanceId: "instance-two",
        model: "model-b",
        heartbeatIntervalSec: 90,
      },
      "2026-11-24T00:00:01.000Z",
    );
  await Promise.all([firstStore.write(owner, null), secondStore.write(peer, null)]);
  assert.deepEqual(await firstStore.read("person_owner"), owner);
  assert.deepEqual(await firstStore.read("person_peer"), peer);
});

test("buildResidentCeoHumanChatPrompt distinguishes external delegation trust/Read-Then-Act guidance from human-chat", () => {
  const profile = createResidentCeoProfile(
    {
      principalPersonId: "person_owner",
      runtimeInstanceId: "instance-one",
      model: "model-a",
      heartbeatIntervalSec: 0,
      executionPolicy: "approval-gated",
      defaultWorkId: "work_1",
      defaultAgentId: "agent_1",
    },
    "2026-12-14T00:00:00.000Z",
  );
  const externalPrompt = buildResidentCeoHumanChatPrompt(profile, "Investigate and fix bug X", true);
  assert.equal(externalPrompt.includes("owner-direct auto-executed on human-chat"), false);
  assert.match(externalPrompt, /auto-executed for trusted senders under delegation trust\/gate policy/u);
  assert.match(externalPrompt, /Delegation Read-Then-Act:.*up to 3 turns total/u);
  assert.match(externalPrompt, /External delegation \(sender trust policy applies\):\nInvestigate and fix bug X$/u);

  const humanPrompt = buildResidentCeoHumanChatPrompt(profile, "Check status", false);
  assert.match(humanPrompt, /owner-direct auto-executed on human-chat/u);
  assert.equal(humanPrompt.includes("Delegation Read-Then-Act:"), false);
});

test("shouldContinueResidentCeoDelegationReadFollowup allows read_only executed/failed and enforces channel, turn cap, and security negative controls", () => {
  const readOk = {
    tier: "ha_command" as const,
    actionKind: "task-list",
    riskTier: "read_only" as const,
    outcome: "executed" as const,
    approvalMode: "allowlist-auto" as const,
    targetRef: null,
    resultRef: null,
    proposalId: null,
    errorCode: null,
    detail: "task-list: []",
  };
  const readFailed = {
    tier: "ha_command" as const,
    actionKind: "work-show",
    riskTier: "read_only" as const,
    outcome: "failed" as const,
    approvalMode: "allowlist-auto" as const,
    targetRef: null,
    resultRef: null,
    proposalId: null,
    errorCode: "invalid_command",
    detail: "taskId is required.",
  };
  assert.equal(
    shouldContinueResidentCeoDelegationReadFollowup({
      cause: "delegation",
      roundIndex: 0,
      actionReceipts: [readOk],
    }),
    true,
  );
  assert.equal(
    shouldContinueResidentCeoDelegationReadFollowup({
      cause: "delegation",
      roundIndex: 0,
      actionReceipts: [readOk, readFailed],
    }),
    true,
  );
  assert.equal(
    shouldContinueResidentCeoDelegationReadFollowup({
      cause: "delegation",
      roundIndex: 1,
      actionReceipts: [readOk, { ...readOk, actionKind: "work-list" }, readFailed],
    }),
    true,
  );
  // Hard cap at turn 3 (roundIndex 2 -> 3rd turn already executed), including failed read-only receipts.
  assert.equal(
    shouldContinueResidentCeoDelegationReadFollowup({
      cause: "delegation",
      roundIndex: RESIDENT_CEO_MAX_DELEGATION_TURNS - 1,
      actionReceipts: [readOk],
    }),
    false,
  );
  assert.equal(
    shouldContinueResidentCeoDelegationReadFollowup({
      cause: "delegation",
      roundIndex: RESIDENT_CEO_MAX_DELEGATION_TURNS - 1,
      actionReceipts: [readFailed],
    }),
    false,
  );
  // Non-delegation channels never loop.
  for (const cause of ["human-chat", "peer-request", "heartbeat"] as const) {
    assert.equal(
      shouldContinueResidentCeoDelegationReadFollowup({ cause, roundIndex: 0, actionReceipts: [readOk] }),
      false,
      `cause=${cause} must not continue`,
    );
    assert.equal(
      shouldContinueResidentCeoDelegationReadFollowup({ cause, roundIndex: 0, actionReceipts: [readFailed] }),
      false,
      `cause=${cause} with failed read_only must not continue`,
    );
  }
  // Plain text / 0 receipts never loop.
  assert.equal(
    shouldContinueResidentCeoDelegationReadFollowup({ cause: "delegation", roundIndex: 0, actionReceipts: [] }),
    false,
  );
  // Mixed operational / governance / tier0 / tier1 / proposed / denied / unclassified never loop.
  const stopCases = [
    { ...readOk, riskTier: "operational" as const },
    { ...readOk, riskTier: "operational" as const, outcome: "failed" as const },
    { ...readOk, riskTier: "high_impact_governance" as const },
    { ...readOk, riskTier: "high_impact_governance" as const, outcome: "failed" as const },
    { ...readOk, riskTier: null },
    { ...readOk, riskTier: null, outcome: "failed" as const },
    { ...readOk, outcome: "proposed" as const },
    { ...readOk, outcome: "denied" as const },
    { ...readOk, tier: "tier0" as const, actionKind: "peer_ask" },
    { ...readOk, tier: "tier0" as const, actionKind: "peer_ask", outcome: "failed" as const },
    { ...readOk, tier: "tier1" as const, actionKind: "promote_and_dispatch" },
  ];
  for (const nonRead of stopCases) {
    assert.equal(
      shouldContinueResidentCeoDelegationReadFollowup({
        cause: "delegation",
        roundIndex: 0,
        actionReceipts: [readOk, nonRead],
      }),
      false,
      `mixed receipt ${JSON.stringify(nonRead)} must stop followup`,
    );
  }
});

test("buildResidentCeoReadFollowupPrompt bounds receipts to 12,000 chars, marks FAILED(errorCode), and marks final turn", () => {
  const huge = "x".repeat(25_000);
  const receipts = [
    {
      tier: "ha_command" as const,
      actionKind: "work-list",
      riskTier: "read_only" as const,
      outcome: "executed" as const,
      approvalMode: "allowlist-auto" as const,
      targetRef: null,
      resultRef: null,
      proposalId: null,
      errorCode: null,
      detail: `work-list: ${huge}`,
    },
    {
      tier: "ha_command" as const,
      actionKind: "task-list",
      riskTier: "read_only" as const,
      outcome: "executed" as const,
      approvalMode: "allowlist-auto" as const,
      targetRef: "work/w1",
      resultRef: null,
      proposalId: null,
      errorCode: null,
      detail: `task-list: ${huge}`,
    },
    {
      tier: "ha_command" as const,
      actionKind: "work-show",
      riskTier: "read_only" as const,
      outcome: "failed" as const,
      approvalMode: "allowlist-auto" as const,
      targetRef: null,
      resultRef: null,
      proposalId: null,
      errorCode: "invalid_command",
      detail: "taskId is required.",
    },
  ];
  const turn2Prompt = buildResidentCeoReadFollowupPrompt({ roundIndex: 0, actionReceipts: receipts });
  assert.ok(turn2Prompt.length <= RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS, `len=${turn2Prompt.length}`);
  assert.match(turn2Prompt, /turn 1\/3/u);
  assert.match(turn2Prompt, /turn 2\/3/u);
  assert.match(turn2Prompt, /\[work-list\]/u);
  assert.match(turn2Prompt, /\[task-list \(work\/w1\)\]/u);

  const failedPrompt = buildResidentCeoReadFollowupPrompt({
    roundIndex: 0,
    actionReceipts: [
      { ...receipts[0]!, detail: "work-list: ok" },
      receipts[2]!,
      { ...receipts[2]!, actionKind: "task-show", targetRef: "task/t_missing", errorCode: null, detail: "not found" },
    ],
  });
  assert.match(failedPrompt, /- \[work-list\] work-list: ok/u);
  assert.match(failedPrompt, /- \[work-show\] FAILED\(invalid_command\): taskId is required\./u);
  assert.match(failedPrompt, /- \[task-show \(task\/t_missing\)\] FAILED\(unknown\): not found/u);

  const turn3Prompt = buildResidentCeoReadFollowupPrompt({ roundIndex: 1, actionReceipts: receipts });
  assert.ok(turn3Prompt.length <= RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS, `len=${turn3Prompt.length}`);
  assert.match(turn3Prompt, /turn 3\/3 \(final turn\)/u);
});

test("settleResidentCeoHumanChatTurn offsets sequence and syntheticPeerId across roundIndex and mergeResidentCeoExecutionSummaries accumulates usage", async () => {
  const profile = createResidentCeoProfile(
    {
      principalPersonId: "person_owner",
      runtimeInstanceId: "instance-one",
      model: "model-a",
      heartbeatIntervalSec: 0,
      executionPolicy: "approval-gated",
      defaultWorkId: "work_1",
    },
    "2026-12-14T00:00:00.000Z",
  );
  const seenSequences: number[] = [];
  const seenPeerIds: string[] = [];
  const stubService = {
    executeTier0Action: async () => assert.fail("unexpected tier0"),
    executeHaCommand: async (haInput: { readonly sequence: number; readonly command: string }) => {
      seenSequences.push(haInput.sequence);
      return {
        tier: "ha_command" as const,
        actionKind: haInput.command,
        riskTier: "read_only" as const,
        outcome: "executed" as const,
        approvalMode: "allowlist-auto" as const,
        targetRef: null,
        resultRef: null,
        proposalId: null,
        errorCode: null,
        detail: `${haInput.command}: ok`,
      };
    },
    recordProposal: async (draft: { readonly peerRequestId: string }) => {
      seenPeerIds.push(draft.peerRequestId);
      return {
        proposal: {
          proposalId: `prop_${seenPeerIds.length}`,
          status: "promoted",
          approvalMode: "allowlist-auto" as const,
          promotedTaskId: `task_${seenPeerIds.length}`,
          dispatchRuntimeSessionId: null,
          dispatchError: null,
        },
        autoApproved: true,
      };
    },
    recordTier2Rejection: async () => assert.fail("unexpected tier2"),
    recordDeniedAction: async () => assert.fail("unexpected denied"),
  };
  await settleResidentCeoHumanChatTurn({
    profile,
    principalPersonId: "person_owner",
    callerId: "lab-runner",
    wakeId: "wake_x",
    roundIndex: 0,
    userMessage: "External delegation (sender trust policy applies):\nDo X",
    response: JSON.stringify({
      actions: [
        { action: "ha_command", command: "task-list", args: {}, rationale: "r0" },
        { action: "promote_and_dispatch", title: "T0", rationale: "r0" },
      ],
    }),
    service: stubService,
  });
  await settleResidentCeoHumanChatTurn({
    profile,
    principalPersonId: "person_owner",
    callerId: "lab-runner",
    wakeId: "wake_x",
    roundIndex: 1,
    userMessage: "External delegation (sender trust policy applies):\nDo X",
    response: JSON.stringify({
      actions: [
        { action: "ha_command", command: "task-list", args: {}, rationale: "r1" },
        { action: "promote_and_dispatch", title: "T1", rationale: "r1" },
      ],
    }),
    service: stubService,
  });
  assert.deepEqual(seenSequences, [0, 1000]);
  assert.deepEqual(seenPeerIds, ["delegation:wake_x:1", "delegation:wake_x:r1:1"]);

  const merged = mergeResidentCeoExecutionSummaries([
    {
      runtimeInstanceId: "inst-1",
      model: "model-a",
      permissionMode: "read-only",
      inputTokens: 100,
      cachedInputTokens: 20,
      outputTokens: 30,
      totalTokens: 150,
      toolCallCount: 1,
    },
    {
      runtimeInstanceId: "inst-1",
      model: "model-a",
      permissionMode: "read-only",
      inputTokens: 80,
      cachedInputTokens: 60,
      outputTokens: 50,
      totalTokens: 190,
      toolCallCount: 2,
    },
  ]);
  assert.equal(merged.sessionTurnCount, 2);
  assert.equal(merged.inputTokens, 180);
  assert.equal(merged.cachedInputTokens, 80);
  assert.equal(merged.outputTokens, 80);
  assert.equal(merged.totalTokens, 340);
  assert.equal(merged.toolCallCount, 3);
  assert.equal(merged.cacheHitRate, 80 / 260);
});

test("durable write outcome 'pending' converges across executor, delegation, and ha-broker while op_rejected and read-only pending stay rejected with real outcome/code", async () => {
  assert.equal(isResidentCeoAcceptedWriteOutcome("applied"), true);
  assert.equal(isResidentCeoAcceptedWriteOutcome("no_changes"), true);
  assert.equal(isResidentCeoAcceptedWriteOutcome("pending"), true);
  assert.equal(isResidentCeoAcceptedWriteOutcome("op_rejected"), false);
  assert.equal(isResidentCeoAcceptedWriteOutcome("indeterminate"), false);

  assert.equal(
    residentCeoReceiptFailureMessage({ outcome: "op_rejected", code: "some_err" }, "Task creation was rejected."),
    "Task creation was rejected. (outcome=op_rejected, code=some_err)",
  );
  assert.equal(
    residentCeoReceiptFailureMessage(
      { outcome: "op_rejected", code: "some_err", rejectionExplanation: "Explicit reason" },
      "Fallback",
    ),
    "Explicit reason",
  );

  const spawned: string[] = [];
  const executor = makeResidentCeoDelegationExecutor(
    {
      host: makeStubBrokerHost({
        run: async (_repoId, action) => {
          const kind = (action as { readonly kind: string }).kind;
          if (kind === "task-create") {
            return {
              outcome: "pending",
              taskId: "task_pending_created_1",
              evidence: "event-object:op_create_1",
            } as never;
          }
          if (kind === "task-show") {
            const taskId = (action as { readonly taskId?: string }).taskId;
            if (taskId === "task_done_archive") {
              return {
                outcome: "applied",
                evidence: JSON.stringify({
                  task: { taskId, status: "done", packageDisposition: "active" },
                  lease: null,
                  executions: [],
                }),
              } as never;
            }
            return {
              outcome: "applied",
              evidence: JSON.stringify({
                task: { taskId, status: "planned", packageDisposition: "active" },
                lease: null,
                executions: [],
                revision: 3,
              }),
            } as never;
          }
          if (
            kind === "task-archive" ||
            kind === "task-start" ||
            kind === "task-assign" ||
            kind === "task-transition"
          ) {
            return { outcome: "pending", opId: `op_${kind}`, evidence: "{}" } as never;
          }
          if (kind === "peer-promote") {
            return {
              outcome: "pending",
              evidence: JSON.stringify({ promotedTaskId: "task_pending_promoted_1" }),
            } as never;
          }
          return { outcome: "applied", evidence: "{}" } as never;
        },
        spawnRuntime: async (_repoId, payload) => {
          spawned.push(String((payload as { readonly taskId?: unknown }).taskId ?? ""));
          return { runtimeSessionId: `rt_pending_${spawned.length}` };
        },
      }),
      codedError,
      resolveLocalNodeId: () => "center",
      now: () => "2026-12-14T12:00:00.000Z",
    },
    "repo_edge",
    unixAuth,
  );

  // Positive: createTask / archiveOrCancelUnleased / startExistingTask / promote / dispatchAgent / assignToNode all accept durable pending.
  const created = await executor.createTask!({
    title: "Edge pending task",
    workId: "task_work_1",
    plan: "# Plan\n",
    idempotencyKey: "idem-create-pending",
  });
  assert.equal(created.taskId, "task_pending_created_1");

  const dispatched = await executor.dispatchAgent({
    taskId: created.taskId,
    agentId: "worker-1",
    prompt: "Execute pending task",
    dispatchKey: "dk-pending-1",
  });
  assert.equal(dispatched.runtimeSessionId, "rt_pending_1");
  assert.deepEqual(spawned, ["task_pending_created_1"]);

  const archived = await executor.archiveOrCancelUnleased!({
    taskId: "task_done_archive",
    cleanupMode: "archive",
    principalPersonId: "person_owner",
    reason: "Cleanup done task",
    idempotencyKey: "idem-archive-pending",
  });
  assert.deepEqual(archived, { taskId: "task_done_archive", appliedAction: "archived" });

  const startedExisting = await executor.startExistingTask!({
    taskId: "task_planned_pending",
    principalPersonId: "person_owner",
    agentId: "worker-1",
    prompt: "Start pending",
    dispatchKey: "dk-pending-2",
    idempotencyKey: "idem-start-pending",
  });
  assert.equal(startedExisting.dispatchRuntimeSessionId, "rt_pending_2");
  assert.equal(startedExisting.dispatchError, null);

  const promoted = await executor.promote({
    peerRequestId: "peer_pending_1",
    workId: "task_work_1",
    title: "Promoted pending",
    idempotencyKey: "idem-promote-pending",
  });
  assert.equal(promoted.promotedTaskId, "task_pending_promoted_1");

  await executor.assignToNode!({
    taskId: "task_pending_created_1",
    targetNodeId: "node_remote",
    idempotencyKey: "idem-assign-pending",
  });

  // Positive: ha-broker write commands accept outcome: "pending" and extract direct receipt.taskId without JSON-parsing event-object evidence.
  const broker = makeResidentCeoHaBroker(
    {
      host: makeStubBrokerHost({
        run: async (_repoId, action) => {
          const kind = (action as { readonly kind: string }).kind;
          if (kind === "task-create") {
            return {
              outcome: "pending",
              taskId: "task_broker_pending_1",
              evidence: "event-object:op_broker_create",
            } as never;
          }
          if (kind === "task-archive") {
            return { outcome: "pending", opId: "op_broker_archive" } as never;
          }
          if (kind === "task-list") {
            return { outcome: "pending", code: "write_committed_read_pending" } as never;
          }
          return { outcome: "op_rejected", code: "some_err" } as never;
        },
      }),
      codedError,
    },
    "repo_edge",
    unixAuth,
  );

  const brokerCreated = await broker.execute({
    command: "task-create",
    args: { title: "Broker pending", parentTaskId: "task_work_1" },
    idempotencyKey: "idem-broker-create",
  });
  assert.equal(brokerCreated.taskId, "task_broker_pending_1");
  assert.equal(brokerCreated.resultRef, "task/task_broker_pending_1");

  const brokerArchived = await broker.execute({
    command: "task-archive",
    args: { taskId: "task_done_archive", reason: "Edge cleanup" },
    idempotencyKey: "idem-broker-archive",
  });
  assert.equal(brokerArchived.taskId, "task_done_archive");
  assert.match(brokerArchived.detail, /task-archive pending/u);

  // Negative 1: read-only broker command returning pending must still fail-closed and retain outcome/code.
  await assert.rejects(
    broker.execute({
      command: "task-list",
      args: {},
      idempotencyKey: "idem-broker-read-pending",
    }),
    (err: unknown) => {
      const e = err as Error & { code?: string };
      assert.equal(e.code, "write_committed_read_pending");
      assert.match(e.message, /outcome=pending/u);
      assert.match(e.message, /code=write_committed_read_pending/u);
      return true;
    },
  );

  // Negative 2: op_rejected without rejectionExplanation must be strictly rejected and surface real outcome/code.
  await assert.rejects(
    broker.execute({
      command: "task-start",
      args: { taskId: "task_rejected_1" },
      idempotencyKey: "idem-broker-rejected",
    }),
    (err: unknown) => {
      const e = err as Error & { code?: string };
      assert.equal(e.code, "some_err");
      assert.match(e.message, /outcome=op_rejected/u);
      assert.match(e.message, /code=some_err/u);
      return true;
    },
  );

  const rejectingExecutor = makeResidentCeoDelegationExecutor(
    {
      host: makeStubBrokerHost({
        run: async () => ({ outcome: "op_rejected", code: "some_err" }) as never,
      }),
      codedError,
    },
    "repo_edge",
    unixAuth,
  );
  await assert.rejects(
    rejectingExecutor.createTask!({
      title: "Should reject",
      workId: "task_work_1",
      plan: "# Plan\n",
      idempotencyKey: "idem-create-reject",
    }),
    (err: unknown) => {
      const e = err as Error & { code?: string };
      assert.equal(e.code, "some_err");
      assert.match(e.message, /Task creation was rejected\./u);
      assert.match(e.message, /outcome=op_rejected/u);
      assert.match(e.message, /code=some_err/u);
      return true;
    },
  );
});

test("startExistingTask reuses own/unleased active tasks without in-flight dispatches and fails closed on active dispatches, foreign leases, remote nodes, unavailable reads, and non-reusable states", async () => {
  const NOW = "2026-12-15T00:00:00.000Z";
  const FUTURE = "2026-12-15T01:00:00.000Z";
  const PAST = "2026-12-14T23:00:00.000Z";

  type TaskFixture = {
    readonly status: string;
    readonly iteration?: number;
    readonly revision?: number;
    readonly executions?: readonly Record<string, unknown>[];
    readonly taskStartRevision?: number;
    readonly lease: Record<string, unknown> | null;
    readonly dispatchRead: Record<string, unknown>;
  };

  const makeExecutor = (fixtures: Record<string, TaskFixture>, options: { readonly omitRead?: boolean } = {}) => {
    const calls = {
      taskStart: [] as string[],
      taskAssign: [] as string[],
      dispatchesRead: [] as string[],
      spawnRuntime: [] as Array<{
        readonly taskId: string;
        readonly agentId: string;
        readonly prompt: string;
        readonly dispatchKey?: string;
        readonly recovery?: Record<string, unknown>;
      }>,
    };
    const host = makeStubBrokerHost({
      run: async (_repoId, action) => {
        const payload = action as { readonly kind: string; readonly taskId?: string };
        if (payload.kind === "task-show") {
          const fixture = fixtures[payload.taskId ?? ""];
          return {
            outcome: "applied",
            revision: fixture.revision ?? 5,
            evidence: JSON.stringify({
              task: {
                taskId: payload.taskId,
                status: fixture.status,
                iteration: fixture.iteration ?? 0,
                packageDisposition: "active",
              },
              lease: fixture.lease,
              executions: fixture.executions ?? [],
              revision: fixture.revision ?? 5,
            }),
          } as never;
        }
        if (payload.kind === "task-start") {
          const taskId = payload.taskId ?? "";
          calls.taskStart.push(taskId);
          const fixture = fixtures[taskId];
          return {
            outcome: "applied",
            ...(fixture?.taskStartRevision === undefined ? {} : { revision: fixture.taskStartRevision }),
            evidence: "{}",
          } as never;
        }
        if (payload.kind === "task-assign") {
          calls.taskAssign.push(payload.taskId ?? "");
          return { outcome: "applied", evidence: "{}" } as never;
        }
        return { outcome: "applied", evidence: "{}" } as never;
      },
      read: options.omitRead
        ? undefined
        : async (_repoId, method, payload) => {
            if (method === "repo.task.dispatches") {
              const taskId = String((payload as { readonly taskId?: unknown }).taskId ?? "");
              calls.dispatchesRead.push(taskId);
              return fixtures[taskId].dispatchRead as never;
            }
            return { ok: true } as never;
          },
      spawnRuntime: async (_repoId, payload) => {
        const req = payload as {
          readonly taskId: string;
          readonly agentId: string;
          readonly prompt: string;
          readonly dispatchKey?: string;
          readonly recovery?: Record<string, unknown>;
        };
        calls.spawnRuntime.push(req);
        return { runtimeSessionId: `rt_reuse_${calls.spawnRuntime.length}` };
      },
    });
    if (options.omitRead) {
      delete (host as { read?: unknown }).read;
    }
    const executor = makeResidentCeoDelegationExecutor(
      {
        host,
        codedError,
        resolveLocalNodeId: () => "center-node",
        now: () => NOW,
      },
      "repo_main",
      unixAuth,
    );
    return { executor, calls };
  };

  // Positive 1a: active + own_active + dispatches=[] -> skips task-start and spawns directly
  {
    const { executor, calls } = makeExecutor({
      task_own_empty: {
        status: "active",
        lease: { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_zeyu" } } },
        dispatchRead: { ok: true, status: "ready", taskId: "task_own_empty", dispatches: [] },
      },
    });
    const res = await executor.startExistingTask!({
      taskId: "task_own_empty",
      principalPersonId: "person_zeyu",
      agentId: "hydrogen",
      prompt: "Retry worker",
      dispatchKey: "dk-1",
      idempotencyKey: "idem-1",
    });
    assert.equal(res.taskId, "task_own_empty");
    assert.equal(res.dispatchRuntimeSessionId, "rt_reuse_1");
    assert.equal(res.dispatchError, null);
    assert.deepEqual(calls.dispatchesRead, ["task_own_empty"]);
    assert.deepEqual(calls.taskStart, []);
    assert.equal(calls.spawnRuntime.length, 1);
  }

  const closedDispatchRow = (
    dispatchId: string,
    outcome: string,
    extra: {
      readonly executionId?: string;
      readonly role?: string;
      readonly startedAt?: string;
      readonly canRecover?: boolean;
    } = {},
  ) => ({
    dispatchId,
    ...(extra.executionId ? { executionId: extra.executionId } : {}),
    ...(extra.role ? { role: extra.role } : {}),
    ...(extra.startedAt ? { startedAt: extra.startedAt } : {}),
    status: outcome,
    outcome,
    endedAt: PAST,
    lifecycle: {
      status: "ready",
      groupPhase: "closed",
      attemptPhase: "closed",
      outcome,
      displayStatus: outcome,
      policy: {
        groupSettled: true,
        attemptSettled: true,
        processAlive: false,
        ...(extra.canRecover === undefined ? {} : { canRecover: extra.canRecover }),
      },
    },
  });

  // Positive 1b: active + own_active + all dispatches terminal (canonical closed lifecycle & legacy terminal state) -> skips task-start and spawns
  {
    const { executor, calls } = makeExecutor({
      task_own_terminal: {
        status: "active",
        lease: { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_zeyu" } } },
        dispatchRead: {
          ok: true,
          status: "ready",
          taskId: "task_own_terminal",
          dispatches: [
            closedDispatchRow("dispatch_closed_1", "failed"),
            closedDispatchRow("dispatch_closed_unknown", "unknown"),
            { dispatchId: "dispatch_legacy_done", state: "succeeded", lifecycle: { state: "closed" } },
          ],
        },
      },
    });
    const res = await executor.startExistingTask!({
      taskId: "task_own_terminal",
      principalPersonId: "person_zeyu",
      agentId: "hydrogen",
      dispatchKey: "dk-2",
      idempotencyKey: "idem-2",
    });
    assert.equal(res.dispatchRuntimeSessionId, "rt_reuse_1");
    assert.deepEqual(calls.taskStart, []);
    assert.equal(calls.spawnRuntime[0]?.prompt, "Execute active task task_own_terminal.");
    assert.equal(calls.spawnRuntime[0]?.recovery, undefined);
  }

  // Positive 1c: active + own_active + closed recoverable implementation dispatch on current active execution -> passes recovery fence bound to latest impl dispatch & revision
  {
    const { executor, calls } = makeExecutor({
      task_own_recoverable: {
        status: "active",
        iteration: 1,
        revision: 12,
        executions: [
          { executionId: "exe_iter_0", state: "changes_requested", iteration: 0 },
          { executionId: "exe_iter_1", state: "active", iteration: 1 },
        ],
        lease: {
          phase: "held",
          executionId: "exe_iter_1",
          expiresAt: FUTURE,
          actor: { principal: { personId: "person_zeyu" } },
        },
        dispatchRead: {
          ok: true,
          status: "ready",
          taskId: "task_own_recoverable",
          dispatches: [
            closedDispatchRow("dispatch_old_exec", "failed", {
              executionId: "exe_iter_0",
              startedAt: "2026-12-14T20:00:00.000Z",
              canRecover: true,
            }),
            closedDispatchRow("dispatch_impl_1", "failed", {
              executionId: "exe_iter_1",
              startedAt: "2026-12-14T21:00:00.000Z",
              canRecover: true,
            }),
            closedDispatchRow("dispatch_impl_2", "stopped", {
              executionId: "exe_iter_1",
              startedAt: "2026-12-14T22:00:00.000Z",
              canRecover: true,
            }),
            closedDispatchRow("dispatch_reviewer_later", "failed", {
              executionId: "exe_iter_1",
              role: "reviewer",
              startedAt: "2026-12-14T22:30:00.000Z",
              canRecover: true,
            }),
          ],
        },
      },
    });
    const res = await executor.startExistingTask!({
      taskId: "task_own_recoverable",
      principalPersonId: "person_zeyu",
      agentId: "hydrogen",
      prompt: "Recover latest stopped worker",
      dispatchKey: "dk-recover-own",
      idempotencyKey: "idem-recover-own",
    });
    assert.equal(res.dispatchRuntimeSessionId, "rt_reuse_1");
    assert.equal(res.dispatchError, null);
    assert.deepEqual(calls.taskStart, []);
    assert.deepEqual(calls.spawnRuntime[0]?.recovery, {
      dispatchId: "dispatch_impl_2",
      executionId: "exe_iter_1",
      expectedVersion: 12,
    });
  }

  // Positive 1d: active + own_active + latest implementation dispatch has canRecover=false -> omits recovery fence
  {
    const { executor, calls } = makeExecutor({
      task_own_unrecoverable: {
        status: "active",
        iteration: 0,
        revision: 7,
        executions: [{ executionId: "exe_unrec", state: "active", iteration: 0 }],
        lease: {
          phase: "held",
          executionId: "exe_unrec",
          expiresAt: FUTURE,
          actor: { principal: { personId: "person_zeyu" } },
        },
        dispatchRead: {
          ok: true,
          status: "ready",
          taskId: "task_own_unrecoverable",
          dispatches: [
            closedDispatchRow("dispatch_ok_1", "succeeded", {
              executionId: "exe_unrec",
              startedAt: "2026-12-14T22:00:00.000Z",
              canRecover: false,
            }),
          ],
        },
      },
    });
    const res = await executor.startExistingTask!({
      taskId: "task_own_unrecoverable",
      principalPersonId: "person_zeyu",
      agentId: "hydrogen",
      dispatchKey: "dk-unrec",
      idempotencyKey: "idem-unrec",
    });
    assert.equal(res.dispatchRuntimeSessionId, "rt_reuse_1");
    assert.equal(calls.spawnRuntime[0]?.recovery, undefined);
  }

  // Positive 2b: active + released lease + recoverable impl dispatch -> calls task-start first and uses post-start revision in recovery fence
  {
    const { executor, calls } = makeExecutor({
      task_released_recoverable: {
        status: "active",
        iteration: 0,
        revision: 9,
        taskStartRevision: 10,
        executions: [{ executionId: "exe_rel_rec", state: "active", iteration: 0 }],
        lease: {
          phase: "released",
          executionId: "exe_rel_rec",
          expiresAt: FUTURE,
          actor: { principal: { personId: "person_zeyu" } },
        },
        dispatchRead: {
          ok: true,
          status: "ready",
          taskId: "task_released_recoverable",
          dispatches: [
            closedDispatchRow("dispatch_stopped_rel", "stopped", {
              executionId: "exe_rel_rec",
              startedAt: "2026-12-14T22:00:00.000Z",
              canRecover: true,
            }),
          ],
        },
      },
    });
    const res = await executor.startExistingTask!({
      taskId: "task_released_recoverable",
      principalPersonId: "person_zeyu",
      agentId: "hydrogen",
      dispatchKey: "dk-rel-rec",
      idempotencyKey: "idem-rel-rec",
    });
    assert.equal(res.dispatchRuntimeSessionId, "rt_reuse_1");
    assert.deepEqual(calls.taskStart, ["task_released_recoverable"]);
    assert.deepEqual(calls.spawnRuntime[0]?.recovery, {
      dispatchId: "dispatch_stopped_rel",
      executionId: "exe_rel_rec",
      expectedVersion: 10,
    });
  }

  // Positive 2: active + none (released/null) OR own_expired + no in-flight dispatch -> calls task-start first, then spawnRuntime
  for (const [label, lease] of [
    ["none_null", null],
    ["none_released", { phase: "released", expiresAt: FUTURE, actor: { principal: { personId: "person_other" } } }],
    ["own_expired", { phase: "held", expiresAt: PAST, actor: { principal: { personId: "person_zeyu" } } }],
    ["own_orphaned", { phase: "orphaned", expiresAt: FUTURE, actor: { principal: { personId: "person_zeyu" } } }],
  ] as const) {
    const { executor, calls } = makeExecutor({
      task_reacquire: {
        status: "active",
        lease,
        dispatchRead: { ok: true, status: "ready", taskId: "task_reacquire", dispatches: [] },
      },
    });
    const res = await executor.startExistingTask!({
      taskId: "task_reacquire",
      principalPersonId: "person_zeyu",
      agentId: "hydrogen",
      prompt: `Reacquire ${label}`,
      dispatchKey: `dk-${label}`,
      idempotencyKey: `idem-${label}`,
    });
    assert.equal(res.dispatchRuntimeSessionId, "rt_reuse_1", label);
    assert.deepEqual(calls.taskStart, ["task_reacquire"], `${label} must call task-start before spawnRuntime`);
    assert.equal(calls.spawnRuntime.length, 1, label);
  }

  // Negative 1: active + in-flight dispatch (canonical groupPhase/policy and state/lifecycle.state variants) -> resident_ceo_task_dispatch_active
  const inflightVariants: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    [
      "canonical_running",
      {
        dispatchId: "dispatch_run_1",
        status: "running",
        outcome: null,
        endedAt: null,
        lifecycle: {
          status: "ready",
          groupPhase: "running",
          attemptPhase: "running",
          displayStatus: "running",
          policy: { groupSettled: false, attemptSettled: false, processAlive: true },
        },
      },
    ],
    [
      "canonical_waiting_backoff",
      {
        dispatchId: "dispatch_backoff_1",
        status: "unknown",
        outcome: "unknown",
        endedAt: PAST,
        lifecycle: {
          status: "ready",
          groupPhase: "waiting_backoff",
          attemptPhase: "closed",
          displayStatus: "unknown",
          policy: { groupSettled: false, attemptSettled: true, processAlive: false },
        },
      },
    ],
    [
      "canonical_awaiting_ruling",
      {
        dispatchId: "dispatch_ruling_1",
        status: "blocked",
        outcome: "stopped",
        endedAt: PAST,
        lifecycle: {
          status: "ready",
          groupPhase: "awaiting_ruling",
          attemptPhase: "closed",
          displayStatus: "blocked",
          policy: { groupSettled: false, attemptSettled: true, processAlive: false },
        },
      },
    ],
    ["stub_state_running", { dispatchId: "dispatch_stub_run", state: "running" }],
    ["stub_state_queued", { dispatchId: "dispatch_stub_q", state: "queued" }],
    ["stub_lifecycle_state_open", { dispatchId: "dispatch_stub_lc", lifecycle: { state: "running" } }],
  ];
  for (const [label, row] of inflightVariants) {
    const { executor, calls } = makeExecutor({
      task_busy: {
        status: "active",
        lease: { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_zeyu" } } },
        dispatchRead: { ok: true, status: "ready", taskId: "task_busy", dispatches: [row] },
      },
    });
    await assert.rejects(
      executor.startExistingTask!({
        taskId: "task_busy",
        principalPersonId: "person_zeyu",
        agentId: "hydrogen",
        dispatchKey: `dk-busy-${label}`,
        idempotencyKey: `idem-busy-${label}`,
      }),
      { code: "resident_ceo_task_dispatch_active" },
      label,
    );
    assert.deepEqual(calls.taskStart, [], label);
    assert.deepEqual(calls.spawnRuntime, [], label);
  }

  // Negative 2: active + foreign_active / foreign_expired / unattributed_active -> resident_ceo_foreign_lease_blocked
  for (const [label, lease] of [
    ["foreign_active", { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_alice" } } }],
    ["foreign_expired", { phase: "held", expiresAt: PAST, actor: { principal: { personId: "person_alice" } } }],
    ["unattributed_active", { phase: "held", expiresAt: FUTURE, actor: null }],
  ] as const) {
    const { executor, calls } = makeExecutor({
      task_foreign: {
        status: "active",
        lease,
        dispatchRead: { ok: true, status: "ready", taskId: "task_foreign", dispatches: [] },
      },
    });
    await assert.rejects(
      executor.startExistingTask!({
        taskId: "task_foreign",
        principalPersonId: "person_zeyu",
        agentId: "hydrogen",
        dispatchKey: `dk-foreign-${label}`,
        idempotencyKey: `idem-foreign-${label}`,
      }),
      { code: "resident_ceo_foreign_lease_blocked" },
      label,
    );
    assert.deepEqual(calls.dispatchesRead, [], label);
    assert.deepEqual(calls.taskStart, [], label);
    assert.deepEqual(calls.spawnRuntime, [], label);
  }

  // Negative 3a: active + remote targetNodeId -> resident_ceo_task_not_planned
  {
    const { executor, calls } = makeExecutor({
      task_active_remote: {
        status: "active",
        lease: { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_zeyu" } } },
        dispatchRead: { ok: true, status: "ready", taskId: "task_active_remote", dispatches: [] },
      },
    });
    await assert.rejects(
      executor.startExistingTask!({
        taskId: "task_active_remote",
        principalPersonId: "person_zeyu",
        targetNodeId: "remote-edge-1",
        agentId: "hydrogen",
        dispatchKey: "dk-remote",
        idempotencyKey: "idem-remote",
      }),
      { code: "resident_ceo_task_not_planned" },
    );
    assert.deepEqual(calls.taskAssign, []);
    assert.deepEqual(calls.taskStart, []);
    assert.deepEqual(calls.spawnRuntime, []);
  }

  // Negative 3b: non-reusable statuses (in_review / done / cancelled / blocked) -> resident_ceo_task_not_planned
  for (const status of ["in_review", "done", "cancelled", "blocked"]) {
    const { executor, calls } = makeExecutor({
      task_other: {
        status,
        lease: null,
        dispatchRead: { ok: true, status: "ready", taskId: "task_other", dispatches: [] },
      },
    });
    await assert.rejects(
      executor.startExistingTask!({
        taskId: "task_other",
        principalPersonId: "person_zeyu",
        agentId: "hydrogen",
        dispatchKey: `dk-${status}`,
        idempotencyKey: `idem-${status}`,
      }),
      { code: "resident_ceo_task_not_planned" },
      status,
    );
    assert.deepEqual(calls.taskStart, [], status);
    assert.deepEqual(calls.spawnRuntime, [], status);
  }

  // Negative 3c: dispatchRead status !== "ready" or missing host.read -> resident_ceo_task_dispatches_unavailable
  {
    const { executor, calls } = makeExecutor({
      task_pending_read: {
        status: "active",
        lease: { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_zeyu" } } },
        dispatchRead: { ok: true, status: "pending", taskId: "task_pending_read", dispatches: [] },
      },
    });
    await assert.rejects(
      executor.startExistingTask!({
        taskId: "task_pending_read",
        principalPersonId: "person_zeyu",
        agentId: "hydrogen",
        dispatchKey: "dk-pending-read",
        idempotencyKey: "idem-pending-read",
      }),
      { code: "resident_ceo_task_dispatches_unavailable" },
    );
    assert.deepEqual(calls.taskStart, []);
    assert.deepEqual(calls.spawnRuntime, []);
  }
  {
    const { executor, calls } = makeExecutor(
      {
        task_no_read: {
          status: "active",
          lease: { phase: "held", expiresAt: FUTURE, actor: { principal: { personId: "person_zeyu" } } },
          dispatchRead: { ok: true, status: "ready", taskId: "task_no_read", dispatches: [] },
        },
      },
      { omitRead: true },
    );
    await assert.rejects(
      executor.startExistingTask!({
        taskId: "task_no_read",
        principalPersonId: "person_zeyu",
        agentId: "hydrogen",
        dispatchKey: "dk-no-read",
        idempotencyKey: "idem-no-read",
      }),
      { code: "resident_ceo_task_dispatches_unavailable" },
    );
    assert.deepEqual(calls.taskStart, []);
    assert.deepEqual(calls.spawnRuntime, []);
  }
});
