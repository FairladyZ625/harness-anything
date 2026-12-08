// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import type { ResidentCeoDelegationProposal } from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { eventuallyValue, initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { evidence } from "./task-surface.fixtures.ts";

function writeModeStub(
  parent: string,
  responses: readonly string[],
): { readonly executablePath: string; readonly statePath: string } {
  const statePath = path.join(parent, "codex-trust-mode-turns.json");
  writeFileSync(statePath, JSON.stringify({ turn: 0, responses }));
  const executablePath = writeProviderExecutable(
    path.join(parent, "codex.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "auth" || process.argv[2] === "login") process.exit(0);
if (!(process.argv[2] === "exec" && process.argv.includes("--json"))) process.exit(9);
const prompt = readFileSync(0, "utf8");
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, "utf8"));
const text = state.responses[Math.min(state.turn, state.responses.length - 1)] ?? "plain fallback";
state.turn += 1;
writeFileSync(statePath, JSON.stringify(state));
const lines = [
  { type: "thread.started", thread_id: "ceo-trust-mode-session" },
  { type: "item.completed", item: { id: "msg", type: "agent_message", text } },
  { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
];
lines.forEach((line, index) => setTimeout(() => console.log(JSON.stringify(line)), index * 10));
`,
  );
  return { executablePath, statePath };
}

function validTaskPlan(title: string, goal: string): string {
  return [
    `# ${title}`,
    "",
    "Task Contract: harness-task v1",
    "",
    "## Brief",
    "",
    `Execute ${title}.`,
    "",
    "## Goal",
    "",
    goal,
    "",
    "## Cheaper Alternatives",
    "",
    "- Manual handling delays coordination.",
    "",
    "## Context",
    "",
    "- Created for Resident CEO trust mode verification.",
    "",
    "## Required Reading",
    "",
    "- Task package task_plan.md and task-contract.json.",
    "",
    "## Execution Surface",
    "",
    "- Operate inside the task worktree.",
    "",
    "## Constraints",
    "",
    "- Respect principal isolation and canonical write invariants.",
    "",
    "## Deliverable Contract",
    "",
    `- Complete ${title}.`,
    "",
    "## Evidence Protocol",
    "",
    "- Record real runner outputs in closeout.",
    "",
    "## Verification",
    "",
    "- Run targeted contract checks.",
    "",
  ].join("\n");
}

async function rpcRaw(
  host: Awaited<ReturnType<typeof openDaemonHost>>,
  callerAuth: typeof auth,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const server = createJsonRpcProtocolServer({
    host,
    build: daemonBuildStamp(),
    authContext: callerAuth,
    emit: async () => undefined,
  });
  try {
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "protocol.hello",
      params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
    });
    const response = (await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method,
      params,
    })) as { readonly result?: Record<string, unknown>; readonly error?: Record<string, unknown> };
    return response.result ?? { ok: false, error: response.error };
  } finally {
    server.close();
  }
}

test(
  "unified Resident CEO trust modes, legacy autoApproveSenders diagnostics, status/proposals blocking explanations, and zero security regression",
  { timeout: 150_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-trust-modes-"));
    const rootDir = path.join(parent, "repo");
    const userRoot = path.join(parent, "user");
    const repoId = "ceo-trust-modes";

    const stub = writeModeStub(parent, []);
    const setNextResponses = (next: readonly string[]) => {
      writeFileSync(stub.statePath, JSON.stringify({ turn: 0, responses: next }));
    };

    const installation = {
      installationId: "ceo-trust-codex",
      kindId: "codex" as const,
      executablePath: stub.executablePath,
      version: "codex-cli 0.159.1",
      observedAt: new Date().toISOString(),
    };

    initIngressRepo(rootDir, process.getuid?.() ?? 0);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "person_zeyu", [repoId, "@fleet"], "admin");
    const host = await openDaemonHost({
      daemonId: repoId,
      userRoot,
      runtimeDiscover: () => [installation],
    });
    t.after(async () => {
      await host.close();
      removeTempRepository(parent);
    });

    await host.attachmentsSettled();
    await registerFixtureRuntimeInstance(host, repoId, auth, {
      instanceId: "codex-provider",
      name: "Trust Mode Fixture",
      kindId: "codex",
      installationId: installation.installationId,
      providerId: "openai",
      models: ["test-model"],
      authMode: "subscription",
      codex: {},
    });

    const zeyuAuth = {
      ...auth,
      oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", { repo: { repoId }, payload: {} }),
    };

    // Bootstrap work + started task for ha_command operational & governance targets.
    assert.ok(
      ["applied", "no_changes"].includes(
        (await host.run(repoId, { kind: "vertical-declaration-migrate" }, zeyuAuth)).outcome,
      ),
    );
    const proposed = await host.run(
      repoId,
      {
        kind: "decision-propose",
        jsonInput: JSON.stringify({
          title: "Authorize trust-mode work",
          question: "Authorize trust-mode work?",
          riskTier: "low",
          urgency: "low",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Proceed" }],
          rejected: [{ id: "RJ1", text: "Defer", whyNot: "Needed for test" }],
          claims: [],
          fulfillments: [],
        }),
        body: "# Work decision\n\n## 背景\n\nTest.\n\n## 权衡\n\nTest.\n\n## 结论\n\nProceed.\n",
      },
      zeyuAuth,
    );
    const decisionId = (evidence(proposed) as { readonly decisionId: string }).decisionId;
    signInPolicyTestUser(userRoot, "person_arbiter", [repoId], "admin");
    const arbiterAuth = {
      ...auth,
      oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", { repo: { repoId }, payload: {} }),
    };
    assert.equal(
      (
        await host.run(
          repoId,
          { kind: "decision-accept", decisionId, rationale: "ok", judgmentOnlyRationale: "test" },
          arbiterAuth,
        )
      ).outcome,
      "applied",
    );
    signInPolicyTestUser(userRoot, "person_zeyu", [repoId], "admin");
    assert.equal(
      (
        await host.run(
          repoId,
          {
            kind: "task-create",
            taskId: "task_tm_work",
            title: "Trust Mode Work",
            taskClass: "work",
            decisionRef: decisionId,
          },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await host.run(
          repoId,
          {
            kind: "task-create",
            taskId: "task_tm_target",
            title: "Target Task",
            parentTaskId: "task_tm_work",
            plan: validTaskPlan("Target Task", "Verify resident CEO trust modes."),
          },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (await host.run(repoId, { kind: "task-start", taskId: "task_tm_target", executionId: "exe_tm_1" }, zeyuAuth))
        .outcome,
      "applied",
    );
    assert.equal(
      (
        await host.run(
          repoId,
          {
            kind: "task-create",
            taskId: "task_tm_delete",
            title: "Governance Delete Target",
            parentTaskId: "task_tm_work",
            plan: validTaskPlan("Governance Delete Target", "Verify governance tier gating."),
          },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );

    const ceo = (operation: string, payload: Record<string, unknown> = {}) =>
      rpcRaw(host, zeyuAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });

    const askAndWait = async (fromPersonId: string, summary: string): Promise<PeerRequestV1> => {
      assert.equal((await ceo("stop")).ok, true);
      signInPolicyTestUser(userRoot, fromPersonId, [repoId], "admin");
      const senderAuth = {
        ...auth,
        oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", { repo: { repoId }, payload: {} }),
      };
      const asked = await host.run(
        repoId,
        {
          kind: "peer-ask",
          requestKind: "question",
          toPersonId: "person_zeyu",
          summary,
          claim: summary,
          requestedAction: summary,
        },
        senderAuth,
      );
      assert.equal(asked.outcome, "applied", JSON.stringify(asked));
      const reqId = (evidence(asked) as { readonly request: { readonly requestId: string } }).request.requestId;
      signInPolicyTestUser(userRoot, "person_zeyu", [repoId], "admin");
      assert.equal((await ceo("start")).ok, true);
      return eventuallyValue(
        async () => {
          const inbox = await host.run(repoId, { kind: "peer-inbox", state: "ANSWERED", limit: 50 }, zeyuAuth);
          const requests = (evidence(inbox) as { readonly requests?: readonly PeerRequestV1[] }).requests ?? [];
          const peer = requests.find((item) => item.requestId === reqId);
          if (!peer || peer.reply === null) return undefined;
          const st = await ceo("status");
          const wakeStatus = (st.profile as { readonly lastWake?: { readonly status?: string } | null } | null)
            ?.lastWake?.status;
          return wakeStatus === "running" ? undefined : peer;
        },
        { timeoutMs: 25_000, intervalMs: 100, label: `peer ${reqId} settled` },
      );
    };

    // 1. Legacy ab-node configuration: approval-gated + autoApproveSenders (without trustedSenders).
    const legacyCfg = await ceo("config", {
      runtimeInstanceId: "codex-provider",
      model: "test-model",
      heartbeatIntervalSec: 0,
      executionPolicy: "approval-gated",
      autoApproveSenders: ["person_zeyu", "person_chenyirun"],
    });
    assert.equal(legacyCfg.ok, true, JSON.stringify(legacyCfg));
    assert.match(String(legacyCfg.summary), /mode=supervised/u);
    assert.match(String(legacyCfg.summary), /sender_trust_below_ha-operational/u);

    const legacyStatus = await ceo("status");
    assert.equal(legacyStatus.ok, true);
    assert.match(String(legacyStatus.summary), /mode=supervised/u);
    assert.match(String(legacyStatus.summary), /owner=person_zeyu=ha-operational\(default\)/u);
    assert.match(String(legacyStatus.summary), /trusted=person_chenyirun=delegation-only\(auto-approve\)/u);
    assert.match(String(legacyStatus.summary), /unlisted=untrusted/u);
    assert.equal((legacyStatus.effectivePermissions as { readonly mode?: string })?.mode, "supervised");

    // Operational request from person_chenyirun is held as pending_approval, and status/proposals surface the exact block reason.
    setNextResponses([
      JSON.stringify({
        action: "ha_command",
        command: "task-annotate",
        args: { taskId: "task_tm_target", executionId: "exe_tm_1", note: "Legacy delegation-only attempt" },
        rationale: "Annotate target task",
      }),
    ]);
    const peerLegacy = await askAndWait("person_chenyirun", "Annotate task_tm_target under legacy config");
    assert.ok((peerLegacy.reply?.structuredBody.claim ?? "").includes("[ha:task-annotate] proposed"));

    const blockedStatus = await ceo("status");
    assert.match(String(blockedStatus.summary), /pendingProposals=1/u);
    assert.match(String(blockedStatus.summary), /blocked=sender_trust_below_ha-operational/u);
    assert.match(String(blockedStatus.summary), /--trust-sender person_chenyirun=ha-operational/u);
    const pendingList = blockedStatus.pendingProposals as readonly { readonly blockReason?: string }[];
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0]?.blockReason, "sender_trust_below_ha-operational");

    const blockedProposals = await ceo("proposals", { status: "pending_approval" });
    assert.match(String(blockedProposals.summary), /blocked=sender_trust_below_ha-operational/u);

    // 2. Reject misconfigured autonomous mode (only autoApproveSenders, no ha-operational/auto-promote) & advisory conflicts.
    const badAuto = await ceo("config", {
      runtimeInstanceId: "codex-provider",
      model: "test-model",
      heartbeatIntervalSec: 0,
      mode: "autonomous",
      autoApproveSenders: ["person_chenyirun"],
    });
    assert.equal(badAuto.ok, false);
    assert.equal(badAuto.code, "resident_ceo_invalid_profile");
    assert.match(String(badAuto.rejectionExplanation), /sender_trust_below_ha-operational/u);

    const badAdvisory = await ceo("config", {
      runtimeInstanceId: "codex-provider",
      model: "test-model",
      heartbeatIntervalSec: 0,
      mode: "advisory",
      trustedSenders: ["person_chenyirun=ha-operational"],
    });
    assert.equal(badAdvisory.ok, false);
    assert.equal(badAdvisory.code, "resident_ceo_invalid_profile");
    assert.match(String(badAdvisory.rejectionExplanation), /read-only/u);

    // 3. Upgrade in one command with --mode autonomous + --trust-sender:
    //    - person_chenyirun (ha-operational) executes operational, still proposes governance
    //    - person_full (ha-full-trusted) executes governance
    //    - person_stranger remains untrusted (zero security regression)
    const autoCfg = await ceo("config", {
      runtimeInstanceId: "codex-provider",
      model: "test-model",
      heartbeatIntervalSec: 0,
      mode: "autonomous",
      trustedSenders: ["person_chenyirun=ha-operational", "person_full=ha-full-trusted"],
    });
    assert.equal(autoCfg.ok, true, JSON.stringify(autoCfg));
    const upgradedStatus = await ceo("status");
    assert.match(String(upgradedStatus.summary), /mode=autonomous/u);
    assert.match(
      String(upgradedStatus.summary),
      /trusted=person_chenyirun=ha-operational,person_full=ha-full-trusted/u,
    );
    // Backlog item from before upgrade is diagnosed accurately as prior_sender_trust_below_ha-operational.
    assert.match(String(upgradedStatus.summary), /prior_sender_trust_below_ha-operational/u);

    setNextResponses([
      JSON.stringify({
        actions: [
          {
            action: "ha_command",
            command: "task-annotate",
            args: { taskId: "task_tm_target", executionId: "exe_tm_1", note: "Operational executed" },
            rationale: "Operational write",
          },
          {
            action: "ha_command",
            command: "task-delete",
            args: { taskId: "task_tm_delete", mode: "soft", reason: "Need full trust" },
            rationale: "Governance delete",
          },
        ],
      }),
    ]);
    const peerOps = await askAndWait("person_chenyirun", "Annotate and delete");
    const opsReply = peerOps.reply?.structuredBody.claim ?? "";
    assert.ok(opsReply.includes("[ha:task-annotate] executed"), opsReply);
    assert.ok(opsReply.includes("[ha:task-delete] proposed"), opsReply);

    setNextResponses([
      JSON.stringify({
        action: "ha_command",
        command: "task-delete",
        args: { taskId: "task_tm_delete", mode: "soft", reason: "Full trusted delete" },
        rationale: "Governance delete by full-trusted sender",
      }),
    ]);
    const peerFull = await askAndWait("person_full", "Delete task_tm_delete");
    assert.ok((peerFull.reply?.structuredBody.claim ?? "").includes("[ha:task-delete] executed"));

    // Negative control: unlisted person_stranger stays untrusted under autonomous mode.
    setNextResponses([
      JSON.stringify({
        action: "ha_command",
        command: "task-annotate",
        args: { taskId: "task_tm_target", executionId: "exe_tm_1", note: "Untrusted attempt" },
        rationale: "Should be held",
      }),
    ]);
    const peerStranger = await askAndWait("person_stranger", "Stranger operational attempt");
    assert.ok((peerStranger.reply?.structuredBody.claim ?? "").includes("[ha:task-annotate] proposed"));

    const allProposals = (await ceo("proposals", { status: "pending_approval" })) as {
      readonly proposals: readonly ResidentCeoDelegationProposal[];
      readonly summary?: string;
    };
    assert.ok(allProposals.summary?.includes("sender_trust_below_ha-full-trusted"), allProposals.summary);
    assert.ok(allProposals.summary?.includes("sender_trust_below_ha-operational"), allProposals.summary);
  },
);
