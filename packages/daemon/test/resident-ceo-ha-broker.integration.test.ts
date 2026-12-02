// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import type {
  ResidentCeoActionAuditEntry,
  ResidentCeoDelegationProposal,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import type { CredentialPort } from "../src/daemon-host/agent-runtime-credential-port.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { eventuallyValue, initIngressRepo, rpc } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { evidence } from "./task-surface.fixtures.ts";

function createMemoryVault(): CredentialPort {
  const store = new Map<string, string>();
  let seq = 0;
  return {
    issue: () => `credential:v1:ceo-ha-${String(++seq)}`,
    store: async (reference, value) => void store.set(reference, value),
    resolve: async (reference) => {
      const value = store.get(reference);
      if (!value) throw Object.assign(new Error("unavailable"), { code: "runtime_credential_unavailable" });
      return value;
    },
    remove: async (reference) => void store.delete(reference),
  };
}

function writeBrokerCodexStub(
  parent: string,
  responses: readonly string[],
): {
  readonly executablePath: string;
  readonly statePath: string;
} {
  const statePath = path.join(parent, "codex-ha-broker-turns.json");
  writeFileSync(statePath, JSON.stringify({ turn: 0, responses }));
  const executablePath = writeProviderExecutable(
    path.join(parent, "codex.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "auth" || process.argv[2] === "login") process.exit(0);
if (!(process.argv[2] === "exec" && process.argv.includes("--json"))) process.exit(9);
const prompt = readFileSync(0, "utf8");
const isCeoTurn = prompt.includes("You are the owner's Resident CEO") || prompt.includes("The following is a delegation message from a peer.") || prompt.includes("The following is a message from a peer.");
const statePath = ${JSON.stringify(statePath)};
if (!isCeoTurn && prompt.includes("HOLD_OPEN_WORKER")) {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "worker-hold-open" }));
  const timer = setInterval(() => {}, 1000);
  const stop = () => { clearInterval(timer); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  setTimeout(stop, 30000);
} else {
  let text = "worker runtime completed";
  if (isCeoTurn) {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    text = state.responses[Math.min(state.turn, state.responses.length - 1)] ?? "plain fallback";
    state.turn += 1;
    writeFileSync(statePath, JSON.stringify(state));
  }
  const lines = [
    { type: "thread.started", thread_id: isCeoTurn ? "ceo-ha-broker-session" : "worker-ha-broker-session" },
    { type: "item.completed", item: { id: "msg", type: "agent_message", text } },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  lines.forEach((line, index) => setTimeout(() => console.log(JSON.stringify(line)), index * 15));
}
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
    "- Leaving work manual delays incident recovery.",
    "",
    "## Context",
    "",
    "- Created for Resident CEO brokered HA command integration tests.",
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
    "- Run targeted integration checks.",
    "",
  ].join("\n");
}

async function createWorkRoot(
  host: Awaited<ReturnType<typeof openDaemonHost>>,
  userRoot: string,
  repoId: string,
  workId: string,
  title: string,
  ownerPersonId: string,
  callerAuth: typeof auth,
) {
  const migrated = await host.run(repoId, { kind: "vertical-declaration-migrate" }, callerAuth);
  assert.ok(migrated.outcome === "applied" || migrated.outcome === "no_changes", JSON.stringify(migrated));
  const proposed = await host.run(
    repoId,
    {
      kind: "decision-propose",
      jsonInput: JSON.stringify({
        title: `Work decision for ${workId}`,
        question: `Authorize ${workId}?`,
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
      body: `# Work decision for ${workId}\n\n## 背景\n\nAuthorize test work root.\n\n## 权衡\n\nNeeded for test.\n\n## 结论\n\nProceed.\n`,
    },
    callerAuth,
  );
  assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
  const decisionId =
    (evidence(proposed) as { decisionId?: string; decision?: { decisionId: string } }).decisionId ??
    (evidence(proposed) as { decision?: { decisionId: string } }).decision?.decisionId;
  assert.ok(decisionId, JSON.stringify(proposed));
  signInPolicyTestUser(userRoot, "person_arbiter", [repoId], "admin");
  const arbiterAuth = {
    ...auth,
    oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", { repo: { repoId }, payload: {} }),
  };
  const accepted = await host.run(
    repoId,
    { kind: "decision-accept", decisionId, rationale: "Approved", judgmentOnlyRationale: "Test work root" },
    arbiterAuth,
  );
  assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
  signInPolicyTestUser(userRoot, ownerPersonId, [repoId], "admin");
  const work = await host.run(
    repoId,
    { kind: "task-create", taskId: workId, title, taskClass: "work", decisionRef: decisionId },
    callerAuth,
  );
  assert.equal(work.outcome, "applied", JSON.stringify(work));
}

async function waitForPeerSettled(
  host: Awaited<ReturnType<typeof openDaemonHost>>,
  repoId: string,
  requestId: string,
  callerAuth: typeof auth,
): Promise<PeerRequestV1> {
  return eventuallyValue(
    async () => {
      const inbox = await host.run(repoId, { kind: "peer-inbox", state: "ANSWERED", limit: 50 }, callerAuth);
      assert.ok(inbox.outcome === "applied" || inbox.outcome === "no_changes", JSON.stringify(inbox));
      const requests = (evidence(inbox) as { readonly requests?: readonly PeerRequestV1[] }).requests ?? [];
      const peer = requests.find((item) => item.requestId === requestId);
      if (!peer || peer.reply === null) return undefined;
      const status = (await rpc(host, callerAuth, "repo.residentCeo.status", { repo: { repoId }, payload: {} })) as {
        readonly ok?: boolean;
        readonly profile?: { readonly lastWake?: { readonly status?: string } | null } | null;
      };
      if (status.ok !== true || status.profile?.lastWake?.status === "running") return undefined;
      return peer;
    },
    { timeoutMs: 25_000, intervalMs: 120, label: `peer ${requestId} reply` },
  );
}

test(
  "Scenarios A, B, C, E, F: brokered HA commands via peer ask (quiesce/cancel/release, foreign block, forbidden/governance, N/N-1 legacy, clear-freeze + resume active)",
  { timeout: 150_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-broker-abcef-"));
    const rootDir = path.join(parent, "repo");
    const userRoot = path.join(parent, "user");
    const repoId = "ceo-ha-broker";

    // Seed frozen providerHealth for Scenario F (instance codex-cancel stuck in frozen:true, cooldownUntil:null).
    mkdirSync(userRoot, { recursive: true });
    writeFileSync(
      path.join(userRoot, "runtime-provider-health.json"),
      JSON.stringify(
        {
          "codex-cancel": {
            instanceId: "codex-cancel",
            failureStreak: 3,
            cooldownUntil: null,
            frozen: true,
            frozenUntil: null,
            reason: "provider_quota",
            lastFailureAt: "2026-12-01T00:00:00.000Z",
            lastResetAt: null,
          },
        },
        null,
        2,
      ),
    );

    const stub = writeBrokerCodexStub(parent, []);
    const setNextResponses = (next: readonly string[]) => {
      writeFileSync(stub.statePath, JSON.stringify({ turn: 0, responses: next }));
    };

    const installation = {
      installationId: "ceo-broker-codex",
      kindId: "codex" as const,
      executablePath: stub.executablePath,
      version: "codex-cli 0.159.1",
      observedAt: new Date().toISOString(),
    };
    const cancelInstallation = {
      ...installation,
      installationId: "ceo-broker-codex-cancel",
    };

    initIngressRepo(rootDir, process.getuid?.() ?? 0);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "person_zeyu", [repoId, "@fleet"], "admin");
    const host = await openDaemonHost({
      daemonId: repoId,
      userRoot,
      runtimeCredentialPort: createMemoryVault(),
      runtimeDiscover: () => [installation, cancelInstallation],
    });
    t.after(async () => {
      await host.close();
      removeTempRepository(parent);
    });

    await host.attachmentsSettled();
    for (const [instanceId, installationId] of [
      ["codex-provider", installation.installationId],
      ["codex-cancel", cancelInstallation.installationId],
    ] as const) {
      await registerFixtureRuntimeInstance(host, repoId, auth, {
        instanceId,
        name: `Fixture ${instanceId}`,
        kindId: "codex",
        installationId,
        providerId: "openai",
        models: ["test-model"],
        authMode: "subscription",
        codex: {},
      });
    }

    const zeyuAuth = {
      ...auth,
      oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", { repo: { repoId }, payload: {} }),
    };
    await createWorkRoot(host, userRoot, repoId, "task_broker_work", "Brokered HA Work", "person_zeyu", zeyuAuth);

    // Install worker agent.
    const installed = await host.run(
      repoId,
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "delegated-worker",
          name: "Delegated Worker",
          instructions: "Execute tasks cleanly.",
          runtimes: [{ type: "codex" }],
        },
        expectedVersion: 0,
        idempotencyKey: "install-delegated-worker-broker",
      },
      zeyuAuth,
    );
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));

    // Create tasks for Scenarios A, B, C, F.
    for (const spec of [
      { taskId: "task_own_stop", title: "Own Active Worker Task", goal: "Stopped by peer ask." },
      { taskId: "task_own_leased", title: "Own Leased Task", goal: "Lease released directly by peer ask." },
      { taskId: "task_foreign_lease", title: "Foreign Principal Task", goal: "Held by another principal." },
      { taskId: "task_gov_delete", title: "Governance Delete Target", goal: "Requires owner approval." },
      { taskId: "task_active_resume", title: "Active Unleased Resume Task", goal: "Resumed in place." },
    ]) {
      const created = await host.run(
        repoId,
        {
          kind: "task-create",
          taskId: spec.taskId,
          title: spec.title,
          parentTaskId: "task_broker_work",
          plan: validTaskPlan(spec.title, spec.goal),
        },
        zeyuAuth,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
    }

    // Prepare Scenario A: zeyu starts task_own_stop with a live HOLD_OPEN_WORKER runtime,
    // and also holds an active own lease on task_own_leased (no worker) for direct release.
    assert.equal(
      (await host.run(repoId, { kind: "task-start", taskId: "task_own_stop" }, zeyuAuth)).outcome,
      "applied",
    );
    assert.equal(
      (await host.run(repoId, { kind: "task-start", taskId: "task_own_leased" }, zeyuAuth)).outcome,
      "applied",
    );
    const spawnedHold = await host.spawnRuntime(
      repoId,
      {
        agentId: "delegated-worker",
        taskId: "task_own_stop",
        runtimeInstanceId: "codex-provider",
        model: "test-model",
        prompt: "HOLD_OPEN_WORKER until cancelled",
        dispatchKey: "scenario-a-hold-worker",
      },
      zeyuAuth,
    );
    const liveRuntimeSessionId = String(spawnedHold.runtimeSessionId);
    assert.ok(liveRuntimeSessionId);
    await eventuallyValue(
      async () => {
        const sessionRead = await host.read(
          repoId,
          "repo.agentRuntime.sessions.read",
          { runtimeSessionId: liveRuntimeSessionId },
          zeyuAuth,
        );
        return sessionRead.session.associations.length > 0 ? sessionRead : undefined;
      },
      { timeoutMs: 15_000, intervalMs: 100, label: "live worker association projected" },
    );

    // Prepare Scenario B: person_other starts task_foreign_lease so another principal holds an active lease.
    signInPolicyTestUser(userRoot, "person_other", [repoId], "admin");
    const otherAuth = {
      ...auth,
      oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", { repo: { repoId }, payload: {} }),
    };
    assert.equal(
      (await host.run(repoId, { kind: "task-start", taskId: "task_foreign_lease" }, otherAuth)).outcome,
      "applied",
    );

    // Prepare Scenario F: zeyu starts task_active_resume (status -> active) then releases lease (status remains active, lease released).
    signInPolicyTestUser(userRoot, "person_zeyu", [repoId], "admin");
    assert.equal(
      (
        await host.run(
          repoId,
          { kind: "task-start", taskId: "task_active_resume", executionId: "exe_active_resume_1" },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await host.run(
          repoId,
          { kind: "task-release", taskId: "task_active_resume", reason: "Paused before resume" },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );

    // Verify Scenario F precondition: codex-cancel is frozen with cooldownUntil=null.
    const frozenBefore = (await host.runtimeInstance(
      "daemon.runtimeInstance.show",
      { instanceId: "codex-cancel" },
      zeyuAuth,
      repoId,
    )) as {
      readonly instance?: { readonly providerHealth?: { readonly frozen?: boolean; readonly cooldownUntil?: unknown } };
    };
    assert.equal(frozenBefore.instance?.providerHealth?.frozen, true);
    assert.equal(frozenBefore.instance?.providerHealth?.cooldownUntil, null);

    // Configure & start Resident CEO for person_zeyu with N/N-1 legacy autoApproveSenders + trustedSenders.
    const ceo = (operation: string, payload: Record<string, unknown> = {}) =>
      rpc(host, zeyuAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });
    assert.equal(
      (
        await ceo("config", {
          runtimeInstanceId: "codex-provider",
          model: "test-model",
          heartbeatIntervalSec: 0,
          executionPolicy: "approval-gated",
          defaultWorkId: "task_broker_work",
          defaultAgentId: "delegated-worker",
          autoApproveSenders: ["person_legacy"],
          trustedSenders: ["person_chenyirun=ha-operational"],
        })
      ).ok,
      true,
    );
    assert.equal((await ceo("start")).ok, true);

    // Check status summary includes trustedSenders.
    const statusRes = (await ceo("status")) as { readonly summary?: string };
    assert.ok(statusRes.summary?.includes("trusted=person_chenyirun=ha-operational"), statusRes.summary);

    // Helper to send a peer ask (kind=question) from a specific sender to person_zeyu.
    // Stop watcher briefly while switching the shared local test OIDC session file so watcher auth never races.
    const sendPeerAsk = async (fromPersonId: string, summary: string): Promise<string> => {
      const stopped = await ceo("stop");
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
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
      const reqId = (evidence(asked) as { readonly request?: { readonly requestId: string } }).request?.requestId;
      assert.ok(reqId, JSON.stringify(asked));
      signInPolicyTestUser(userRoot, "person_zeyu", [repoId], "admin");
      const started = await ceo("start");
      assert.equal(started.ok, true, JSON.stringify(started));
      return reqId;
    };

    // --- Scenario A: ha-operational allowlisted sender sends peer ask -> runtime-cancel + task-release on own active leases ---
    setNextResponses([
      JSON.stringify({
        reply: "Stopping own worker and releasing leases for cutover.",
        actions: [
          {
            action: "ha_command",
            command: "runtime-cancel",
            args: { runtimeSessionId: liveRuntimeSessionId },
            rationale: "Stop running worker on task_own_stop",
          },
          {
            action: "ha_command",
            command: "task-release",
            args: { taskId: "task_own_stop", reason: "Cutover quiesce requested by person_chenyirun" },
            rationale: "Ensure own lease on task_own_stop is released",
          },
          {
            action: "ha_command",
            command: "task-release",
            args: { taskId: "task_own_leased", reason: "Cutover quiesce requested by person_chenyirun" },
            rationale: "Release active own lease on task_own_leased",
          },
        ],
      }),
    ]);
    const reqA = await sendPeerAsk(
      "person_chenyirun",
      "Cutover imminent: stop your worker on task_own_stop and release leases on task_own_stop and task_own_leased.",
    );
    const peerA = await waitForPeerSettled(host, repoId, reqA, zeyuAuth);
    const replyTextA = peerA.reply?.structuredBody.claim ?? "";
    assert.ok(replyTextA.includes("[ha:runtime-cancel] executed"), replyTextA);
    assert.ok(
      replyTextA.includes("[ha:task-release] executed: task-release no_changes on task/task_own_stop"),
      replyTextA,
    );
    assert.ok(
      replyTextA.includes("[ha:task-release] executed: task-release applied on task/task_own_leased"),
      replyTextA,
    );

    const shownA = evidence(await host.run(repoId, { kind: "task-show", taskId: "task_own_stop" }, zeyuAuth)) as {
      readonly lease?: { readonly phase?: string } | null;
    };
    assert.ok(shownA.lease === null || shownA.lease?.phase === "released", JSON.stringify(shownA.lease));
    const shownALeased = evidence(
      await host.run(repoId, { kind: "task-show", taskId: "task_own_leased" }, zeyuAuth),
    ) as {
      readonly lease?: { readonly phase?: string } | null;
    };
    assert.ok(
      shownALeased.lease === null || shownALeased.lease?.phase === "released",
      JSON.stringify(shownALeased.lease),
    );

    // --- Scenario B: Foreign principal active lease MUST fail closed with resident_ceo_foreign_lease_blocked ---
    setNextResponses([
      JSON.stringify({
        action: "ha_command",
        command: "task-release",
        args: { taskId: "task_foreign_lease", reason: "Attempt foreign release" },
        rationale: "Release foreign lease",
      }),
    ]);
    const reqB = await sendPeerAsk("person_chenyirun", "Release task_foreign_lease held by person_other.");
    const peerB = await waitForPeerSettled(host, repoId, reqB, zeyuAuth);
    const replyTextB = peerB.reply?.structuredBody.claim ?? "";
    assert.ok(replyTextB.includes("resident_ceo_foreign_lease_blocked"), replyTextB);
    const shownB = evidence(await host.run(repoId, { kind: "task-show", taskId: "task_foreign_lease" }, zeyuAuth)) as {
      readonly lease?: {
        readonly phase?: string;
        readonly actor?: { readonly principal?: { readonly personId?: string } };
      } | null;
    };
    assert.equal(shownB.lease?.phase, "held");
    assert.equal(shownB.lease?.actor?.principal?.personId, "person_other");

    // --- Scenario C: host_admin_forbidden denied; high_impact_governance queued pending_approval -> owner approves ---
    setNextResponses([
      JSON.stringify({
        actions: [
          { action: "ha_command", command: "daemon-stop", args: {}, rationale: "Try forbidden daemon-stop" },
          {
            action: "ha_command",
            command: "task-delete",
            args: { taskId: "task_gov_delete", mode: "soft", reason: "Delete obsolete task" },
            rationale: "High-impact governance delete",
          },
        ],
      }),
    ]);
    const reqC = await sendPeerAsk("person_chenyirun", "Stop daemon and delete task_gov_delete.");
    const peerC = await waitForPeerSettled(host, repoId, reqC, zeyuAuth);
    const replyTextC = peerC.reply?.structuredBody.claim ?? "";
    assert.ok(replyTextC.includes("resident_ceo_ha_command_forbidden"), replyTextC);
    assert.ok(replyTextC.includes("[ha:task-delete] proposed"), replyTextC);

    const proposalsC = (await ceo("proposals", { status: "pending_approval" })) as {
      readonly proposals: readonly ResidentCeoDelegationProposal[];
    };
    const deleteProposal = proposalsC.proposals.find((p) => p.haCommand?.command === "task-delete");
    assert.ok(deleteProposal, JSON.stringify(proposalsC.proposals));
    const approveC = (await ceo("approve", { proposalId: deleteProposal.proposalId })) as {
      readonly summary?: string;
      readonly proposal: ResidentCeoDelegationProposal;
    };
    assert.equal(approveC.proposal.status, "promoted", JSON.stringify(approveC.proposal));
    assert.ok(approveC.summary?.includes("ha_command task-delete"), approveC.summary);

    // --- Scenario E: N/N-1 legacy autoApproveSenders (delegation-only) queues operational ha_command, runs read_only ---
    setNextResponses([
      JSON.stringify({
        actions: [
          { action: "ha_command", command: "task-list", args: {}, rationale: "Read task list" },
          {
            action: "ha_command",
            command: "task-annotate",
            args: { taskId: "task_active_resume", executionId: "exe_active_resume_1", note: "From legacy sender" },
            rationale: "Operational write from legacy sender",
          },
        ],
      }),
    ]);
    const reqE = await sendPeerAsk("person_legacy", "List tasks and annotate task_active_resume.");
    const peerE = await waitForPeerSettled(host, repoId, reqE, zeyuAuth);
    const replyTextE = peerE.reply?.structuredBody.claim ?? "";
    assert.ok(replyTextE.includes("[ha:task-list] executed"), replyTextE);
    assert.ok(replyTextE.includes("[ha:task-annotate] proposed"), replyTextE);

    // --- Scenario F: Real ops loop — clear-freeze on frozen instance + task-start & agent-run on active unleased task ---
    setNextResponses([
      JSON.stringify({
        reply: "Unfreezing codex-cancel and resuming active task_active_resume in place.",
        actions: [
          {
            action: "ha_command",
            command: "runtime-instance-update",
            args: { instanceId: "codex-cancel", clearFreeze: true },
            rationale: "Clear stale freeze on codex-cancel",
          },
          {
            action: "ha_command",
            command: "task-start",
            args: { taskId: "task_active_resume" },
            rationale: "Re-acquire lease on active unleased task in place",
          },
          {
            action: "ha_command",
            command: "agent-run",
            args: {
              taskId: "task_active_resume",
              agentId: "delegated-worker",
              runtimeInstanceId: "codex-provider",
              model: "test-model",
              prompt: "Resume active task_active_resume in place.",
            },
            rationale: "Continue execution on existing task without creating a duplicate",
          },
        ],
      }),
    ]);
    const reqF = await sendPeerAsk("person_chenyirun", "Unfreeze codex-cancel and resume active task_active_resume.");
    const peerF = await waitForPeerSettled(host, repoId, reqF, zeyuAuth);
    const replyTextF = peerF.reply?.structuredBody.claim ?? "";
    assert.ok(replyTextF.includes("[ha:runtime-instance-update] executed"), replyTextF);
    assert.ok(replyTextF.includes("[ha:task-start] executed"), replyTextF);
    assert.ok(replyTextF.includes("[ha:agent-run] executed"), replyTextF);

    const frozenAfter = (await host.runtimeInstance(
      "daemon.runtimeInstance.show",
      { instanceId: "codex-cancel" },
      zeyuAuth,
      repoId,
    )) as {
      readonly instance?: {
        readonly providerHealth?: { readonly frozen?: boolean; readonly lastResetAt?: string | null };
      };
    };
    assert.equal(frozenAfter.instance?.providerHealth?.frozen, false);
    assert.ok(frozenAfter.instance?.providerHealth?.lastResetAt);

    const shownF = evidence(await host.run(repoId, { kind: "task-show", taskId: "task_active_resume" }, zeyuAuth)) as {
      readonly task?: { readonly status?: string };
      readonly executions?: readonly {
        readonly executionId?: string;
        readonly actor?: { readonly executor?: { readonly id?: string } | null };
      }[];
      readonly lease?: {
        readonly phase?: string;
        readonly actor?: { readonly principal?: { readonly personId?: string } };
      } | null;
    };
    assert.equal(shownF.task?.status, "active");
    assert.equal(shownF.executions?.length, 1, JSON.stringify(shownF.executions));
    assert.equal(shownF.executions?.[0]?.executionId, "exe_active_resume_1");
    assert.match(shownF.executions?.[0]?.actor?.executor?.id ?? "", /^runtime-session:runtime_/u);
    assert.ok(
      shownF.lease === null ||
        shownF.lease?.phase === "released" ||
        (shownF.lease?.phase === "held" && shownF.lease?.actor?.principal?.personId === "person_zeyu"),
      JSON.stringify(shownF.lease),
    );

    // Verify full audit trail on profile contains triggerPeerRequestId, commandKind, riskTier, senderTrust.
    const finalStatus = (await ceo("status")) as {
      readonly profile?: { readonly actionAuditLog?: readonly ResidentCeoActionAuditEntry[] };
    };
    const audit = finalStatus.profile?.actionAuditLog ?? [];
    assert.ok(
      audit.some(
        (entry) =>
          entry.commandKind === "runtime-cancel" &&
          entry.triggerPeerRequestId === reqA &&
          entry.actorPersonId === "person_chenyirun" &&
          entry.outcome === "executed",
      ),
      JSON.stringify(audit),
    );
    assert.ok(
      audit.some(
        (entry) =>
          entry.commandKind === "task-release" &&
          entry.targetRef === "task/task_own_stop" &&
          entry.triggerPeerRequestId === reqA &&
          entry.actorPersonId === "person_chenyirun" &&
          entry.outcome === "executed",
      ),
      JSON.stringify(audit),
    );
    assert.ok(
      audit.some(
        (entry) =>
          entry.commandKind === "task-release" &&
          entry.targetRef === "task/task_own_leased" &&
          entry.triggerPeerRequestId === reqA &&
          entry.actorPersonId === "person_chenyirun" &&
          entry.outcome === "executed",
      ),
      JSON.stringify(audit),
    );
    assert.ok(
      audit.some(
        (entry) =>
          entry.commandKind === "runtime-instance-update" &&
          entry.triggerPeerRequestId === reqF &&
          entry.outcome === "executed",
      ),
      JSON.stringify(audit),
    );
    assert.ok(
      audit.some(
        (entry) =>
          entry.commandKind === "task-start" && entry.triggerPeerRequestId === reqF && entry.outcome === "executed",
      ),
      JSON.stringify(audit),
    );
    assert.ok(
      audit.some(
        (entry) =>
          entry.commandKind === "agent-run" && entry.triggerPeerRequestId === reqF && entry.outcome === "executed",
      ),
      JSON.stringify(audit),
    );
  },
);

test(
  "Scenario D: Decision Model Approval Gate governs brokered ha_command in secondary-guard and auto-promote modes",
  { timeout: 150_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-broker-gate-"));
    const rootDir = path.join(parent, "repo");
    const userRoot = path.join(parent, "user");
    const repoId = "ceo-ha-gate";
    const vault = createMemoryVault();

    const responseQueue: {
      readonly choice: string;
      readonly probabilities: Readonly<Record<string, number>>;
    }[] = [
      // 1. secondary-guard: approve_low_risk (0.94 >= 0.85) -> executes
      {
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.94, require_human_approval: 0.04, insufficient_information: 0.02 },
      },
      // 2. secondary-guard: require_human_approval -> held pending_approval
      {
        choice: "require_human_approval",
        probabilities: { approve_low_risk: 0.08, require_human_approval: 0.88, insufficient_information: 0.04 },
      },
      // 3. auto-promote untrusted: approve_low_risk below threshold (0.70 < 0.85) -> held
      {
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.7, require_human_approval: 0.2, insufficient_information: 0.1 },
      },
      // 4. auto-promote untrusted: insufficient_information -> held
      {
        choice: "insufficient_information",
        probabilities: { approve_low_risk: 0.1, require_human_approval: 0.15, insufficient_information: 0.75 },
      },
      // 5. auto-promote untrusted: approve_low_risk (0.93 >= 0.85) -> executes
      {
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.93, require_human_approval: 0.04, insufficient_information: 0.03 },
      },
    ];

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const next = responseQueue.shift();
        if (!next) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "unexpected extra decision request" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "decider-v1",
            usage: { total_input_tokens: 40, total_output_tokens: 1 },
            answers: { decision: { type: "choice", choice: next.choice, probabilities: next.probabilities } },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    const stub = writeBrokerCodexStub(parent, [
      JSON.stringify({
        action: "ha_command",
        command: "task-annotate",
        args: { taskId: "task_gate_1", executionId: "exe_gate_1", note: "Note 1" },
        rationale: "Safe note 1",
      }),
      JSON.stringify({
        action: "ha_command",
        command: "task-annotate",
        args: { taskId: "task_gate_1", executionId: "exe_gate_1", note: "Note 2" },
        rationale: "Guarded note 2",
      }),
      JSON.stringify({
        action: "ha_command",
        command: "task-annotate",
        args: { taskId: "task_gate_1", executionId: "exe_gate_1", note: "Note 3" },
        rationale: "Low confidence note 3",
      }),
      JSON.stringify({
        action: "ha_command",
        command: "task-annotate",
        args: { taskId: "task_gate_1", executionId: "exe_gate_1", note: "Note 4" },
        rationale: "Abstain note 4",
      }),
      JSON.stringify({
        action: "ha_command",
        command: "task-annotate",
        args: { taskId: "task_gate_1", executionId: "exe_gate_1", note: "Note 5" },
        rationale: "Auto-promote note 5",
      }),
    ]);
    const installation = {
      installationId: "ceo-gate-codex",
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
      runtimeCredentialPort: vault,
    });
    t.after(async () => {
      await host.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempRepository(parent);
    });

    await host.attachmentsSettled();
    await registerFixtureRuntimeInstance(host, repoId, auth, {
      instanceId: "codex-provider",
      name: "Gate fixture",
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
    await createWorkRoot(host, userRoot, repoId, "task_gate_work", "Gate Work", "person_zeyu", zeyuAuth);
    assert.equal(
      (
        await host.run(
          repoId,
          {
            kind: "task-create",
            taskId: "task_gate_1",
            title: "Gate Target Task",
            parentTaskId: "task_gate_work",
            plan: validTaskPlan("Gate Target Task", "Verify gate verdicts."),
          },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (await host.run(repoId, { kind: "task-start", taskId: "task_gate_1", executionId: "exe_gate_1" }, zeyuAuth))
        .outcome,
      "applied",
    );

    // Register local HTTP decision provider.
    const providerCreated = await host.decisionProvider(
      "daemon.provider.create",
      {
        type: "decisions",
        providerId: "local-decider",
        vendor: "decisions-http",
        name: "Local Test Decider",
        model: "decider-v1",
        baseUrl: `http://127.0.0.1:${String(port)}`,
        apiKey: "sk-test-decider-key",
        maxRetries: 0,
      },
      zeyuAuth,
    );
    assert.equal(providerCreated.ok, true, JSON.stringify(providerCreated));

    const ceo = (operation: string, payload: Record<string, unknown> = {}) =>
      rpc(host, zeyuAuth, `repo.residentCeo.${operation}`, { repo: { repoId }, payload });

    // 1) secondary-guard mode for ha-operational sender.
    assert.equal(
      (
        await ceo("config", {
          runtimeInstanceId: "codex-provider",
          model: "test-model",
          heartbeatIntervalSec: 0,
          executionPolicy: "approval-gated",
          trustedSenders: ["person_chenyirun=ha-operational"],
          gateMode: "secondary-guard",
          gateProviderId: "local-decider",
          gateMinConfidence: 0.85,
        })
      ).ok,
      true,
    );
    assert.equal((await ceo("start")).ok, true);

    const askFrom = async (from: string, summary: string) => {
      const stopped = await ceo("stop");
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      signInPolicyTestUser(userRoot, from, [repoId], "admin");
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
      const reqId = (evidence(asked) as { readonly request?: { readonly requestId: string } }).request?.requestId;
      assert.ok(reqId);
      signInPolicyTestUser(userRoot, "person_zeyu", [repoId], "admin");
      const started = await ceo("start");
      assert.equal(started.ok, true, JSON.stringify(started));
      return waitForPeerSettled(host, repoId, reqId, zeyuAuth);
    };

    const g1 = await askFrom("person_chenyirun", "Gate test 1: approve");
    assert.ok(
      (g1.reply?.structuredBody.claim ?? "").includes("[ha:task-annotate] executed"),
      g1.reply?.structuredBody.claim,
    );

    const g2 = await askFrom("person_chenyirun", "Gate test 2: require human");
    assert.ok(
      (g2.reply?.structuredBody.claim ?? "").includes("[ha:task-annotate] proposed"),
      g2.reply?.structuredBody.claim,
    );

    // 2) auto-promote mode for untrusted sender.
    assert.equal(
      (
        await ceo("config", {
          runtimeInstanceId: "codex-provider",
          model: "test-model",
          heartbeatIntervalSec: 0,
          executionPolicy: "approval-gated",
          gateMode: "auto-promote",
          gateProviderId: "local-decider",
          gateMinConfidence: 0.85,
        })
      ).ok,
      true,
    );

    const g3 = await askFrom("person_stranger", "Gate test 3: low confidence");
    assert.ok(
      (g3.reply?.structuredBody.claim ?? "").includes("[ha:task-annotate] proposed"),
      g3.reply?.structuredBody.claim,
    );

    const g4 = await askFrom("person_stranger", "Gate test 4: abstain");
    assert.ok(
      (g4.reply?.structuredBody.claim ?? "").includes("[ha:task-annotate] proposed"),
      g4.reply?.structuredBody.claim,
    );

    const g5 = await askFrom("person_stranger", "Gate test 5: high confidence auto-promote");
    assert.ok(
      (g5.reply?.structuredBody.claim ?? "").includes("[ha:task-annotate] executed"),
      g5.reply?.structuredBody.claim,
    );

    const allProposals = (await ceo("proposals")) as { readonly proposals: readonly ResidentCeoDelegationProposal[] };
    assert.ok(allProposals.proposals.some((p) => p.gateVerdict?.fallbackReason === "selected_require_human_approval"));
    assert.ok(allProposals.proposals.some((p) => p.gateVerdict?.fallbackReason === "confidence_below_threshold"));
    assert.ok(
      allProposals.proposals.some((p) => p.gateVerdict?.fallbackReason === "abstained_insufficient_information"),
    );
    assert.ok(allProposals.proposals.some((p) => p.status === "promoted" && p.approvalMode === "decider-auto"));
  },
);
