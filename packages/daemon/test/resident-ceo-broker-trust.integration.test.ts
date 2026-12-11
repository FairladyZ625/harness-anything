// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { PeerRequestV1 } from "@harness-anything/kernel/internal/domain/peer-collaboration.ts";
import type {
  ResidentCeoActionAuditEntry,
  ResidentCeoDelegationProposal,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import {
  createMemoryCredentialVault,
  createResidentCeoWorkRoot,
  openResidentCeoDaemonHarness,
  rpcRaw,
  validResidentCeoTaskPlan,
  waitForResidentCeoPeerSettled,
  writeCodexTurnStub,
  type DaemonCallerAuth,
  type DaemonHostHandle,
} from "./fixtures/daemon-pilot-harness.ts";
import { eventuallyValue, initIngressRepo, rpc } from "./fixtures/runtime-ingress.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { registerBootstrappedDaemonRepo, registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { evidence } from "./task-surface.fixtures.ts";

type QueuedDecisionResponse =
  | {
      readonly status: 200;
      readonly choice: string;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly model?: string;
    }
  | {
      readonly status: 500;
      readonly error: string;
    };

async function startDecisionStubServer(t: TestContext, queue: QueuedDecisionResponse[]) {
  const receivedRequests: Record<string, unknown>[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim().length > 0) receivedRequests.push(JSON.parse(raw) as Record<string, unknown>);
      const next = queue.shift();
      if (!next) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unexpected extra decision request" } }));
        return;
      }
      if (next.status !== 200) {
        res.writeHead(next.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: next.error } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: next.model ?? "decider-v1",
          usage: { total_input_tokens: 42, total_output_tokens: 1 },
          answers: { decision: { type: "choice", choice: next.choice, probabilities: next.probabilities } },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { port, receivedRequests };
}

async function sendPeerQuestion(
  host: DaemonHostHandle,
  userRoot: string,
  repoId: string,
  ceo: (operation: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ownerPersonId: string,
  fromPersonId: string,
  summary: string,
): Promise<string> {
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
      toPersonId: ownerPersonId,
      summary,
      claim: summary,
      requestedAction: summary,
    },
    senderAuth,
  );
  assert.equal(asked.outcome, "applied", JSON.stringify(asked));
  const reqId = (evidence(asked) as { readonly request?: { readonly requestId: string } }).request?.requestId;
  assert.ok(reqId, JSON.stringify(asked));
  signInPolicyTestUser(userRoot, ownerPersonId, [repoId], "admin");
  const started = await ceo("start");
  assert.equal(started.ok, true, JSON.stringify(started));
  return reqId;
}

async function installDelegatedWorker(
  host: DaemonHostHandle,
  repoId: string,
  callerAuth: DaemonCallerAuth,
  idempotencyKey: string,
): Promise<void> {
  const installed = await host.run(
    repoId,
    {
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "delegated-worker",
        name: "Delegated Worker",
        instructions: "Execute approved delegated tasks and verify every requirement.",
        runtimes: [{ type: "codex" }],
      },
      expectedVersion: 0,
      idempotencyKey,
    },
    callerAuth,
  );
  assert.equal(installed.outcome, "applied", JSON.stringify(installed));
}

test(
  "Scenarios A, B, C, E, F: brokered HA commands via peer ask (quiesce/cancel/release, foreign block, forbidden/governance, N/N-1 legacy, clear-freeze + resume active)",
  { timeout: 150_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-broker-abcef-"));
    const rootDir = path.join(parent, "repo");
    const userRoot = path.join(parent, "user");
    const repoId = "ceo-ha-broker";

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

    const stub = writeCodexTurnStub(parent, [], {
      mode: "ceo",
      stateFileName: "codex-ha-broker-turns.json",
      threadPrefix: "ceo-ha-broker",
      fallbackText: "plain fallback",
      holdOpenWorker: true,
    });

    const installation = {
      installationId: "ceo-broker-codex",
      kindId: "codex" as const,
      executablePath: stub.executablePath,
      version: "codex-cli 0.159.1",
      observedAt: new Date().toISOString(),
    };
    const cancelInstallation = { ...installation, installationId: "ceo-broker-codex-cancel" };

    initIngressRepo(rootDir, process.getuid?.() ?? 0);
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    signInPolicyTestUser(userRoot, "person_zeyu", [repoId, "@fleet"], "admin");
    const host = await openDaemonHost({
      daemonId: repoId,
      userRoot,
      runtimeCredentialPort: createMemoryCredentialVault("ceo-ha"),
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
    await createResidentCeoWorkRoot(
      host,
      userRoot,
      repoId,
      "task_broker_work",
      "Brokered HA Work",
      "person_zeyu",
      zeyuAuth,
    );
    await installDelegatedWorker(host, repoId, zeyuAuth, "install-delegated-worker-broker");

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
          plan: validResidentCeoTaskPlan(spec.title, spec.goal),
        },
        zeyuAuth,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
    }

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

    signInPolicyTestUser(userRoot, "person_other", [repoId], "admin");
    const otherAuth = {
      ...auth,
      oidcPrincipal: await host.sessionPrincipal(auth, "repo.residentCeo.status", { repo: { repoId }, payload: {} }),
    };
    assert.equal(
      (await host.run(repoId, { kind: "task-start", taskId: "task_foreign_lease" }, otherAuth)).outcome,
      "applied",
    );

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

    const statusRes = (await ceo("status")) as { readonly summary?: string };
    assert.ok(statusRes.summary?.includes("trusted=person_chenyirun=ha-operational"), statusRes.summary);

    const sendPeerAsk = (from: string, summary: string) =>
      sendPeerQuestion(host, userRoot, repoId, ceo, "person_zeyu", from, summary);

    stub.setNextResponses([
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
    const peerA = await waitForResidentCeoPeerSettled(host, repoId, reqA, zeyuAuth);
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
    ) as { readonly lease?: { readonly phase?: string } | null };
    assert.ok(
      shownALeased.lease === null || shownALeased.lease?.phase === "released",
      JSON.stringify(shownALeased.lease),
    );

    stub.setNextResponses([
      JSON.stringify({
        action: "ha_command",
        command: "task-release",
        args: { taskId: "task_foreign_lease", reason: "Attempt foreign release" },
        rationale: "Release foreign lease",
      }),
    ]);
    const reqB = await sendPeerAsk("person_chenyirun", "Release task_foreign_lease held by person_other.");
    const peerB = await waitForResidentCeoPeerSettled(host, repoId, reqB, zeyuAuth);
    assert.ok((peerB.reply?.structuredBody.claim ?? "").includes("resident_ceo_foreign_lease_blocked"));
    const shownB = evidence(await host.run(repoId, { kind: "task-show", taskId: "task_foreign_lease" }, zeyuAuth)) as {
      readonly lease?: {
        readonly phase?: string;
        readonly actor?: { readonly principal?: { readonly personId?: string } };
      } | null;
    };
    assert.equal(shownB.lease?.phase, "held");
    assert.equal(shownB.lease?.actor?.principal?.personId, "person_other");

    stub.setNextResponses([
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
    const peerC = await waitForResidentCeoPeerSettled(host, repoId, reqC, zeyuAuth);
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

    stub.setNextResponses([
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
    const peerE = await waitForResidentCeoPeerSettled(host, repoId, reqE, zeyuAuth);
    const replyTextE = peerE.reply?.structuredBody.claim ?? "";
    assert.ok(replyTextE.includes("[ha:task-list] executed"), replyTextE);
    assert.ok(replyTextE.includes("[ha:task-annotate] proposed"), replyTextE);

    stub.setNextResponses([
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
    const peerF = await waitForResidentCeoPeerSettled(host, repoId, reqF, zeyuAuth);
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
    const { port } = await startDecisionStubServer(t, [
      {
        status: 200,
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.94, require_human_approval: 0.04, insufficient_information: 0.02 },
      },
      {
        status: 200,
        choice: "require_human_approval",
        probabilities: { approve_low_risk: 0.08, require_human_approval: 0.88, insufficient_information: 0.04 },
      },
      {
        status: 200,
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.7, require_human_approval: 0.2, insufficient_information: 0.1 },
      },
      {
        status: 200,
        choice: "insufficient_information",
        probabilities: { approve_low_risk: 0.1, require_human_approval: 0.15, insufficient_information: 0.75 },
      },
      {
        status: 200,
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.93, require_human_approval: 0.04, insufficient_information: 0.03 },
      },
    ]);

    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-ceo-broker-gate-",
      repoId: "ceo-ha-gate",
      installationId: "ceo-gate-codex",
      initialPersonId: "person_zeyu",
      initialRepos: ["ceo-ha-gate", "@fleet"],
      hostOptions: { runtimeCredentialPort: createMemoryCredentialVault("ceo-gate") },
      turnStub: {
        responses: [1, 2, 3, 4, 5].map((n) =>
          JSON.stringify({
            action: "ha_command",
            command: "task-annotate",
            args: { taskId: "task_gate_1", executionId: "exe_gate_1", note: `Note ${n}` },
            rationale: `Gate note ${n}`,
          }),
        ),
        options: { mode: "ceo", threadPrefix: "ceo-ha-broker", fallbackText: "plain fallback" },
      },
    });

    const zeyuAuth = await h.signInAuth("person_zeyu", [h.repoId, "@fleet"]);
    await createResidentCeoWorkRoot(
      h.host,
      h.userRoot,
      h.repoId,
      "task_gate_work",
      "Gate Work",
      "person_zeyu",
      zeyuAuth,
    );
    assert.equal(
      (
        await h.host.run(
          h.repoId,
          {
            kind: "task-create",
            taskId: "task_gate_1",
            title: "Gate Target Task",
            parentTaskId: "task_gate_work",
            plan: validResidentCeoTaskPlan("Gate Target Task", "Verify gate verdicts."),
          },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (await h.host.run(h.repoId, { kind: "task-start", taskId: "task_gate_1", executionId: "exe_gate_1" }, zeyuAuth))
        .outcome,
      "applied",
    );

    const providerCreated = await h.host.decisionProvider(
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

    const ceo = h.ceoFor(zeyuAuth);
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
      const reqId = await sendPeerQuestion(h.host, h.userRoot, h.repoId, ceo, "person_zeyu", from, summary);
      return waitForResidentCeoPeerSettled(h.host, h.repoId, reqId, zeyuAuth);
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

test(
  "Phase 3 Decisions API approval gate: auto-promote, fail-closed fallbacks, secondary-guard, and mode=off regression",
  { timeout: 150_000 },
  async (t) => {
    const { port, receivedRequests } = await startDecisionStubServer(t, [
      {
        status: 200,
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.94, require_human_approval: 0.04, insufficient_information: 0.02 },
        model: "decider-v1-resolved",
      },
      {
        status: 200,
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.7, require_human_approval: 0.2, insufficient_information: 0.1 },
      },
      {
        status: 200,
        choice: "require_human_approval",
        probabilities: { approve_low_risk: 0.05, require_human_approval: 0.9, insufficient_information: 0.05 },
      },
      {
        status: 200,
        choice: "insufficient_information",
        probabilities: { approve_low_risk: 0.1, require_human_approval: 0.1, insufficient_information: 0.8 },
      },
      { status: 500, error: "decider upstream failure" },
      {
        status: 200,
        choice: "require_human_approval",
        probabilities: { approve_low_risk: 0.08, require_human_approval: 0.88, insufficient_information: 0.04 },
      },
      {
        status: 200,
        choice: "approve_low_risk",
        probabilities: { approve_low_risk: 0.92, require_human_approval: 0.05, insufficient_information: 0.03 },
      },
    ]);

    const proposalResponses = [
      { title: "Auto-promote safe test task", prompt: "Add parser unit tests." },
      { title: "Low confidence refactor", prompt: "Refactor shared state." },
      { title: "Risky credential rotation", prompt: "Rotate secrets across prod." },
      { title: "Ambiguous request", prompt: "Fix it." },
      { title: "Provider error request", prompt: "Run check during outage." },
      { title: "Missing provider request", prompt: "Run check with unknown provider." },
      { title: "Secondary guard intercepted", prompt: "Delete archived records." },
      { title: "Secondary guard approved", prompt: "Add read-only status metric." },
      { title: "Phase 2 off allowlist task", prompt: "Run allowlist without gate." },
    ].map((item) =>
      JSON.stringify({
        action: "propose_task",
        title: item.title,
        workId: "task_ceo_p3_work",
        agentId: "delegated-worker",
        prompt: item.prompt,
        rationale: `Proposal for ${item.title}`,
      }),
    );

    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-ceo-p3-gate-",
      repoId: "ceo-p3-gate",
      installationId: "ceo-p3-codex",
      initialPersonId: "person_bob",
      hostOptions: { runtimeCredentialPort: createMemoryCredentialVault("ceo-p3") },
      turnStub: {
        responses: proposalResponses,
        options: { mode: "peer", threadPrefix: "ceo-phase3", stateFileName: "codex-p3-turns.json" },
      },
    });

    const bobAuth = await h.signInAuth("person_bob");
    await createResidentCeoWorkRoot(
      h.host,
      h.userRoot,
      h.repoId,
      "task_ceo_p3_work",
      "Resident CEO Phase 3 Work",
      "person_bob",
      bobAuth,
    );
    await installDelegatedWorker(h.host, h.repoId, bobAuth, "install-delegated-worker-p3");

    const providerCreated = await h.host.decisionProvider(
      "daemon.provider.create",
      {
        type: "decisions",
        providerId: "gate-decider",
        vendor: "decisions-http",
        name: "Loopback Phase 3 Decider",
        model: "decider-v1",
        baseUrl: `http://127.0.0.1:${String(port)}`,
        apiKey: "sk-test-decider-key",
        maxRetries: 0,
      },
      bobAuth,
    );
    assert.equal(providerCreated.ok, true, JSON.stringify(providerCreated));

    const ceo = h.ceoFor(bobAuth);
    const waitForProposal = async (peerRequestId: string, label: string, timeoutMs = 45_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const status = await ceo("status");
        const profile = status.profile as {
          readonly lastWake?: { readonly status?: string; readonly detail?: string | null } | null;
          readonly proposals?: readonly ResidentCeoDelegationProposal[];
        } | null;
        assert.notEqual(
          profile?.lastWake?.status,
          "failed",
          `${label}: resident CEO wake failed: ${JSON.stringify(profile?.lastWake)}`,
        );
        const match = (profile?.proposals ?? []).find((entry) => entry.peerRequestId === peerRequestId);
        if (match && profile?.lastWake?.status === "succeeded") return match;
        if (Date.now() >= deadline) {
          assert.fail(
            `${label}: timed out waiting for ${peerRequestId}; lastWake=${JSON.stringify(profile?.lastWake)} proposals=${JSON.stringify(profile?.proposals)}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    const sendDelegationAndWait = async (summary: string, label: string) => {
      assert.equal((await ceo("stop")).ok, true);
      const aliceAuth = await h.signInAuth("person_alice");
      const delegated = await h.host.run(
        h.repoId,
        { kind: "peer-ask", requestKind: "delegate", toPersonId: "person_bob", summary },
        aliceAuth,
      );
      assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
      const { request } = evidence(delegated) as { request: PeerRequestV1 };
      signInPolicyTestUser(h.userRoot, "person_bob", [h.repoId], "admin");
      assert.equal((await ceo("start")).ok, true);
      return { peerRequestId: request.requestId, proposal: await waitForProposal(request.requestId, label) };
    };

    const configured = await ceo("config", {
      runtimeInstanceId: "codex-provider",
      model: "test-model",
      heartbeatIntervalSec: 300,
      executionPolicy: "approval-gated",
      defaultWorkId: "task_ceo_p3_work",
      defaultAgentId: "delegated-worker",
      gateMode: "auto-promote",
      gateProviderId: "gate-decider",
      gateMinConfidence: 0.85,
    });
    assert.equal(configured.ok, true, JSON.stringify(configured));
    const statusView = await ceo("status");
    assert.match(String(statusView.summary), /gate=auto-promote\(gate-decider\)@0\.85/u);

    const pos = await sendDelegationAndWait("Add parser unit tests", "auto-promote positive");
    assert.equal(pos.proposal.status, "promoted", JSON.stringify(pos.proposal));
    assert.equal(pos.proposal.approvalMode, "decider-auto");
    assert.equal(pos.proposal.dispatchError, null, JSON.stringify(pos.proposal));
    assert.equal(typeof pos.proposal.dispatchRuntimeSessionId, "string");
    assert.ok((pos.proposal.dispatchRuntimeSessionId ?? "").length > 0);
    assert.equal(pos.proposal.gateVerdict?.mode, "auto-promote");
    assert.equal(pos.proposal.gateVerdict?.selected, "approve_low_risk");
    assert.equal(pos.proposal.gateVerdict?.confidence, 0.94);
    assert.equal(pos.proposal.gateVerdict?.providerId, "gate-decider");
    assert.equal(pos.proposal.gateVerdict?.model, "decider-v1-resolved");
    assert.equal(pos.proposal.gateVerdict?.fallbackReason, null);

    const startedTask = evidence(
      await h.host.run(h.repoId, { kind: "task-show", taskId: pos.proposal.promotedTaskId }, bobAuth),
    ) as { task: { readonly status: string } };
    assert.equal(startedTask.task.status, "active");

    const firstReq = receivedRequests[0] as {
      readonly state: readonly string[];
      readonly questions: {
        readonly decision: {
          readonly type: string;
          readonly abstainOptionId: string;
          readonly criteria: Record<string, unknown>;
        };
      };
    };
    assert.equal(firstReq.questions.decision.type, "choice");
    assert.equal(firstReq.questions.decision.abstainOptionId, "insufficient_information");
    assert.deepEqual(Object.keys(firstReq.questions.decision.criteria).sort(), [
      "approve_low_risk",
      "insufficient_information",
      "require_human_approval",
    ]);
    assert.match(firstReq.state[0] ?? "", /<<<UNTRUSTED_PROPOSAL_JSON_START>>>/u);
    assert.ok(!(firstReq.state[0] ?? "").includes("ceo-phase3-session"));

    const proposalsSummary = await ceo("proposals");
    assert.match(String(proposalsSummary.summary), /approval=decider-auto/u);
    assert.match(String(proposalsSummary.summary), /gate=auto-promote:approve_low_risk\(0\.94\/0\.85\)/u);

    const lowConf = await sendDelegationAndWait("Refactor shared state", "auto-promote low confidence");
    assert.equal(lowConf.proposal.status, "pending_approval");
    assert.equal(lowConf.proposal.promotedTaskId, null);
    assert.equal(lowConf.proposal.gateVerdict?.fallbackReason, "confidence_below_threshold");

    const humanReq = await sendDelegationAndWait("Rotate secrets across prod", "auto-promote require human");
    assert.equal(humanReq.proposal.status, "pending_approval");
    assert.equal(humanReq.proposal.gateVerdict?.selected, "require_human_approval");
    assert.equal(humanReq.proposal.gateVerdict?.fallbackReason, "selected_require_human_approval");

    const abstained = await sendDelegationAndWait("Fix it", "auto-promote abstain");
    assert.equal(abstained.proposal.status, "pending_approval");
    assert.equal(abstained.proposal.gateVerdict?.selected, "insufficient_information");
    assert.equal(abstained.proposal.gateVerdict?.fallbackReason, "abstained_insufficient_information");

    const providerErr = await sendDelegationAndWait("Run check during outage", "auto-promote provider error");
    assert.equal(providerErr.proposal.status, "pending_approval");
    assert.equal(providerErr.proposal.gateVerdict?.selected, null);
    assert.match(providerErr.proposal.gateVerdict?.fallbackReason ?? "", /decision_transport/u);

    assert.equal((await ceo("stop")).ok, true);
    assert.equal(
      (
        await ceo("config", {
          runtimeInstanceId: "codex-provider",
          model: "test-model",
          heartbeatIntervalSec: 300,
          gateProviderId: "missing-provider",
        })
      ).ok,
      true,
    );
    const missingProvider = await sendDelegationAndWait("Run check with unknown provider", "missing provider");
    assert.equal(missingProvider.proposal.status, "pending_approval");
    assert.match(missingProvider.proposal.gateVerdict?.fallbackReason ?? "", /provider_not_found/u);

    assert.equal((await ceo("stop")).ok, true);
    assert.equal(
      (
        await ceo("config", {
          runtimeInstanceId: "codex-provider",
          model: "test-model",
          heartbeatIntervalSec: 300,
          autoApproveSenders: ["person_alice"],
          gateMode: "secondary-guard",
          gateProviderId: "gate-decider",
          gateMinConfidence: 0.85,
        })
      ).ok,
      true,
    );
    const guardBlocked = await sendDelegationAndWait("Delete archived records", "secondary-guard intercepted");
    assert.equal(guardBlocked.proposal.status, "pending_approval");
    assert.equal(guardBlocked.proposal.promotedTaskId, null);
    assert.equal(guardBlocked.proposal.gateVerdict?.mode, "secondary-guard");
    assert.equal(guardBlocked.proposal.gateVerdict?.fallbackReason, "selected_require_human_approval");

    const guardApproved = await sendDelegationAndWait("Add read-only status metric", "secondary-guard approved");
    assert.equal(guardApproved.proposal.status, "promoted");
    assert.equal(guardApproved.proposal.approvalMode, "decider-auto");
    assert.equal(guardApproved.proposal.dispatchError, null);
    assert.ok((guardApproved.proposal.dispatchRuntimeSessionId ?? "").length > 0);
    assert.equal(guardApproved.proposal.gateVerdict?.mode, "secondary-guard");

    const requestsBeforeOff = receivedRequests.length;
    assert.equal((await ceo("stop")).ok, true);
    assert.equal(
      (
        await ceo("config", {
          runtimeInstanceId: "codex-provider",
          model: "test-model",
          heartbeatIntervalSec: 300,
          gateMode: "off",
        })
      ).ok,
      true,
    );
    const phase2Off = await sendDelegationAndWait("Run allowlist without gate", "mode=off allowlist regression");
    assert.equal(phase2Off.proposal.status, "promoted");
    assert.equal(phase2Off.proposal.approvalMode, "allowlist-auto");
    assert.equal(phase2Off.proposal.gateVerdict, null);
    assert.equal(receivedRequests.length, requestsBeforeOff);
  },
);

test(
  "unified Resident CEO trust modes, legacy autoApproveSenders diagnostics, status/proposals blocking explanations, and zero security regression",
  { timeout: 150_000 },
  async (t) => {
    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-ceo-trust-modes-",
      repoId: "ceo-trust-modes",
      installationId: "ceo-trust-codex",
      initialPersonId: "person_zeyu",
      initialRepos: ["ceo-trust-modes", "@fleet"],
      turnStub: {
        responses: [],
        options: {
          mode: "all",
          stateFileName: "codex-trust-mode-turns.json",
          threadPrefix: "ceo-trust-mode",
          fallbackText: "plain fallback",
          delayMs: 10,
        },
      },
    });

    const zeyuAuth = await h.signInAuth("person_zeyu", [h.repoId, "@fleet"]);
    await createResidentCeoWorkRoot(
      h.host,
      h.userRoot,
      h.repoId,
      "task_tm_work",
      "Trust Mode Work",
      "person_zeyu",
      zeyuAuth,
    );
    assert.equal(
      (
        await h.host.run(
          h.repoId,
          {
            kind: "task-create",
            taskId: "task_tm_target",
            title: "Target Task",
            parentTaskId: "task_tm_work",
            plan: validResidentCeoTaskPlan("Target Task", "Verify resident CEO trust modes."),
          },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (await h.host.run(h.repoId, { kind: "task-start", taskId: "task_tm_target", executionId: "exe_tm_1" }, zeyuAuth))
        .outcome,
      "applied",
    );
    assert.equal(
      (
        await h.host.run(
          h.repoId,
          {
            kind: "task-create",
            taskId: "task_tm_delete",
            title: "Governance Delete Target",
            parentTaskId: "task_tm_work",
            plan: validResidentCeoTaskPlan("Governance Delete Target", "Verify governance tier gating."),
          },
          zeyuAuth,
        )
      ).outcome,
      "applied",
    );

    const ceo = (operation: string, payload: Record<string, unknown> = {}) =>
      rpcRaw(h.host, zeyuAuth, `repo.residentCeo.${operation}`, { repo: { repoId: h.repoId }, payload });

    const askAndWait = async (fromPersonId: string, summary: string): Promise<PeerRequestV1> => {
      const reqId = await sendPeerQuestion(h.host, h.userRoot, h.repoId, ceo, "person_zeyu", fromPersonId, summary);
      return waitForResidentCeoPeerSettled(h.host, h.repoId, reqId, zeyuAuth);
    };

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

    h.stub!.setNextResponses([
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
    assert.match(String(upgradedStatus.summary), /prior_sender_trust_below_ha-operational/u);

    h.stub!.setNextResponses([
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

    h.stub!.setNextResponses([
      JSON.stringify({
        action: "ha_command",
        command: "task-delete",
        args: { taskId: "task_tm_delete", mode: "soft", reason: "Full trusted delete" },
        rationale: "Governance delete by full-trusted sender",
      }),
    ]);
    const peerFull = await askAndWait("person_full", "Delete task_tm_delete");
    assert.ok((peerFull.reply?.structuredBody.claim ?? "").includes("[ha:task-delete] executed"));

    h.stub!.setNextResponses([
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
