// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { createResidentCeoProfile } from "@harness-anything/kernel/internal/domain/resident-ceo.ts";
import {
  buildResidentCeoCrossInstanceReadFollowupPrompt,
  RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS,
} from "../src/daemon-host/resident-ceo-action-executor.ts";
import { makeSessionResult, setupRetryHarness } from "./resident-ceo-retry.fixture.ts";

test("ordered failover shares a wake budget, isolates sessions and follows up on the winner", async (t) => {
  const attempts: Readonly<Record<string, unknown>>[] = [];
  const h = await setupRetryHarness(t, {
    name: "ordered",
    fallbackRuntimeInstances: [
      { runtimeInstanceId: "inst-agy" },
      { runtimeInstanceId: "standby" },
      { runtimeInstanceId: "standby" },
      { runtimeInstanceId: "last", model: "model-c" },
    ],
    providerFaultRetry: { maxRetries: 1, wait: async () => {} },
    spawnRuntime: async (payload) => {
      attempts.push(payload);
      if (payload.runtimeInstanceId === "inst-agy")
        throw Object.assign(new Error("subscription required"), { code: "runtime_subscription_required" });
      return { runtimeSessionId: "rt-" + attempts.length };
    },
    awaitSession: async (sid) => {
      const result = makeSessionResult(
        sid,
        sid === "rt-2" || sid === "rt-3"
          ? { outcome: "failed", classification: "provider_fault", reason: "EOF" }
          : {
              outcome: "succeeded",
              text:
                sid === "rt-4"
                  ? JSON.stringify({
                      actions: [
                        { action: "ha_command", command: "task-list", args: {}, rationale: "Inspect open tasks" },
                      ],
                    })
                  : "done",
            },
      );
      result.session.instanceId = String(attempts.at(-1)?.runtimeInstanceId);
      return result;
    },
  });
  await h.svc.submitDelegation(
    h.personId,
    {
      external: true,
      callerId: "lab-runner",
      callerKind: "agent",
      message: "inspect",
      prompt: "inspect",
    },
    h.repoId,
  );
  assert.deepEqual(
    attempts.map((a) => [a.runtimeInstanceId, a.model, a.providerSessionId]),
    [
      ["inst-agy", "gemini-4-neon", undefined],
      ["standby", "model-b", undefined],
      ["standby", "model-b", undefined],
      ["last", "model-c", undefined],
      ["last", "model-c", "ps-rt-4"],
    ],
  );
  assert.equal(new Set(attempts.map((a) => a.dispatchKey)).size, 5);
  const history = await h.svc.listHistoryPage(h.personId, {}, h.repoId);
  assert.equal(history.entries[0]?.execution?.model, "model-c");
  assert.equal(history.entries[0]?.execution?.runtimeInstanceId, "last");
});

test("settlement quota skips retry and the last configured provider auth error survives exhaustion", async (t) => {
  const h = await setupRetryHarness(t, {
    name: "quota",
    fallbackRuntimeInstances: [{ runtimeInstanceId: "other" }],
    providerFaultRetry: { wait: async () => assert.fail("no transient retries") },
    awaitSession: async (sid) =>
      makeSessionResult(sid, {
        outcome: "failed",
        classification: "provider_fault",
        reason: sid === "rt-ceo-1" ? "Quota exhausted" : "provider_auth_failed",
      }),
  });
  await assert.rejects(
    h.svc.submitDelegation(
      h.personId,
      {
        external: true,
        callerId: "lab-runner",
        callerKind: "agent",
        message: "inspect",
        prompt: "inspect",
      },
      h.repoId,
    ),
    { code: "provider_auth_failed" },
  );
  assert.deepEqual(
    h.spawned.map((s) => s.payload.runtimeInstanceId),
    ["inst-agy", "other"],
  );
  assert.equal(h.spawned[1]?.payload.model, "gemini-4-neon");
  assert.equal((await h.svc.listHistoryPage(h.personId, {}, h.repoId)).entries[0]?.errorCode, "provider_auth_failed");
});

test("provider sessions stay on their own instance, including the next owner wake", async (t) => {
  const h = await setupRetryHarness(t, {
    name: "session-isolation",
    fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
    awaitSession: async (sid) => {
      const response = makeSessionResult(
        sid,
        sid === "rt-ceo-2"
          ? { outcome: "failed", reason: "subscription required", omitAttemptChain: true }
          : { outcome: "succeeded", text: "ok" },
      );
      if (sid === "rt-ceo-3") response.session.instanceId = "standby";
      return response;
    },
  });
  for (let turn = 0; turn < 3; turn += 1)
    await h.svc.submitDelegation(
      h.personId,
      {
        external: false,
        message: "hello",
        prompt: "hello",
      },
      h.repoId,
    );
  assert.deepEqual(
    h.spawned.map((s) => s.payload.runtimeInstanceId),
    ["inst-agy", "inst-agy", "standby", "inst-agy"],
  );
  assert.equal(h.spawned[1]!.payload.providerSessionId, "ps-rt-ceo-1");
  assert.ok(!("providerSessionId" in h.spawned[2]!.payload));
  assert.ok(!("providerSessionId" in h.spawned[3]!.payload));
});

for (const code of [
  "runtime_instance_disabled",
  "runtime_instance_not_found",
  "runtime_instance_not_ready",
  "runtime_subscription_required",
  "runtime_subscription_expired",
  "runtime_credential_unavailable",
  "runtime_authentication_failed",
  "provider_auth_failed",
  "provider_quota_exhausted",
  "policy_denied",
]) {
  test("spawn failure preserves " + code + " and never selects unlisted instances", async (t) => {
    const called: unknown[] = [];
    const h = await setupRetryHarness(t, {
      name: code,
      fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
      providerFaultRetry: { wait: async () => assert.fail("no transient retries for " + code) },
      spawnRuntime: async (payload) => {
        called.push(payload.runtimeInstanceId);
        throw Object.assign(new Error(code), { code });
      },
      awaitSession: async () => assert.fail("no successful launch"),
    });
    await assert.rejects(h.svc.wake(h.personId, "human-chat", "hello", undefined, h.repoId), { code });
    assert.deepEqual(called, code === "policy_denied" ? ["inst-agy"] : ["inst-agy", "standby"]);
  });
}

for (const code of ["runtime_subscription_expired", "runtime_credential_unavailable"] as const) {
  test("spawn " + code + " fails over immediately to healthy fallback without retrying primary", async (t) => {
    const called: unknown[] = [];
    const h = await setupRetryHarness(t, {
      name: "recover-" + code,
      fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
      providerFaultRetry: { wait: async () => assert.fail("no transient retries") },
      spawnRuntime: async (payload) => {
        called.push(payload.runtimeInstanceId);
        if (payload.runtimeInstanceId === "inst-agy") throw Object.assign(new Error(code), { code });
        return { runtimeSessionId: "rt-standby-1" };
      },
      awaitSession: async (sid) => makeSessionResult(sid, { outcome: "succeeded", instanceId: "standby", text: "ok" }),
    });
    const result = await h.svc.wake(h.personId, "human-chat", "hello", undefined, h.repoId);
    assert.equal(result.response, "ok");
    assert.deepEqual(called, ["inst-agy", "standby"]);
  });
}

test("settlement 401 diagnostic in attempt.reason switches with zero retries, exhausts as provider_auth_failed, while 404 and policy_denied stop in place", async (t) => {
  const auth401 = "Internal error: turn failed: DeepSeek Messages request failed (401)";
  const recovered = await setupRetryHarness(t, {
    name: "settlement-401-recover",
    fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
    providerFaultRetry: { wait: async () => assert.fail("401 must not retry same instance") },
    awaitSession: async (sid) =>
      sid === "rt-ceo-1"
        ? makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: "Provider exited with code 1 without a diagnostic.",
            attemptReason: auth401,
          })
        : makeSessionResult(sid, { outcome: "succeeded", instanceId: "standby", text: "recovered-401" }),
  });
  const ok = await recovered.svc.wake(recovered.personId, "human-chat", "hello", undefined, recovered.repoId);
  assert.equal(ok.response, "recovered-401");
  assert.deepEqual(
    recovered.spawned.map((s) => s.payload.runtimeInstanceId),
    ["inst-agy", "standby"],
  );

  const exhausted = await setupRetryHarness(t, {
    name: "settlement-401-exhaust",
    fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
    providerFaultRetry: { wait: async () => assert.fail("401 must not retry same instance") },
    awaitSession: async (sid) =>
      makeSessionResult(sid, {
        outcome: "failed",
        classification: "provider_fault",
        reason: "Provider exited with code 1 without a diagnostic.",
        attemptReason: auth401,
      }),
  });
  await assert.rejects(exhausted.svc.wake(exhausted.personId, "human-chat", "hello", undefined, exhausted.repoId), {
    code: "provider_auth_failed",
  });
  assert.deepEqual(
    exhausted.spawned.map((s) => s.payload.runtimeInstanceId),
    ["inst-agy", "standby"],
  );
  assert.equal(
    (await exhausted.svc.listHistoryPage(exhausted.personId, {}, exhausted.repoId)).entries[0]?.errorCode,
    "provider_auth_failed",
  );

  for (const neg of [
    {
      name: "settlement-404-no-switch",
      spec: {
        outcome: "failed" as const,
        classification: "gate_red" as const,
        reason: "Provider exited with code 1 without a diagnostic.",
        attemptReason: "Internal error: turn failed: DeepSeek Messages request failed (404)",
      },
      expectedCode: "resident_ceo_runtime_failed",
    },
    {
      name: "settlement-policy-denied-no-switch",
      spec: {
        outcome: "failed" as const,
        classification: "worker_stop" as const,
        settlementCode: "policy_denied",
        reason: "runtime_permission_denied: Claude denied 1 tool request(s).",
      },
      expectedCode: "policy_denied",
    },
  ]) {
    const h = await setupRetryHarness(t, {
      name: neg.name,
      fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
      providerFaultRetry: { wait: async () => assert.fail("negative control must not retry") },
      awaitSession: async (sid) => makeSessionResult(sid, neg.spec),
    });
    await assert.rejects(h.svc.wake(h.personId, "human-chat", "hello", undefined, h.repoId), {
      code: neg.expectedCode,
    });
    assert.deepEqual(
      h.spawned.map((s) => s.payload.runtimeInstanceId),
      ["inst-agy"],
      neg.name,
    );
  }
});

test("cross-instance Read-Then-Act follow-up omits providerSessionId and carries original goal, constraints, and bounded receipts", async (t) => {
  const standbyPrompts: string[] = [];
  const h = await setupRetryHarness(t, {
    name: "rta-cross-instance-context",
    fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
    providerFaultRetry: { wait: async () => assert.fail("quota must switch without retries") },
    awaitSession: async (sid) => {
      const entry = h.spawned.find((row) => row.runtimeSessionId === sid)!;
      const instanceId = String(entry.payload.runtimeInstanceId);
      if (instanceId === "inst-agy" && !entry.dispatchKey.includes(":r1")) {
        return makeSessionResult(sid, {
          outcome: "succeeded",
          instanceId,
          providerSessionId: `ps-${sid}`,
          text: JSON.stringify({
            actions: [{ action: "ha_command", command: "task-list", args: {}, rationale: "List open tasks" }],
          }),
        });
      }
      if (instanceId === "inst-agy") {
        return makeSessionResult(sid, {
          outcome: "failed",
          instanceId,
          classification: "provider_quota",
          faultClass: "quota_exhausted",
          reason: "provider_quota_exhausted",
        });
      }
      standbyPrompts.push(entry.prompt);
      const reply = entry.prompt.includes("GOAL_ALPHA_PROMOTE")
        ? "Handled goal Alpha"
        : entry.prompt.includes("GOAL_BETA_ARCHIVE")
          ? "Handled goal Beta"
          : "Missing goal context";
      return makeSessionResult(sid, { outcome: "succeeded", instanceId, text: reply });
    },
  });

  const first = await h.svc.submitDelegation(
    h.personId,
    {
      external: true,
      callerId: "lab-runner",
      callerKind: "agent",
      idempotencyKey: "goal-alpha",
      message: "Inspect tasks and execute GOAL_ALPHA_PROMOTE",
      prompt: "Inspect tasks and execute GOAL_ALPHA_PROMOTE",
    },
    h.repoId,
  );
  const second = await h.svc.submitDelegation(
    h.personId,
    {
      external: true,
      callerId: "lab-runner",
      callerKind: "agent",
      idempotencyKey: "goal-beta",
      message: "Inspect tasks and execute GOAL_BETA_ARCHIVE",
      prompt: "Inspect tasks and execute GOAL_BETA_ARCHIVE",
    },
    h.repoId,
  );

  assert.equal(first.response, "Handled goal Alpha");
  assert.equal(second.response, "Handled goal Beta");
  assert.equal(standbyPrompts.length, 2);
  const standbySpawns = h.spawned.filter((row) => row.payload.runtimeInstanceId === "standby");
  assert.equal(standbySpawns.length, 2);
  for (const spawn of standbySpawns) {
    assert.ok(!("providerSessionId" in spawn.payload), "cross-instance follow-up must omit providerSessionId");
    assert.match(spawn.prompt, /Supported Tier 1 actions/u);
    assert.match(spawn.prompt, /Tier 2 actions/u);
    assert.match(spawn.prompt, /Read-only HA command receipts from turn 1\/3:/u);
    assert.match(spawn.prompt, /task-list/u);
    assert.ok(spawn.prompt.length <= 12_000, `prompt must stay bounded, got ${spawn.prompt.length}`);
  }
  assert.ok(standbyPrompts[0]!.includes("GOAL_ALPHA_PROMOTE") && !standbyPrompts[0]!.includes("GOAL_BETA_ARCHIVE"));
  assert.ok(standbyPrompts[1]!.includes("GOAL_BETA_ARCHIVE") && !standbyPrompts[1]!.includes("GOAL_ALPHA_PROMOTE"));
});

test("cross-instance Read-Then-Act follow-up preserves end-of-message target in accepted long delegation", async (t) => {
  const tailGoal = "FINAL_TAIL_GOAL: promote task_long_tail_target and dispatch worker.";
  const longMessage = `${"Context line for accepted long delegation.\n".repeat(380)}${tailGoal}`;
  assert.ok(longMessage.length > 15_000, `expected long delegation message > 15k chars, got ${longMessage.length}`);
  let standbyPrompt = "";
  const h = await setupRetryHarness(t, {
    name: "rta-cross-instance-long-delegation",
    fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
    providerFaultRetry: { wait: async () => assert.fail("quota must switch without retries") },
    awaitSession: async (sid) => {
      const entry = h.spawned.find((row) => row.runtimeSessionId === sid)!;
      const instanceId = String(entry.payload.runtimeInstanceId);
      if (instanceId === "inst-agy" && !entry.dispatchKey.includes(":r1")) {
        return makeSessionResult(sid, {
          outcome: "succeeded",
          instanceId,
          providerSessionId: `ps-${sid}`,
          text: JSON.stringify({
            actions: [{ action: "ha_command", command: "task-list", args: {}, rationale: "List open tasks" }],
          }),
        });
      }
      if (instanceId === "inst-agy") {
        return makeSessionResult(sid, {
          outcome: "failed",
          instanceId,
          classification: "provider_quota",
          faultClass: "quota_exhausted",
          reason: "provider_quota_exhausted",
        });
      }
      standbyPrompt = entry.prompt;
      return makeSessionResult(sid, {
        outcome: "succeeded",
        instanceId,
        text: entry.prompt.includes(tailGoal) ? "Handled long tail goal" : "Missing long tail goal",
      });
    },
  });

  const delivered = await h.svc.submitDelegation(
    h.personId,
    {
      external: true,
      callerId: "lab-runner",
      callerKind: "agent",
      idempotencyKey: "goal-long-tail",
      message: longMessage,
      prompt: longMessage,
    },
    h.repoId,
  );

  assert.equal(delivered.response, "Handled long tail goal");
  const standbySpawn = h.spawned.find((row) => row.payload.runtimeInstanceId === "standby");
  assert.ok(standbySpawn, "expected standby spawn");
  assert.ok(!("providerSessionId" in standbySpawn.payload), "cross-instance follow-up must omit providerSessionId");
  assert.ok(standbyPrompt.includes(tailGoal), "cross-instance follow-up must preserve end-of-message target");
  assert.match(standbyPrompt, /Supported Tier 1 actions/u);
  assert.match(standbyPrompt, /Tier 2 actions/u);
  assert.match(standbyPrompt, /Read-only HA command receipts from turn 1\/3:/u);
  assert.match(standbyPrompt, /task-list/u);
});

test("buildResidentCeoCrossInstanceReadFollowupPrompt preserves accepted long delegation tail while bounding receipts", () => {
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
  const tailGoal = "FINAL_END_GOAL: execute start_and_dispatch_existing for task_tail_999.";
  const quotedLine =
    "Note: user quoted 'You are the owner's Resident CEO running in a read-only sandbox' inside payload.";
  const longMessage = `${quotedLine}\n${"Detailed specification context.\n".repeat(520)}${tailGoal}`;
  assert.ok(longMessage.length > 16_000, `expected >16k long message, got ${longMessage.length}`);
  const coldStartWrapped = `Resident CEO deterministic state digest\nRecent history:\nold entry\n\nCurrent request:\n${longMessage}`;
  const hugeReceiptDetail = "r".repeat(25_000);
  const receipts = [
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
      detail: `task-list: ${hugeReceiptDetail}`,
    },
  ];
  const prompt = buildResidentCeoCrossInstanceReadFollowupPrompt({
    profile,
    originalPrompt: coldStartWrapped,
    roundIndex: 0,
    actionReceipts: receipts,
  });
  assert.ok(!prompt.includes("Resident CEO deterministic state digest"), "cold-start digest must be stripped");
  assert.match(prompt, /Supported Tier 1 actions/u, "action constraints must be attached when user merely quotes text");
  assert.match(prompt, /Tier 2 actions/u);
  assert.ok(prompt.includes(tailGoal), "end-of-message target goal must survive cross-instance recovery");
  const receiptsMarker = "\n\nRead-only HA command receipts from turn 1/3:";
  const receiptsStart = prompt.indexOf(receiptsMarker);
  assert.ok(receiptsStart >= 0, "receipts block must be present");
  const receiptsSection = prompt.slice(receiptsStart + 2);
  assert.ok(
    receiptsSection.length <= RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS,
    `receipts section must stay bounded to <= ${RESIDENT_CEO_MAX_READ_FOLLOWUP_CHARS}, got ${receiptsSection.length}`,
  );
  assert.match(receiptsSection, /This is turn 2\/3\./u, "turn footer must remain intact");
});

test("daemon restart after primary failure and fallback launch reconciles the active fallback session and summary", async (t) => {
  const fallbackStarted = Promise.withResolvers<void>();
  const fallbackRelease = Promise.withResolvers<ReturnType<typeof makeSessionResult>>();
  let standbySettled: ReturnType<typeof makeSessionResult> | null = null;

  const h = await setupRetryHarness(t, {
    name: "restart-fallback-reconcile",
    fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
    providerFaultRetry: { wait: async () => assert.fail("quota switches immediately") },
    readSession: async (sid) => {
      if (sid === "rt-ceo-1") {
        return makeSessionResult(sid, {
          outcome: "failed",
          instanceId: "inst-agy",
          classification: "provider_quota",
          faultClass: "quota_exhausted",
          reason: "provider_quota_exhausted",
        });
      }
      if (sid === "rt-ceo-2" && standbySettled) return standbySettled;
      return {
        ok: true,
        status: "ready",
        session: { runtimeSessionId: sid, providerSessionId: null, instanceId: "standby" },
        settlement: null,
        result: null,
        watermark: 1,
        sourceRevision: 1,
      };
    },
    awaitSession: async (sid) => {
      if (sid === "rt-ceo-1") {
        return makeSessionResult(sid, {
          outcome: "failed",
          instanceId: "inst-agy",
          classification: "provider_quota",
          faultClass: "quota_exhausted",
          reason: "provider_quota_exhausted",
        });
      }
      assert.equal(sid, "rt-ceo-2");
      fallbackStarted.resolve();
      return fallbackRelease.promise;
    },
  });

  const inFlight = Promise.allSettled([
    h.svc.submitDelegation(
      h.personId,
      {
        external: false,
        idempotencyKey: "restart-fallback-idem",
        message: "Summarize release readiness",
        prompt: "Summarize release readiness",
      },
      h.repoId,
    ),
  ]);
  await fallbackStarted.promise;

  // Verify the fallback session is persisted on lastWake AND tracked on the delegation before restart.
  const midProfile = await h.controller.profiles(h.repoId, h.initialAuth as never).read(h.personId);
  assert.equal(midProfile?.lastWake?.status, "running");
  assert.equal(midProfile?.lastWake?.runtimeSessionId, "rt-ceo-2");
  assert.deepEqual(midProfile?.delegations?.[0]?.childRuntimeSessionIds, ["rt-ceo-2"]);

  // Simulate daemon shutdown + restart with a brand-new controller over the same persisted profile store.
  h.abortController.abort(new Error("simulated daemon restart"));
  fallbackRelease.reject(Object.assign(new Error("closed"), { code: "repo_unavailable" }));
  await inFlight;

  const restarted = h.recreateController();
  const afterRestartProfile = await restarted.profiles(h.repoId, h.initialAuth as never).read(h.personId);
  assert.equal(afterRestartProfile?.lastWake?.status, "running");
  assert.equal(afterRestartProfile?.lastWake?.runtimeSessionId, "rt-ceo-2");

  // While standby is still running, non-blocking reconcile must NOT settle using failed primary rt-ceo-1.
  const stillRunning = await restarted.reconcileRunningWake(
    h.repoId,
    h.personId,
    afterRestartProfile!,
    h.initialAuth as never,
    { waitForSettlement: false },
  );
  assert.equal(stillRunning, false);

  // Once standby succeeds, reconcile must settle succeeded with standby's session, response, and execution summary.
  standbySettled = makeSessionResult("rt-ceo-2", {
    outcome: "succeeded",
    instanceId: "standby",
    providerSessionId: "ps-standby-recovered",
    text: "Recovered summary from standby",
  });
  const settled = await restarted.reconcileRunningWake(
    h.repoId,
    h.personId,
    afterRestartProfile!,
    h.initialAuth as never,
    { waitForSettlement: false },
  );
  assert.equal(settled, true);

  const finalProfile = await restarted.profiles(h.repoId, h.initialAuth as never).read(h.personId);
  assert.equal(finalProfile?.lastWake?.status, "succeeded");
  assert.equal(finalProfile?.lastWake?.runtimeSessionId, "rt-ceo-2");
  assert.equal(finalProfile?.persistentSessionId, null);
  assert.equal(finalProfile?.delegations?.[0]?.status, "completed");
  assert.equal(finalProfile?.delegations?.[0]?.delivery?.response, "Recovered summary from standby");

  const history = await restarted.service(h.repoId, h.initialAuth as never).listHistoryPage(h.personId, {}, h.repoId);
  assert.equal(history.entries[0]?.status, "succeeded");
  assert.equal(history.entries[0]?.runtimeSessionId, "rt-ceo-2");
  assert.equal(history.entries[0]?.responseText, "Recovered summary from standby");
  assert.equal(history.entries[0]?.execution?.runtimeInstanceId, "standby");
  assert.equal(history.entries[0]?.execution?.model, "model-b");
});

test("config omission preserves priority and explicit empty configuration clears it", async (t) => {
  const fallbackRuntimeInstances = [{ runtimeInstanceId: "standby" }];
  const h = await setupRetryHarness(t, {
    name: "config",
    fallbackRuntimeInstances,
    awaitSession: async () => assert.fail("no launch"),
  });
  const config = { repoId: h.repoId, runtimeInstanceId: "inst-agy", model: "gemini-4-neon", heartbeatIntervalSec: 30 };
  assert.deepEqual((await h.svc.configure(h.personId, config)).fallbackRuntimeInstances, fallbackRuntimeInstances);
  assert.deepEqual(
    (await h.svc.configure(h.personId, { ...config, fallbackRuntimeInstances: [] })).fallbackRuntimeInstances,
    [],
  );
});
