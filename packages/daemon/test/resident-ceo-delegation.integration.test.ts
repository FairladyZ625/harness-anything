// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type {
  ResidentCeoDelegationRecord,
  ResidentCeoDelegationProposal,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { requireExecutionRequestScope } from "../src/daemon-host/runtime-execution-scope.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { openResidentCeoDaemonHarness } from "./fixtures/daemon-pilot-harness.ts";
import { syncResidentCeoPromotedTaskOutcomes } from "../src/daemon-host/resident-ceo-delegation.ts";
import { eventuallyValue } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";

const personId = "person_owner";
const config = { runtimeInstanceId: "codex-provider", model: "test-model", heartbeatIntervalSec: 0 };

test("promoted task outcome sync captures terminal delivery from execution annotations or submission", async () => {
  const base = (proposalId: string, taskId: string) => ({
    proposalId,
    peerRequestId: "peer-" + proposalId,
    fromPersonId: personId,
    summary: "summary",
    proposedTitle: "task",
    proposedWorkId: null,
    proposedAgentId: null,
    proposedPrompt: null,
    rationale: "reason",
    wakeId: "wake",
    status: "promoted" as const,
    approvalMode: "manual" as const,
    createdAt: "2026-12-13T00:00:00.000Z",
    decidedAt: "2026-12-13T00:00:01.000Z",
    decidedByPersonId: personId,
    promotedTaskId: taskId,
    dispatchRuntimeSessionId: null,
    dispatchError: null,
    rejectionReason: null,
    terminalOutcome: null,
  });
  const profile = {
    schema: "resident-ceo-profile/v1" as const,
    principalPersonId: personId,
    runtimeInstanceId: "runtime",
    model: "model",
    heartbeatIntervalSec: 0,
    persistentSessionId: null,
    status: "running" as const,
    lastWake: null,
    proposals: [base("annotation", "task-annotation"), base("submission", "task-submission")],
    updatedAt: "2026-12-13T00:00:00.000Z",
  };
  const outcomes: unknown[][] = [];
  const reports = [
    {
      task: { status: "done", title: "merged" },
      executions: [
        {
          executionId: "exec-annotation",
          annotations: [{ note: "merge_commit_sha:" + "a".repeat(40) }],
          submission: { commitSha: "b".repeat(40) },
        },
      ],
    },
    {
      task: { status: "cancelled", title: "cancelled" },
      executions: [{ executionId: "exec-submission", annotations: [], submission: { commitSha: "c".repeat(40) } }],
    },
  ];
  await syncResidentCeoPromotedTaskOutcomes({
    host: {
      run: async () => ({ outcome: "applied", evidence: JSON.stringify(reports.shift()) }),
    } as never,
    repoId: "repo",
    profile: profile as never,
    auth: {} as never,
    reportOutcome: async (...args) => void outcomes.push(args),
  });
  assert.deepEqual(outcomes, [
    ["annotation", "done", "merged", "a".repeat(40), "exec-annotation"],
    ["submission", "cancelled", "cancelled", "c".repeat(40), "exec-submission"],
  ]);
});

test("execution-credential task reconciliation returns completed delivery without writing the profile", async () => {
  const delegation = {
    delegationId: "delegation-terminal-window",
    idempotencyKey: "terminal-window",
    submittedAt: "2026-12-13T00:00:00.000Z",
    caller: { id: "sender", kind: "agent" },
    status: "running",
    wake: { wakeId: "wake-terminal-window", status: "succeeded", cause: "delegation" },
    delivery: null,
  };
  const proposal = {
    proposalId: "proposal-terminal-window",
    peerRequestId: "peer-terminal-window",
    fromPersonId: personId,
    summary: "summary",
    proposedTitle: "completed child",
    proposedWorkId: "work",
    proposedAgentId: null,
    proposedPrompt: null,
    rationale: "reason",
    wakeId: "wake-terminal-window",
    delegationId: delegation.delegationId,
    status: "promoted",
    approvalMode: "manual",
    createdAt: "2026-12-13T00:00:00.000Z",
    decidedAt: "2026-12-13T00:00:01.000Z",
    decidedByPersonId: personId,
    promotedTaskId: "task-terminal-window",
    dispatchRuntimeSessionId: null,
    dispatchError: null,
    rejectionReason: null,
    terminalOutcome: null,
  };
  const profile = {
    schema: "resident-ceo-profile/v1",
    principalPersonId: personId,
    runtimeInstanceId: "runtime",
    model: "model",
    heartbeatIntervalSec: 0,
    persistentSessionId: null,
    status: "running",
    lastWake: null,
    delegations: [delegation],
    proposals: [proposal],
    updatedAt: "2026-12-13T00:00:00.000Z",
  };
  for (const role of ["read-only", "implementation"] as const) {
    let writes = 0;
    const result = await syncResidentCeoPromotedTaskOutcomes({
      host: {
        run: async (_repoId, _action, receivedAuth) => {
          assert.equal(receivedAuth.executionPrincipal.role, role);
          return {
            outcome: "applied",
            evidence: JSON.stringify({
              task: { status: "done", title: "completed child" },
              executions: [
                {
                  executionId: "execution-terminal-window",
                  annotations: [{ note: "merge_commit_sha:" + "c".repeat(40) }],
                },
              ],
            }),
          };
        },
      } as never,
      repoId: "repo",
      profile: profile as never,
      auth: { executionPrincipal: { role } } as never,
      persistOutcome: false,
      now: () => "2026-12-13T00:00:02.000Z",
      reportOutcome: async () => {
        writes++;
      },
    });
    assert.equal(writes, 0);
    assert.equal(result.delegations?.[0]?.status, "completed");
    assert.equal(result.delegations?.[0]?.delivery?.deliveryCommitSha, "c".repeat(40));
    assert.equal(result.delegations?.[0]?.delivery?.taskDeliveries?.[0]?.taskId, "task-terminal-window");
  }
});

test(
  "RPC retry, external policy, proposal lineage, integrated delivery and restricted reads",
  { timeout: 90000 },
  async (t) => {
    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-ceo-id-",
      repoId: "delegation-repo",
      initialPersonId: personId,
      turnStub: {
        options: { mode: "all" },
        responses: [
          JSON.stringify({
            reply: "reviewed",
            actions: [
              { action: "propose_task", title: "Check delivery", rationale: "inspect" },
              { action: "ha_command", command: "ceo-status", args: {}, rationale: "inspect" },
            ],
          }),
          "owner reply",
        ],
      },
    });
    const ceo = h.ceoFor(await h.signInAuth(personId));
    assert.equal((await ceo("config", { ...config, executionPolicy: "approval-gated" })).ok, true);
    assert.equal((await ceo("start")).ok, true);
    const request = { message: "check", idempotencyKey: "retry", callerId: "sender", callerKind: "agent" };
    const first = await ceo("delegate", request);
    assert.equal(first.ok, true, JSON.stringify(first));
    const retry = await ceo("chat", request);
    assert.equal(retry.deduplicated, true);
    assert.equal(retry.delegationId, first.delegationId);
    assert.equal(JSON.parse(readFileSync(h.stub!.statePath, "utf8")).turn, 1);
    const delegationId = String(first.delegationId);
    const shown = await ceo("delegation.read", { delegationId });
    const record = shown.delegation as ResidentCeoDelegationRecord;
    assert.equal(record.status, "running");
    assert.equal(record.wake.cause, "delegation");
    assert.deepEqual(record.caller, { id: "sender", kind: "agent" });
    assert.equal(record.delivery, null);
    assert.deepEqual(shown.delivery, record.delivery);
    const proposals = shown.proposals as ResidentCeoDelegationProposal[];
    assert.equal(proposals.length, 2, JSON.stringify(shown));
    for (const proposal of proposals) {
      assert.equal(proposal.delegationId, delegationId);
      assert.equal(proposal.rootDelegationVersion, 1);
      assert.equal(proposal.sourceChannel, "delegation");
      assert.equal(proposal.fromPersonId, "sender");
      assert.equal(proposal.status, "pending_approval");
      assert.equal(proposal.approvalMode, null);
    }
    assert.equal(proposals.find((p) => p.haCommand)?.haCommand?.senderTrust, "untrusted");
    const history = await ceo("history", { cause: "delegation" });
    assert.equal((history.history as { delegationId: string }[])[0]?.delegationId, delegationId);
    for (const role of ["read-only", "implementation"] as const) {
      const principal = {
        role,
        personId,
        repoId: h.repoId,
        runtimeSessionId: "runtime",
        dispatchId: "dispatch",
        taskId: role === "read-only" ? null : "task",
        executionId: role === "read-only" ? null : "execution",
        source: "local" as const,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      };
      const server = createJsonRpcProtocolServer({
        host: h.host,
        build: daemonBuildStamp(),
        authContext: { ...auth },
        emit: async () => undefined,
        executionPrincipal: async (credential, method, params) => {
          assert.equal(credential, "test-credential");
          requireExecutionRequestScope(principal, method, params);
          return principal;
        },
      });
      try {
        await server.handle({
          jsonrpc: "2.0",
          id: 1,
          method: "protocol.hello",
          params: {
            protocolVersion: currentDaemonProtocolVersion,
            buildCommit: daemonBuildStamp().commit,
            executionCredential: "test-credential",
          },
        });
        let seq = 1;
        const call = async (op: string, payload: Record<string, unknown>) => {
          const res = await server.handle({
            jsonrpc: "2.0",
            id: ++seq,
            method: "repo.residentCeo." + op,
            params: { repo: { repoId: h.repoId }, payload },
          });
          assert.ok(res && !Array.isArray(res) && "result" in res, JSON.stringify(res));
          return res.result as Record<string, unknown>;
        };
        const read = await call("delegation.read", { delegationId });
        assert.equal(read.ok, true, JSON.stringify(read));
        assert.equal(read.profile, null);
        assert.deepEqual(read.delivery, shown.delivery);
        const list = await call("delegations.list", { status: "running", limit: 1 });
        assert.deepEqual(list.delegations, [record]);
        for (const [op, payload] of [
          ["chat", request],
          ["delegate", request],
          ["stop", {}],
          ["delegation.cancel", { delegationId }],
          ["approve", { proposalId: proposals[0]!.proposalId }],
        ] as const) {
          assert.equal((await call(op, payload)).code, "execution_credential_rejected", op);
          await assert.rejects(h.host.residentCeo(h.repoId, op, payload, { ...auth, executionPrincipal: principal }), {
            code: "execution_credential_rejected",
          });
        }
      } finally {
        server.close();
      }
    }
    const proof = await ceo("delegation.cancel", { delegationId, reason: "withdraw" });
    assert.deepEqual(
      proof.cancelledProposalIds,
      proposals.map((p) => p.proposalId),
    );
    assert.equal(proof.quiescent, true);
    const owner = await ceo("chat", { message: "direct" });
    assert.equal((owner.delegation as ResidentCeoDelegationRecord).wake.cause, "human-chat");
    assert.equal((await ceo("stop")).ok, true);
  },
);

test(
  "scoped stop interrupts a live wake, keeps the watcher and sibling alive, and fences late actions",
  { timeout: 90000 },
  async (t) => {
    const h = await openResidentCeoDaemonHarness({
      t,
      prefix: "ha-ceo-stop-",
      repoId: "scoped-repo",
      initialPersonId: personId,
      executablePath: (dir) =>
        writeProviderExecutable(
          path.join(dir, "codex.mjs"),
          `
      import { readFileSync, writeFileSync, existsSync, watch } from "node:fs";
      if (process.argv[2] !== "exec") process.exit(0);
      const dir = ${JSON.stringify(dir)};
      const key = readFileSync(0, "utf8").includes("hold-target") ? "one" : "two";
      process.on("SIGTERM", () => process.exit(0));
      process.on("SIGINT", () => process.exit(0));
      setTimeout(() => process.exit(9), 60000).unref();
      console.log(JSON.stringify({type:"thread.started",thread_id:"stub-" + key}));
      const release = () => {
        if (!existsSync(dir + "/release-" + key)) return;
        watcher.close();
        console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",id:"answer",text:"done"}}));
        console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:1}}));
      };
      const watcher = watch(dir, release);
      writeFileSync(dir + "/started-" + key, "");
      release();
    `,
        ),
    });
    const ceo = h.ceoFor(await h.signInAuth(personId));
    assert.equal((await ceo("config", config)).ok, true);
    assert.equal((await ceo("start")).ok, true);
    const first = ceo("delegate", { message: "hold-target", idempotencyKey: "one" });
    const started = (id: string) =>
      eventuallyValue(() => (existsSync(path.join(h.parent, "started-" + id)) ? true : null), "provider start " + id);
    const other = started("one").then(() => ceo("delegate", { message: "hold-sibling", idempotencyKey: "two" }));
    try {
      await started("two");
      t.diagnostic("Both providers are live.");
      const retry = await ceo("delegate", { message: "hold-target", idempotencyKey: "one" });
      assert.equal(retry.deduplicated, true);
      const root = retry.delegation as ResidentCeoDelegationRecord;
      const proof = await ceo("stop", { delegationId: root.delegationId, reason: "withdraw" });
      t.diagnostic("Scoped stop returned.");
      assert.equal(proof.ceoStillRunning, true, JSON.stringify(proof));
      assert.equal(proof.status, "cancelled");
      if (proof.quiescent) assert.deepEqual(proof.cancelledWakeRuntimeSessionIds, [root.wake.runtimeSessionId]);
      else assert.deepEqual(proof.remainingActiveRuntimeSessionIds, [root.wake.runtimeSessionId]);
      assert.equal(((await first).delegation as ResidentCeoDelegationRecord).status, "cancelled");
      t.diagnostic("Cancelled submit returned.");
      assert.equal((await ceo("delegation.cancel", { delegationId: root.delegationId })).quiescent, true);
      const list = await ceo("delegations.list", { status: "running" });
      assert.deepEqual(
        (list.delegations as ResidentCeoDelegationRecord[]).map((r) => r.idempotencyKey),
        ["two"],
      );
      assert.equal(((await ceo("status")).watcher as { active: boolean }).active, true);
    } finally {
      for (const id of ["one", "two"]) writeFileSync(path.join(h.parent, "release-" + id), "");
    }
    assert.equal(((await other).delegation as ResidentCeoDelegationRecord).status, "completed");
    assert.equal(((await ceo("stop")).profile as { status: string }).status, "stopped");
  },
);
