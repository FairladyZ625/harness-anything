// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  type CanonicalEventReadRequest,
  localSettings,
  resolveHarnessLayout,
  serializeLocalSettings,
} from "@harness-anything/kernel";
import type {
  ResidentCeoActionAuditEntry,
  ResidentCeoDelegationProposal,
  ResidentCeoDelegationRecord,
  ResidentCeoHistoryEntry,
} from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { syncResidentCeoPromotedTaskOutcomes } from "../src/daemon-host/resident-ceo-delegation.ts";
import { createResidentCeoRuntimeController } from "../src/daemon-host/resident-ceo-runtime.ts";
import { requireExecutionRequestScope } from "../src/daemon-host/runtime-execution-scope.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { createResidentCeoWorkRoot, openResidentCeoDaemonHarness } from "./fixtures/daemon-pilot-harness.ts";
import { eventuallyValue } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";

// --- Original host: resident-ceo-delegation.integration.test.ts ---
describe("resident-ceo-delegation", () => {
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

  test("promoted task outcome sync settles terminalOutcome on cancelled delegation without retrying indefinitely", async () => {
    const delegation = {
      delegationId: "del_9fa8e275",
      rootDelegationVersion: 1,
      version: 2,
      idempotencyKey: "cancelled-parent",
      caller: { id: "sender", kind: "agent" },
      status: "cancelled",
      wake: {
        wakeId: "wake-cancelled-parent",
        cause: "delegation",
        requestedAt: "2026-12-13T00:00:00.000Z",
        completedAt: "2026-12-13T00:00:01.000Z",
        status: "succeeded",
        runtimeSessionId: null,
        detail: null,
      },
      childRuntimeSessionIds: [],
      delivery: null,
      cancellationReason: "cancelled by operator",
    };
    const proposal = {
      proposalId: "prop_a1281d0d373f4b9e",
      peerRequestId: "peer-cancelled-parent",
      fromPersonId: personId,
      summary: "summary",
      proposedTitle: "cleanup task",
      proposedWorkId: "work",
      proposedAgentId: null,
      proposedPrompt: null,
      rationale: "reason",
      wakeId: "wake-cancelled-parent",
      delegationId: delegation.delegationId,
      rootDelegationVersion: 1,
      status: "promoted",
      approvalMode: "manual",
      createdAt: "2026-12-13T00:00:00.000Z",
      decidedAt: "2026-12-13T00:00:01.000Z",
      decidedByPersonId: personId,
      promotedTaskId: "task_1059e559",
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
      updatedAt: "2026-12-13T00:00:01.000Z",
    };

    let taskShowCalls = 0;
    let reportCalls = 0;
    const host = {
      run: async () => {
        taskShowCalls++;
        return {
          outcome: "applied",
          evidence: JSON.stringify({
            task: { status: "cancelled", title: "cleanup task" },
            executions: [],
          }),
        };
      },
    } as never;

    const afterFirstSync = await syncResidentCeoPromotedTaskOutcomes({
      host,
      repoId: "repo",
      profile: profile as never,
      auth: {} as never,
      now: () => "2026-12-13T00:00:02.000Z",
      reportOutcome: async () => {
        reportCalls++;
      },
    });
    assert.equal(taskShowCalls, 1);
    assert.equal(reportCalls, 1);
    assert.equal(afterFirstSync.proposals?.[0]?.terminalOutcome?.taskStatus, "cancelled");
    assert.equal(afterFirstSync.delegations?.[0]?.status, "cancelled");
    assert.equal(afterFirstSync.delegations?.[0]?.delivery, null);

    // Second watcher sync is a complete no-op (0 task-show, 0 reportOutcome)
    const afterSecondSync = await syncResidentCeoPromotedTaskOutcomes({
      host,
      repoId: "repo",
      profile: afterFirstSync,
      auth: {} as never,
      now: () => "2026-12-13T00:00:03.000Z",
      reportOutcome: async () => {
        reportCalls++;
      },
    });
    assert.equal(taskShowCalls, 1);
    assert.equal(reportCalls, 1);
    assert.equal(afterSecondSync, afterFirstSync);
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
            "sync reply",
            "async reply",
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
            await assert.rejects(
              h.host.residentCeo(h.repoId, op, payload, { ...auth, executionPrincipal: principal }),
              {
                code: "execution_credential_rejected",
              },
            );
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
      assert.equal(owner.response, "owner reply");
      assert.equal((await ceo("chat", { message: "wait", detach: false })).response, "sync reply");
      assert.equal((await ceo("chat", { message: "invalid", detach: "true" })).code, "invalid_request");
      const before = performance.now();
      const detached = await ceo("chat", { message: "return after launch", detach: true });
      t.diagnostic(`Detached RPC returned in ${Math.round(performance.now() - before)} ms`);
      const running = detached.delegation as ResidentCeoDelegationRecord;
      assert.equal(detached.response, null);
      assert.equal(running.status, "running");
      assert.ok(running.wake.runtimeSessionId);
      // History is committed before the profile. Read the authoritative completion signal first.
      const settled = await eventuallyValue(async () => {
        const read = await ceo("delegation.read", { delegationId: running.delegationId });
        const record = read.delegation as ResidentCeoDelegationRecord;
        return record.wake.status === "running" ? null : record;
      }, "chat settlement");
      assert.equal(settled.status, "completed");
      assert.equal(settled.delivery?.response, "async reply");
      const page = await ceo("history", { cause: "human-chat" });
      const entry = (page.history as ResidentCeoHistoryEntry[]).find((item) => item.wakeId === running.wake.wakeId);
      assert.equal(entry?.status, "succeeded");
      assert.equal(entry.responseText, "async reply");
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
        const prompt = readFileSync(0, "utf8");
        const key = prompt.includes("hold-chat") ? "chat" : prompt.includes("hold-target") ? "one" : "two";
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
      const chat = await ceo("chat", { message: "hold-chat", detach: true });
      const live = chat.delegation as ResidentCeoDelegationRecord;
      assert.equal(live.status, "running");
      assert.equal(chat.response, null);
      await started("chat");
      const cancelled = await ceo("delegation.cancel", { delegationId: chat.delegationId, reason: "withdraw" });
      assert.equal(cancelled.ceoStillRunning, true);
      assert.equal(cancelled.status, "cancelled");
      await eventuallyValue(async () => {
        const page = await ceo("history", { cause: "human-chat" });
        return (
          (page.history as ResidentCeoHistoryEntry[]).find(
            (entry) => entry.wakeId === live.wake.wakeId && entry.status === "failed" && entry.detail === "withdraw",
          ) ?? null
        );
      }, "cancelled chat history");
      assert.equal(((await ceo("stop")).profile as { status: string }).status, "stopped");
    },
  );

  test(
    "delegation Read-Then-Act loops read-only ha_command into promote_and_dispatch, caps at 3 turns, and stops on plain/mixed/human-chat",
    { timeout: 120_000 },
    async (t) => {
      let stateFile = "";
      const h = await openResidentCeoDaemonHarness({
        t,
        prefix: "ha-ceo-rta-",
        repoId: "rta-repo",
        initialPersonId: personId,
        executablePath: (dir) => {
          stateFile = path.join(dir, "rta-turns.json");
          writeFileSync(stateFile, JSON.stringify({ responses: [], calls: [] }));
          return writeProviderExecutable(
            path.join(dir, "codex.mjs"),
            `
            import { readFileSync, writeFileSync } from "node:fs";
            if (process.argv[2] === "auth" || process.argv[2] === "login") process.exit(0);
            if (!(process.argv[2] === "exec" && process.argv.includes("--json"))) process.exit(9);
            const prompt = readFileSync(0, "utf8");
            const isWorker = prompt.includes("WORKER_EXEC_MARKER");
            let text = "worker completed";
            let threadId = "worker-thread";
            if (!isWorker) {
              const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
              const idx = state.calls.length;
              text = state.responses[idx] ?? "unexpected extra turn";
              state.calls.push({ argv: process.argv.slice(2), prompt });
              writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
              threadId = "rta-thread-" + (state.threadTag ?? "default");
            }
            console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
            console.log(JSON.stringify({ type: "item.completed", item: { id: "msg", type: "agent_message", text } }));
            console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 25, output_tokens: 40 } }));
            `,
          );
        },
      });
      const resetStub = (threadTag: string, responses: readonly string[]) => {
        writeFileSync(stateFile, JSON.stringify({ threadTag, responses, calls: [] }));
      };
      const readStubCalls = (): { readonly argv: readonly string[]; readonly prompt: string }[] =>
        (JSON.parse(readFileSync(stateFile, "utf8")) as { calls: { argv: string[]; prompt: string }[] }).calls;

      const ownerAuth = await h.signInAuth(personId);
      const ceo = h.ceoFor(ownerAuth);
      await createResidentCeoWorkRoot(
        h.host,
        path.join(h.parent, "user"),
        h.repoId,
        "task_rta_work",
        "Read-Then-Act Work",
        personId,
        ownerAuth,
      );
      const installed = await h.host.run(
        h.repoId,
        {
          kind: "agent-install",
          declaration: {
            schema: "agent-declaration/v1",
            id: "rta-worker",
            name: "RTA Worker",
            instructions: "Execute promoted task.",
            runtimes: [{ type: "codex" }],
          },
          expectedVersion: 0,
          idempotencyKey: "install-rta-worker",
        },
        ownerAuth,
      );
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      assert.equal(
        (
          await ceo("config", {
            ...config,
            executionPolicy: "approval-gated",
            defaultWorkId: "task_rta_work",
            defaultAgentId: "rta-worker",
            trustedSenders: [{ personId: "lab-runner", trust: "ha-full-trusted" }],
          })
        ).ok,
        true,
      );
      assert.equal((await ceo("start")).ok, true);

      // 1. Positive closed loop: turn 1 runs read-only work-list + task-list -> turn 2 resumes same session and runs promote_and_dispatch.
      resetStub("pos", [
        JSON.stringify({
          reply: "Inspecting existing works and tasks first.",
          actions: [
            { action: "ha_command", command: "work-list", args: {}, rationale: "Check works" },
            { action: "ha_command", command: "task-list", args: {}, rationale: "Check open tasks" },
          ],
        }),
        JSON.stringify({
          reply: "No duplicate task found; promoting and dispatching now.",
          actions: [
            {
              action: "promote_and_dispatch",
              title: "Fix lab black-box flow",
              prompt: "WORKER_EXEC_MARKER implement fix",
              rationale: "Verified via read-only lookup",
            },
          ],
        }),
        "SHOULD_NOT_RUN_TURN_3",
      ]);
      const pos = await ceo("delegate", {
        message: "Fix the lab black-box bug",
        idempotencyKey: "rta-pos-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(pos.ok, true, JSON.stringify(pos));
      const posCalls = readStubCalls();
      assert.equal(posCalls.length, 2, `expected 2 CEO turns, got ${posCalls.length}`);
      assert.equal(posCalls[0]!.prompt.includes("owner-direct auto-executed on human-chat"), false);
      assert.match(posCalls[0]!.prompt, /Delegation Read-Then-Act:/u);
      assert.ok(posCalls[1]!.argv.includes("resume"), JSON.stringify(posCalls[1]!.argv));
      assert.ok(posCalls[1]!.argv.includes("rta-thread-pos"), JSON.stringify(posCalls[1]!.argv));
      assert.match(posCalls[1]!.prompt, /Read-only HA command receipts from turn 1\/3:/u);
      assert.match(posCalls[1]!.prompt, /\[work-list\]/u);
      assert.match(posCalls[1]!.prompt, /\[task-list\]/u);
      assert.match(posCalls[1]!.prompt, /task_rta_work/u);

      const posRead = await ceo("delegation.read", { delegationId: pos.delegationId });
      const posDelegation = posRead.delegation as ResidentCeoDelegationRecord;
      const posProposals = posRead.proposals as ResidentCeoDelegationProposal[];
      assert.equal(posDelegation.status, "running");
      assert.equal(posProposals.length, 1);
      assert.equal(posProposals[0]?.status, "promoted");
      assert.ok(posProposals[0]?.promotedTaskId, JSON.stringify(posProposals[0]));
      assert.match(posProposals[0]!.peerRequestId, /:r1:0$/u);
      assert.ok(posDelegation.childRuntimeSessionIds.length >= 2, JSON.stringify(posDelegation.childRuntimeSessionIds));
      assert.notEqual(posDelegation.wake.runtimeSessionId, posDelegation.childRuntimeSessionIds[0]);

      const posHistory = await ceo("history", { cause: "delegation" });
      const posEntry = (posHistory.history as ResidentCeoHistoryEntry[]).find(
        (entry) => entry.delegationId === pos.delegationId,
      );
      assert.equal(posEntry?.execution?.sessionTurnCount, 2);
      assert.equal(posEntry?.execution?.outputTokens, 80);
      assert.match(String(posHistory.summary ?? ""), /turns=2/u);

      // 1b. Positive self-correction: turn 1 mixes read_only executed + read_only failed (work-show missing taskId)
      // -> turn 2 receives FAILED(invalid_command): taskId is required. and completes promote_and_dispatch.
      resetStub("pos-failed-read", [
        JSON.stringify({
          reply: "Checking work root and tasks.",
          actions: [
            { action: "ha_command", command: "work-list", args: {}, rationale: "List works" },
            { action: "ha_command", command: "work-show", args: {}, rationale: "Accidental missing taskId" },
          ],
        }),
        JSON.stringify({
          reply: "Corrected after read_only failure; promoting and dispatching now.",
          actions: [
            {
              action: "promote_and_dispatch",
              title: "Self-corrected after read_only error",
              prompt: "WORKER_EXEC_MARKER implement after read self-correction",
              rationale: "Recovered from FAILED(invalid_command) in turn 2",
            },
          ],
        }),
        "SHOULD_NOT_RUN_TURN_3",
      ]);
      const posFailed = await ceo("delegate", {
        message: "Check work and dispatch fix",
        idempotencyKey: "rta-pos-failed-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(posFailed.ok, true, JSON.stringify(posFailed));
      const posFailedCalls = readStubCalls();
      assert.equal(
        posFailedCalls.length,
        2,
        `expected 2 CEO turns after read_only failure, got ${posFailedCalls.length}`,
      );
      assert.match(posFailedCalls[1]!.prompt, /\[work-list\]/u);
      assert.match(posFailedCalls[1]!.prompt, /- \[work-show\] FAILED\(invalid_command\): taskId is required\./u);
      const posFailedRead = await ceo("delegation.read", { delegationId: posFailed.delegationId });
      const posFailedProposals = posFailedRead.proposals as ResidentCeoDelegationProposal[];
      assert.equal(posFailedProposals.length, 1);
      assert.equal(posFailedProposals[0]?.status, "promoted");
      assert.ok(posFailedProposals[0]?.promotedTaskId, JSON.stringify(posFailedProposals[0]));

      // 2. Hard 3-turn cap: 3 consecutive read-only turns stop after turn 3 without spawning turn 4.
      const readOnlyTurn = JSON.stringify({
        actions: [{ action: "ha_command", command: "task-list", args: {}, rationale: "Check again" }],
      });
      resetStub("cap", [readOnlyTurn, readOnlyTurn, readOnlyTurn, "SHOULD_NEVER_RUN_TURN_4"]);
      const capped = await ceo("delegate", {
        message: "Keep checking tasks",
        idempotencyKey: "rta-cap-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(capped.ok, true, JSON.stringify(capped));
      const capCalls = readStubCalls();
      assert.equal(capCalls.length, 3, `expected hard cap at 3 turns, got ${capCalls.length}`);
      assert.match(capCalls[2]!.prompt, /turn 3\/3 \(final turn\)/u);
      assert.equal((capped.delegation as ResidentCeoDelegationRecord).status, "completed");
      const capHistory = await ceo("history", { cause: "delegation" });
      const capEntry = (capHistory.history as ResidentCeoHistoryEntry[]).find(
        (entry) => entry.delegationId === capped.delegationId,
      );
      assert.equal(capEntry?.execution?.sessionTurnCount, 3);
      assert.match(String(capHistory.summary ?? ""), /turns=3/u);

      // 2b. Hard 3-turn cap also holds across 3 consecutive read_only failures.
      const failedReadOnlyTurn = JSON.stringify({
        actions: [{ action: "ha_command", command: "work-show", args: {}, rationale: "Missing taskId" }],
      });
      resetStub("cap-failed", [failedReadOnlyTurn, failedReadOnlyTurn, failedReadOnlyTurn, "SHOULD_NEVER_RUN_TURN_4"]);
      const cappedFailed = await ceo("delegate", {
        message: "Repeatedly fail read_only",
        idempotencyKey: "rta-cap-failed-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(cappedFailed.ok, true, JSON.stringify(cappedFailed));
      const capFailedCalls = readStubCalls();
      assert.equal(
        capFailedCalls.length,
        3,
        `expected hard cap at 3 turns for failed reads, got ${capFailedCalls.length}`,
      );
      assert.match(capFailedCalls[1]!.prompt, /FAILED\(invalid_command\): taskId is required\./u);
      assert.match(capFailedCalls[2]!.prompt, /turn 3\/3 \(final turn\)/u);
      assert.equal((cappedFailed.delegation as ResidentCeoDelegationRecord).status, "completed");

      // 3a. Negative control: plain text reply stops in 1 turn.
      resetStub("plain", ["Plain advisory response without actions.", "SHOULD_NOT_RUN"]);
      const plain = await ceo("delegate", {
        message: "Just answer a question",
        idempotencyKey: "rta-plain-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(plain.ok, true, JSON.stringify(plain));
      assert.equal(readStubCalls().length, 1);

      // 3b. Negative control: mixed read_only + operational stops in 1 turn.
      resetStub("mixed", [
        JSON.stringify({
          actions: [
            { action: "ha_command", command: "task-list", args: {}, rationale: "Read" },
            { action: "ha_command", command: "ceo-start", args: {}, rationale: "Operational write" },
          ],
        }),
        "SHOULD_NOT_RUN",
      ]);
      const mixed = await ceo("delegate", {
        message: "Read and start",
        idempotencyKey: "rta-mixed-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(mixed.ok, true, JSON.stringify(mixed));
      assert.equal(readStubCalls().length, 1);

      // 3b-2. Negative control: operational command failure (outcome=failed) stops in 1 turn.
      resetStub("op-failed", [
        JSON.stringify({
          actions: [
            { action: "ha_command", command: "task-list", args: {}, rationale: "Read" },
            {
              action: "ha_command",
              command: "task-release",
              args: { taskId: "task_rta_work" },
              rationale: "Fail operational",
            },
          ],
        }),
        "SHOULD_NOT_RUN",
      ]);
      const opFailed = await ceo("delegate", {
        message: "Read and fail operational release",
        idempotencyKey: "rta-op-failed-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(opFailed.ok, true, JSON.stringify(opFailed));
      assert.equal(readStubCalls().length, 1);
      const opFailedAudit = (
        (await ceo("status")) as {
          readonly profile?: { readonly actionAuditLog?: readonly ResidentCeoActionAuditEntry[] };
        }
      ).profile?.actionAuditLog;
      assert.ok(
        opFailedAudit?.some(
          (entry) =>
            entry.commandKind === "task-release" &&
            entry.riskTier === "operational" &&
            entry.outcome === "failed" &&
            entry.errorCode === "lease_not_found",
        ),
        `expected operational task-release failed audit entry: ${JSON.stringify(opFailedAudit)}`,
      );

      // 3c. Negative control: untrusted sender read_only command becomes proposed -> stops in 1 turn.
      resetStub("untrusted", [readOnlyTurn, "SHOULD_NOT_RUN"]);
      const untrusted = await ceo("delegate", {
        message: "Untrusted read",
        idempotencyKey: "rta-untrusted-1",
        callerId: "untrusted-bot",
        callerKind: "agent",
      });
      assert.equal(untrusted.ok, true, JSON.stringify(untrusted));
      assert.equal(readStubCalls().length, 1);

      // 3d. Negative control: denied host_admin_forbidden alongside read_only -> stops in 1 turn.
      resetStub("denied", [
        JSON.stringify({
          actions: [
            { action: "ha_command", command: "task-list", args: {}, rationale: "Read" },
            { action: "ha_command", command: "daemon-stop", args: {}, rationale: "Forbidden" },
          ],
        }),
        "SHOULD_NOT_RUN",
      ]);
      const denied = await ceo("delegate", {
        message: "Read and stop daemon",
        idempotencyKey: "rta-denied-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(denied.ok, true, JSON.stringify(denied));
      assert.equal(readStubCalls().length, 1);

      // 3e. Negative control: denied read_only command (missing required guard arg -> outcome=denied) stops in 1 turn.
      resetStub("read-denied", [
        JSON.stringify({
          actions: [
            { action: "ha_command", command: "task-pr-status", args: {}, rationale: "Missing required taskId" },
          ],
        }),
        "SHOULD_NOT_RUN",
      ]);
      const readDenied = await ceo("delegate", {
        message: "Invalid read_only arg",
        idempotencyKey: "rta-read-denied-1",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      assert.equal(readDenied.ok, true, JSON.stringify(readDenied));
      assert.equal(readStubCalls().length, 1);
      const readDeniedAudit = (
        (await ceo("status")) as {
          readonly profile?: { readonly actionAuditLog?: readonly ResidentCeoActionAuditEntry[] };
        }
      ).profile?.actionAuditLog;
      assert.ok(
        readDeniedAudit?.some(
          (entry) =>
            entry.commandKind === "task-pr-status" &&
            entry.riskTier === "read_only" &&
            entry.outcome === "denied" &&
            entry.errorCode === "resident_ceo_ha_command_invalid_args",
        ),
        `expected read_only task-pr-status denied audit entry: ${JSON.stringify(readDeniedAudit)}`,
      );

      // 4. Negative control: human-chat with read_only ha_command stays single-turn (no follow-up).
      resetStub("human", [readOnlyTurn, "SHOULD_NOT_RUN"]);
      const human = await ceo("chat", { message: "Show tasks" });
      assert.equal(human.ok, true, JSON.stringify(human));
      assert.equal((human.delegation as ResidentCeoDelegationRecord).wake.cause, "human-chat");
      assert.equal(readStubCalls().length, 1);

      assert.equal((await ceo("stop")).ok, true);
    },
  );

  test(
    "delegation Read-Then-Act cancel safety: mid-round-2 cancel stops child with quiescent=true and pre-round-2 cancel blocks spawn",
    { timeout: 90_000 },
    async (t) => {
      // Part A: Live mid-round-2 cancellation via real daemon harness.
      const h = await openResidentCeoDaemonHarness({
        t,
        prefix: "ha-ceo-rta-cancel-",
        repoId: "rta-cancel-repo",
        initialPersonId: personId,
        executablePath: (dir) =>
          writeProviderExecutable(
            path.join(dir, "codex.mjs"),
            `
            import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
            if (process.argv[2] !== "exec") process.exit(0);
            const dir = ${JSON.stringify(dir)};
            const prompt = readFileSync(0, "utf8");
            if (prompt.includes("Read-only HA command receipts from turn 1/3:")) {
              process.on("SIGTERM", () => process.exit(0));
              process.on("SIGINT", () => process.exit(0));
              setTimeout(() => process.exit(9), 60000).unref();
              console.log(JSON.stringify({ type: "thread.started", thread_id: "rta-cancel-thread" }));
              const release = () => {
                if (!existsSync(dir + "/release-r2")) return;
                watcher.close();
                console.log(JSON.stringify({ type: "item.completed", item: { id: "m2", type: "agent_message", text: "late" } }));
                console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
              };
              const watcher = watch(dir, release);
              writeFileSync(dir + "/started-r2", "");
              release();
            } else {
              const text = JSON.stringify({
                actions: [{ action: "ha_command", command: "task-list", args: {}, rationale: "Check tasks" }],
              });
              console.log(JSON.stringify({ type: "thread.started", thread_id: "rta-cancel-thread" }));
              console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text } }));
              console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
            }
            `,
          ),
      });
      const ceo = h.ceoFor(await h.signInAuth(personId));
      assert.equal(
        (
          await ceo("config", {
            ...config,
            executionPolicy: "approval-gated",
            trustedSenders: [{ personId: "lab-runner", trust: "ha-full-trusted" }],
          })
        ).ok,
        true,
      );
      assert.equal((await ceo("start")).ok, true);
      const live = ceo("delegate", {
        message: "Check then hold in round 2",
        idempotencyKey: "rta-cancel-live",
        callerId: "lab-runner",
        callerKind: "agent",
      });
      try {
        const record = await eventuallyValue(async () => {
          if (!existsSync(path.join(h.parent, "started-r2"))) return null;
          const dedup = await ceo("delegate", {
            message: "Check then hold in round 2",
            idempotencyKey: "rta-cancel-live",
            callerId: "lab-runner",
            callerKind: "agent",
          });
          assert.equal(dedup.deduplicated, true);
          const current = dedup.delegation as ResidentCeoDelegationRecord;
          return current.childRuntimeSessionIds.length === 1 && (current.pendingEffects ?? 0) === 0 ? current : null;
        }, "round 2 provider registered and active");
        const round2SessionId = record.childRuntimeSessionIds[0]!;
        const proof = await ceo("delegation.cancel", { delegationId: record.delegationId, reason: "abort round 2" });
        assert.equal(proof.status, "cancelled", JSON.stringify(proof));
        assert.equal(proof.quiescent, true, JSON.stringify(proof));
        assert.deepEqual(proof.cancelledChildRuntimeSessionIds, [round2SessionId]);
        assert.deepEqual(proof.remainingActiveRuntimeSessionIds, []);
        assert.equal(((await live).delegation as ResidentCeoDelegationRecord).status, "cancelled");
      } finally {
        writeFileSync(path.join(h.parent, "release-r2"), "");
      }
      assert.equal((await ceo("stop")).ok, true);

      // Part B: Deterministic pre-round-2 cancellation right after round 1 succeeds and before round 2 spawns.
      const preParent = mkdtempSync(path.join(tmpdir(), "ha-ceo-rta-precancel-"));
      const preRoot = path.join(preParent, "repo");
      const layout = resolveHarnessLayout(preRoot);
      mkdirSync(path.dirname(layout.settingsLocalPath), { recursive: true });
      t.after(() => removeTempRepository(preParent));

      const ac = new AbortController();
      const spawnedKeys: string[] = [];
      const activeSessions = new Set<string>();
      let delegationIdToCancel = "";
      let controller!: ReturnType<typeof createResidentCeoRuntimeController>;
      const cell = {
        status: () => ({ rootDir: preRoot, mode: "local" as const }),
        writeResidentCeoProfilesJson: async (value: string) => {
          writeFileSync(
            layout.settingsLocalPath,
            serializeLocalSettings(localSettings({ residentCeoProfilesJson: value })),
          );
        },
      };
      const fakeHost = {
        run: async (_repoId: string, action: { readonly kind: string }) => {
          if (action.kind === "task-list" && delegationIdToCancel) {
            const proof = await controller
              .service("pre-repo", auth)
              .cancelDelegation(personId, delegationIdToCancel, "cancelled before round 2", "pre-repo");
            assert.equal(proof.status, "cancelled");
          }
          return { outcome: "applied", evidence: JSON.stringify({ tasks: [] }) };
        },
        read: async (_repoId: string, method: string, payload: { readonly runtimeSessionId?: string }) => {
          if (method === "repo.agentRuntime.sessions.read") {
            const sid = payload.runtimeSessionId ?? "";
            return {
              session: { runtimeSessionId: sid, providerSessionId: "ps-pre", instanceId: "inst-1" },
              settlement: activeSessions.has(sid) ? null : { outcome: "succeeded", reason: null },
            };
          }
          return { ok: true };
        },
        spawnRuntime: async (_repoId: string, payload: { readonly dispatchKey?: string }) => {
          spawnedKeys.push(payload.dispatchKey ?? "");
          const sid = `rt-pre-${spawnedKeys.length}`;
          return { runtimeSessionId: sid };
        },
        awaitRuntimeSessions: async (_repoId: string, payload: { readonly runtimeSessionIds: readonly string[] }) => {
          const sid = payload.runtimeSessionIds[0]!;
          return {
            session: {
              runtimeSessionId: sid,
              providerSessionId: "ps-pre",
              instanceId: "inst-1",
              effectivePermissionMode: "read-only",
              metrics: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, totalTokens: 15, toolCallCount: 0 },
            },
            settlement: { outcome: "succeeded", reason: null },
            result: {
              text: JSON.stringify({
                actions: [{ action: "ha_command", command: "task-list", args: {}, rationale: "Check tasks" }],
              }),
            },
          };
        },
        cancelRuntime: async (_repoId: string, payload: { readonly runtimeSessionId: string }) => {
          activeSessions.delete(payload.runtimeSessionId);
          return { ok: true };
        },
        residentCeo: async () => ({ ok: true }),
        runtimeInstance: async () => ({ ok: true }),
      };
      controller = createResidentCeoRuntimeController({
        context: {
          closeSignal: ac.signal,
          closing: false,
          now: () => "2026-12-14T10:00:00.000Z",
          code: (error: unknown) =>
            error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
              ? error.code
              : "",
          daemonErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
          hostCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
          requiredCell: () => cell,
          cells: new Map([["pre-repo", cell]]),
          warming: new Map(),
          unavailable: new Map(),
          binding: async () => ({}),
          decisionProviders: { list: () => [], port: {} as never },
          host: fakeHost,
        } as never,
        guardCenterRelocation: () => undefined,
        runtimeNodeId: () => "center",
      });
      const svc = controller.service("pre-repo", auth);
      await svc.configure(personId, {
        repoId: "pre-repo",
        runtimeInstanceId: "inst-1",
        model: "model-1",
        heartbeatIntervalSec: 0,
        executionPolicy: "approval-gated",
        trustedSenders: [{ personId: "lab-runner", trust: "ha-full-trusted" }],
      });
      await svc.start(personId, "pre-repo");
      // Pre-capture delegationId right after admission inside spawnRuntime:
      const originalSpawn = fakeHost.spawnRuntime;
      fakeHost.spawnRuntime = async (repoId, payload) => {
        const profile = await controller.profiles(repoId, auth).read(personId);
        delegationIdToCancel = profile?.delegations?.[0]?.delegationId ?? "";
        return originalSpawn(repoId, payload);
      };
      const cancelled = await svc.submitDelegation(
        personId,
        {
          external: true,
          callerId: "lab-runner",
          callerKind: "agent",
          idempotencyKey: "rta-precancel-1",
          message: "Check tasks",
          prompt: "Check tasks",
        },
        "pre-repo",
      );
      assert.equal(cancelled.delegation.status, "cancelled");
      assert.equal(spawnedKeys.length, 1, `round 2 must not spawn after cancel; got ${JSON.stringify(spawnedKeys)}`);
      const finalProof = await svc.cancelDelegation(personId, cancelled.delegationId, "verify quiescent", "pre-repo");
      assert.equal(finalProof.quiescent, true);
      await controller.closeResidentCeos();
    },
  );

  test("residentCeoService auto-renews expiring OIDC principal mid-wake and fails closed on sessionUnavailable, empty principal, or personId drift", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-ceo-oidc-renew-"));
    const rootDir = path.join(parent, "repo");
    const layout = resolveHarnessLayout(rootDir);
    mkdirSync(path.dirname(layout.settingsLocalPath), { recursive: true });
    t.after(() => removeTempRepository(parent));

    const makePrincipal = (pid: string, token: string, expiresAt: number) => ({
      provider: {} as never,
      personId: pid,
      subject: `sub:${pid}`,
      accessToken: token,
      expiresAt,
      authority: { url: "https://idp.example.invalid" },
    });

    const runScenario = async (options: {
      readonly name: string;
      readonly bindMode: "renew-same" | "session-unavailable" | "empty-principal" | "person-drift";
    }) => {
      const scenarioRoot = path.join(parent, options.name);
      const scenarioLayout = resolveHarnessLayout(scenarioRoot);
      mkdirSync(path.dirname(scenarioLayout.settingsLocalPath), { recursive: true });

      let clockMs = Date.parse("2026-12-14T11:49:00.000Z");
      const ac = new AbortController();
      const bindCalls: { readonly hadStalePrincipal: boolean; readonly preservedOwnerUid: number | undefined }[] = [];
      const seenTokensByAction: { readonly action: string; readonly token: string }[] = [];
      let writeActionCountAfterExpiry = 0;

      const assertFreshAuth = (receivedAuth: {
        readonly oidcPrincipal?: {
          readonly accessToken: string;
          readonly expiresAt: number;
          readonly personId: string;
        };
      }) => {
        const p = receivedAuth.oidcPrincipal;
        if (!p || p.expiresAt <= clockMs) {
          throw Object.assign(
            new Error("Sign in with the configured identity provider before performing this action."),
            {
              code: "authentication_required",
            },
          );
        }
        return p;
      };

      const cell = {
        status: () => ({ rootDir: scenarioRoot, mode: "remote-edge" as const }),
        writeResidentCeoProfilesJson: async (value: string) => {
          writeFileSync(
            scenarioLayout.settingsLocalPath,
            serializeLocalSettings(localSettings({ residentCeoProfilesJson: value })),
          );
        },
      };

      let round = 0;
      const fakeHost = {
        run: async (
          _repoId: string,
          action: { readonly kind: string; readonly taskId?: string },
          receivedAuth: Parameters<typeof assertFreshAuth>[0],
        ) => {
          const p = assertFreshAuth(receivedAuth);
          seenTokensByAction.push({ action: action.kind, token: p.accessToken });
          if (action.kind === "task-list") {
            return { outcome: "applied", evidence: JSON.stringify({ tasks: [] }) };
          }
          if (action.kind === "task-show") {
            return {
              outcome: "applied",
              evidence: JSON.stringify({
                task: { taskId: action.taskId ?? "task_old_cleanup", status: "done", packageDisposition: "active" },
                lease: null,
                executions: [],
              }),
            };
          }
          if (action.kind === "task-archive") {
            writeActionCountAfterExpiry += 1;
            return { outcome: "pending", opId: "op_archive_pending" };
          }
          if (action.kind === "task-create") {
            writeActionCountAfterExpiry += 1;
            return {
              outcome: "pending",
              taskId: "task_renewed_created",
              evidence: "event-object:op_create_pending",
            };
          }
          return { outcome: "applied", evidence: "{}" };
        },
        read: async (
          _repoId: string,
          method: string,
          _payload: Record<string, unknown>,
          receivedAuth: Parameters<typeof assertFreshAuth>[0],
        ) => {
          assertFreshAuth(receivedAuth);
          if (method === "repo.agentRuntime.sessions.read") {
            return {
              session: { runtimeSessionId: "rt-1", providerSessionId: "ps-1", instanceId: "inst-1" },
              settlement: { outcome: "succeeded", reason: null },
            };
          }
          return { ok: true };
        },
        spawnRuntime: async (
          _repoId: string,
          payload: { readonly taskId?: string | null },
          receivedAuth: Parameters<typeof assertFreshAuth>[0],
        ) => {
          const p = assertFreshAuth(receivedAuth);
          seenTokensByAction.push({ action: payload.taskId ? "spawn-worker" : "spawn-ceo", token: p.accessToken });
          if (payload.taskId) {
            writeActionCountAfterExpiry += 1;
            return { runtimeSessionId: "rt-worker-renewed" };
          }
          return { runtimeSessionId: `rt-ceo-r${round}` };
        },
        awaitRuntimeSessions: async (
          _repoId: string,
          payload: { readonly runtimeSessionIds: readonly string[] },
          receivedAuth: Parameters<typeof assertFreshAuth>[0],
        ) => {
          assertFreshAuth(receivedAuth);
          const sid = payload.runtimeSessionIds[0]!;
          const currentRound = round;
          round += 1;
          // Advance clock after Round 0 so Round 1's token is expired (> 5m elapsed).
          if (currentRound === 1) {
            clockMs = Date.parse("2026-12-14T11:54:15.000Z");
          }
          const text =
            currentRound === 0
              ? JSON.stringify({
                  actions: [{ action: "ha_command", command: "task-list", args: {}, rationale: "Round 0 read" }],
                })
              : JSON.stringify({
                  actions: [
                    {
                      action: "archive_or_cancel_unleased",
                      taskId: "task_old_cleanup",
                      cleanupMode: "archive",
                      rationale: "Cleanup done task after token expiry",
                    },
                    {
                      action: "promote_and_dispatch",
                      title: "Task created after OIDC renewal",
                      workId: "task_work_1",
                      agentId: "worker-1",
                      prompt: "Run task",
                      rationale: "Create and dispatch with renewed token",
                    },
                  ],
                });
          return {
            session: {
              runtimeSessionId: sid,
              providerSessionId: "ps-renew",
              instanceId: "inst-1",
              effectivePermissionMode: "read-only",
              metrics: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, totalTokens: 15, toolCallCount: 0 },
            },
            settlement: { outcome: "succeeded", reason: null },
            result: { text },
          };
        },
        cancelRuntime: async (
          _repoId: string,
          _payload: Record<string, unknown>,
          receivedAuth: Parameters<typeof assertFreshAuth>[0],
        ) => {
          assertFreshAuth(receivedAuth);
          return { ok: true };
        },
        residentCeo: async () => ({ ok: true }),
        runtimeInstance: async () => ({ ok: true }),
      };

      const controller = createResidentCeoRuntimeController({
        context: {
          closeSignal: ac.signal,
          closing: false,
          now: () => new Date(clockMs).toISOString(),
          code: (error: unknown) =>
            error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
              ? error.code
              : "",
          daemonErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
          hostCodedError: (code: string, message: string) => Object.assign(new Error(message), { code }),
          requiredCell: () => cell,
          cells: new Map([[options.name, cell]]),
          warming: new Map(),
          unavailable: new Map(),
          binding: async (_root: string, receivedAuth: Parameters<typeof assertFreshAuth>[0]) => {
            assertFreshAuth(receivedAuth);
            return {};
          },
          oidc: {
            bind: async (incomingAuth: {
              readonly transportKind: "unix-socket";
              readonly oidcPrincipal?: unknown;
              readonly unixSocketOwnerBoundary?: { readonly ownerUid: number };
            }) => {
              bindCalls.push({
                hadStalePrincipal: incomingAuth.oidcPrincipal !== undefined,
                preservedOwnerUid: incomingAuth.unixSocketOwnerBoundary?.ownerUid,
              });
              if (options.bindMode === "session-unavailable") {
                return {
                  ...incomingAuth,
                  sessionUnavailable: Object.assign(new Error("Keycloak unreachable during renewal"), {
                    code: "identity_provider_unavailable",
                  }),
                };
              }
              if (options.bindMode === "empty-principal") {
                return { ...incomingAuth };
              }
              if (options.bindMode === "person-drift") {
                return {
                  ...incomingAuth,
                  oidcPrincipal: makePrincipal("person_intruder", "tok-intruder", clockMs + 300_000),
                };
              }
              return {
                ...incomingAuth,
                oidcPrincipal: makePrincipal(personId, "tok-renewed-2", clockMs + 300_000),
              };
            },
          },
          decisionProviders: { list: () => [], port: {} as never },
          host: fakeHost,
        } as never,
        guardCenterRelocation: () => undefined,
        runtimeNodeId: () => "lab-next",
      });

      const initialAuth = {
        ...auth,
        sessionEnvironment: { cwd: scenarioRoot },
        oidcPrincipal: makePrincipal(personId, "tok-initial-1", Date.parse("2026-12-14T11:54:00.000Z")),
      };
      const svc = controller.service(options.name, initialAuth as never);
      await svc.configure(personId, {
        repoId: options.name,
        runtimeInstanceId: "inst-1",
        model: "model-1",
        heartbeatIntervalSec: 0,
        executionPolicy: "approval-gated",
        defaultWorkId: "task_work_1",
        trustedSenders: [{ personId: "lab-runner", trust: "ha-full-trusted" }],
      });
      await svc.start(personId, options.name);
      // Before token expiry (> 30s left), zero oidc.bind calls occur (O(1) fastpath).
      assert.equal(bindCalls.length, 0);

      try {
        const result = await svc.submitDelegation(
          personId,
          {
            external: true,
            callerId: "lab-runner",
            callerKind: "agent",
            idempotencyKey: `idem-${options.name}`,
            message: "Inspect and act across rounds",
            prompt: "Inspect and act across rounds",
          },
          options.name,
        );
        return { result, bindCalls, seenTokensByAction, writeActionCountAfterExpiry, controller };
      } catch (error) {
        return { error, bindCalls, seenTokensByAction, writeActionCountAfterExpiry, controller };
      } finally {
        await controller.closeResidentCeos();
      }
    };

    // Positive control: token expires mid-wake; single-point resolver strips stale principal, renews via context.oidc.bind,
    // and completes Round 2 archive_or_cancel_unleased + promote_and_dispatch (with durable pending receipts).
    const ok = await runScenario({ name: "renew-ok", bindMode: "renew-same" });
    assert.equal("error" in ok, false, String((ok as { error?: unknown }).error));
    assert.equal(ok.bindCalls.length, 1, "should renew exactly once after expiry");
    assert.equal(ok.bindCalls[0]?.hadStalePrincipal, false, "must strip stale oidcPrincipal before calling oidc.bind");
    assert.equal(ok.bindCalls[0]?.preservedOwnerUid, auth.unixSocketOwnerBoundary.ownerUid);
    assert.ok(
      ok.seenTokensByAction.some((entry) => entry.action === "task-list" && entry.token === "tok-initial-1"),
      `round 0 must reuse initial token: ${JSON.stringify(ok.seenTokensByAction)}`,
    );
    assert.ok(
      ok.seenTokensByAction.some((entry) => entry.action === "task-archive" && entry.token === "tok-renewed-2"),
      `round 1 archive must use renewed token: ${JSON.stringify(ok.seenTokensByAction)}`,
    );
    assert.ok(
      ok.seenTokensByAction.some((entry) => entry.action === "task-create" && entry.token === "tok-renewed-2"),
      `round 1 createTask must use renewed token: ${JSON.stringify(ok.seenTokensByAction)}`,
    );
    assert.equal(ok.writeActionCountAfterExpiry, 3, "archive + create + worker spawn all succeeded after renewal");

    // Negative control 1: sessionUnavailable -> fail-closed with exact sessionUnavailable error and zero writes.
    const unavail = await runScenario({ name: "renew-unavail", bindMode: "session-unavailable" });
    assert.equal(unavail.writeActionCountAfterExpiry, 0, "must not execute write actions when renewal is unavailable");
    assert.equal(
      (unavail as { error?: { code?: string } }).error?.code,
      "identity_provider_unavailable",
      "must surface sessionUnavailable fail-closed",
    );

    // Negative control 2: empty principal -> fail-closed with authentication_required and zero writes.
    const empty = await runScenario({ name: "renew-empty", bindMode: "empty-principal" });
    assert.equal(empty.writeActionCountAfterExpiry, 0, "must not execute write actions on empty principal");
    assert.equal((empty as { error?: { code?: string } }).error?.code, "authentication_required");

    // Negative control 3: personId drift -> fail-closed with authentication_required and zero writes.
    const drift = await runScenario({ name: "renew-drift", bindMode: "person-drift" });
    assert.equal(drift.writeActionCountAfterExpiry, 0, "must never execute write actions across a different personId");
    assert.equal((drift as { error?: { code?: string } }).error?.code, "authentication_required");
  });
});

// --- Consolidated from resident-ceo-event-cursor.integration.test.ts ---
describe("resident-ceo-event-cursor", () => {
  function startWatcher(t: TestContext, heads: number[], laggedChecks: number) {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-ceo-cursor-"));
    const { settingsLocalPath } = resolveHarnessLayout(rootDir);
    const repoId = "edge";
    const personId = "owner";
    const now = () => "2026-12-15T09:00:00.000Z";
    const profile = {
      schema: "resident-ceo-profile/v1",
      principalPersonId: personId,
      repoId,
      status: "running",
      updatedAt: now(),
      heartbeatIntervalSec: 0,
      lastWake: null,
    };
    mkdirSync(path.dirname(settingsLocalPath), { recursive: true });
    const residentCeoProfilesJson = JSON.stringify({ [personId]: profile });
    writeFileSync(settingsLocalPath, serializeLocalSettings(localSettings({ residentCeoProfilesJson })));

    // The pump imports the promise timer by name. Drive its actual retry schedule without wall-clock waits.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    syncBuiltinESMExports();
    const reads: CanonicalEventReadRequest[] = [];
    let checks = 0;
    const controller = createResidentCeoRuntimeController({
      context: {
        closeSignal: new AbortController().signal,
        closing: false,
        now,
        code: (error: unknown) => {
          throw error;
        },
        attemptHostRecovery: async () => undefined,
        requiredCell: () => ({ status: () => ({ rootDir, mode: "remote-edge" }) }),
        oidc: { bind: async () => ({ oidcPrincipal: { personId } }) },
        host: {
          run: async () => ({
            outcome: "applied",
            cut: { revision: ++checks <= laggedChecks ? 999 : heads.at(-1) },
          }),
          read: async (_repo: string, method: string, request: CanonicalEventReadRequest) => {
            assert.equal(method, "repo.events.read");
            const headRevision = heads[reads.length]!;
            reads.push(request);
            if (reads.length === heads.length) controller.stopWatcher(repoId, personId);
            const nextAfterRevision = Math.min(request.afterRevision + request.limit, headRevision);
            const events = Array.from({ length: nextAfterRevision - request.afterRevision }, (_, i) => ({
              workspaceRevision: request.afterRevision + i + 1,
            }));
            return { events, headRevision, nextAfterRevision, hasMore: nextAfterRevision < headRevision };
          },
        },
      } as never,
      guardCenterRelocation: () => undefined,
      runtimeNodeId: () => "edge",
    });
    t.after(async () => {
      await controller.closeResidentCeos();
      t.mock.timers.reset();
      syncBuiltinESMExports();
      removeTempRepository(rootDir);
    });
    controller.startWatcher(repoId, personId);
    return { reads, checks: () => checks };
  }

  test("lag retry exhaustion re-anchors before polling and one event catches up to the head", async (t) => {
    const watcher = startWatcher(t, [1000, 1200, 5000, 5000], 11);
    await setImmediate();
    for (let retry = 1; retry <= 10; retry++) {
      assert.equal(watcher.checks(), retry);
      assert.equal(watcher.reads.length, 1);
      t.mock.timers.tick(150);
      await setImmediate();
    }
    t.diagnostic(JSON.stringify(watcher.reads));
    assert.deepEqual(watcher.reads, [
      { afterRevision: 0, limit: 1 },
      { afterRevision: 0, limit: 1 },
      { afterRevision: 1200, limit: 1, waitMs: 25_000 },
      { afterRevision: 5000, limit: 1, waitMs: 25_000 },
    ]);
    assert.equal(watcher.checks(), 13);
  });

  test("an empty repository parks locally, then probes again without a zero-cursor long poll", async (t) => {
    const watcher = startWatcher(t, [0, 7, 7], 0);
    await setImmediate();
    assert.deepEqual(watcher.reads, [{ afterRevision: 0, limit: 1 }]);
    t.mock.timers.tick(25_000);
    await setImmediate();
    assert.deepEqual(watcher.reads, [
      { afterRevision: 0, limit: 1 },
      { afterRevision: 0, limit: 1 },
      { afterRevision: 7, limit: 1, waitMs: 25_000 },
    ]);
  });
});
