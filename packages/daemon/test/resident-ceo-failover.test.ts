// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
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
  "provider_auth_failed",
  "provider_quota_exhausted",
  "runtime_subscription_required",
  "policy_denied",
]) {
  test("spawn failure preserves " + code + " and never selects unlisted instances", async (t) => {
    const called: unknown[] = [];
    const h = await setupRetryHarness(t, {
      name: code,
      fallbackRuntimeInstances: [{ runtimeInstanceId: "standby" }],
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
