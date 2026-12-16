// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import { localSettings, resolveHarnessLayout, serializeLocalSettings } from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createResidentCeoRuntimeController } from "../src/daemon-host/resident-ceo-runtime.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";

interface StubSessionOutcome {
  readonly outcome: "succeeded" | "failed" | "cancelled" | "stopped" | "unknown";
  readonly classification?:
    | "provider_fault"
    | "provider_quota"
    | "gate_red"
    | "worker_stop"
    | "dispatch_stalled"
    | null;
  readonly faultClass?: "quota_exhausted" | "rate_limited";
  readonly reason?: string | null;
  readonly text?: string | null;
  readonly omitAttemptChain?: boolean;
  readonly providerSessionId?: string | null;
}

function makeSessionResult(runtimeSessionId: string, spec: StubSessionOutcome) {
  return {
    ok: true as const,
    status: "ready" as const,
    session: {
      runtimeSessionId,
      providerSessionId: spec.providerSessionId ?? `ps-${runtimeSessionId}`,
      instanceId: "inst-agy",
      effectivePermissionMode: "read-only" as const,
      metrics: { inputTokens: 12, cacheReadTokens: 0, outputTokens: 6, totalTokens: 18, toolCallCount: 0 },
      ...(spec.omitAttemptChain
        ? {}
        : {
            attemptChain: {
              attemptGroupId: `grp-${runtimeSessionId}`,
              attempts: [
                {
                  dispatchId: `disp-${runtimeSessionId}`,
                  runtimeSessionId,
                  attemptIndex: 0,
                  provider: { instance: "inst-agy", model: "gemini-4-neon" },
                  classification: spec.classification ?? null,
                  reason: spec.reason ?? null,
                  ...(spec.faultClass ? { faultClass: spec.faultClass } : {}),
                  fallbackState: null,
                  nextDispatchId: null,
                },
              ],
            },
          }),
    },
    settlement: {
      outcome: spec.outcome,
      exitCode: spec.outcome === "succeeded" ? 0 : 1,
      code: spec.outcome === "succeeded" ? null : (spec.faultClass ?? "provider_exit"),
      reason: spec.reason ?? null,
    },
    result: spec.text !== undefined && spec.text !== null ? { ref: `res-${runtimeSessionId}`, text: spec.text } : null,
    watermark: 1,
    sourceRevision: 1,
  };
}

function makePrincipal(personId: string, accessToken: string, expiresAt: number) {
  return {
    provider: {} as never,
    personId,
    subject: `sub:${personId}`,
    accessToken,
    expiresAt,
    authority: { url: "https://idp.example.invalid" },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function setupRetryHarness(
  t: TestContext,
  options: {
    readonly name: string;
    readonly spawnRuntime?: (
      payload: Readonly<Record<string, unknown>>,
      receivedAuth: Readonly<{ oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } }>,
      index: number,
    ) => Promise<{ readonly runtimeSessionId: string }>;
    readonly awaitSession: (
      runtimeSessionId: string,
      receivedAuth: Readonly<{ oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } }>,
    ) => Promise<ReturnType<typeof makeSessionResult>>;
    readonly onRunAction?: (
      action: Readonly<{ kind: string; [key: string]: unknown }>,
    ) => Promise<Readonly<Record<string, unknown>>>;
    readonly onCancelRuntime?: (runtimeSessionId: string, reason: string) => void;
    readonly providerFaultRetry?: Parameters<typeof createResidentCeoRuntimeController>[0]["providerFaultRetry"];
    readonly initialClockMs?: number;
    readonly initialTokenExpiresAt?: number;
    readonly onOidcBind?: () => { readonly accessToken: string; readonly expiresAt: number };
  },
) {
  const personId = "person_owner";
  const repoId = `repo-${options.name}`;
  const parent = mkdtempSync(path.join(tmpdir(), `ha-ceo-retry-${options.name}-`));
  const rootDir = path.join(parent, "repo");
  const layout = resolveHarnessLayout(rootDir);
  mkdirSync(path.dirname(layout.settingsLocalPath), { recursive: true });
  t.after(() => removeTempRepository(parent));

  let clockMs = options.initialClockMs ?? Date.parse("2026-12-16T08:00:00.000Z");
  const ac = new AbortController();
  const activeSessions = new Set<string>();
  const spawned: Array<{
    readonly runtimeSessionId: string;
    readonly dispatchKey: string;
    readonly prompt: string;
    readonly token: string | null;
    readonly payload: Readonly<Record<string, unknown>>;
  }> = [];
  const cancelledSessions: Array<{ readonly runtimeSessionId: string; readonly reason: string }> = [];
  const runActions: Array<Readonly<{ kind: string; [key: string]: unknown }>> = [];
  let oidcBindCalls = 0;

  const assertFreshAuth = (receivedAuth: {
    readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number };
  }) => {
    if (options.initialTokenExpiresAt === undefined) return;
    const p = receivedAuth.oidcPrincipal;
    if (!p || p.expiresAt <= clockMs) {
      throw Object.assign(new Error("Expired OIDC token."), { code: "authentication_required" });
    }
  };

  const cell = {
    status: () => ({ rootDir, mode: "local" as const }),
    writeResidentCeoProfilesJson: async (value: string) => {
      writeFileSync(
        layout.settingsLocalPath,
        serializeLocalSettings(localSettings({ residentCeoProfilesJson: value })),
      );
    },
  };

  const fakeHost = {
    run: async (
      _repoId: string,
      action: Readonly<{ kind: string; [key: string]: unknown }>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      runActions.push(action);
      if (options.onRunAction) return options.onRunAction(action);
      if (action.kind === "task-list") return { outcome: "applied", evidence: JSON.stringify({ tasks: [] }) };
      if (action.kind === "task-create")
        return { outcome: "applied", taskId: "task_created_1", evidence: JSON.stringify({ taskId: "task_created_1" }) };
      return { outcome: "applied", evidence: "{}" };
    },
    read: async (
      _repoId: string,
      method: string,
      payload: Readonly<{ runtimeSessionId?: string }>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      if (method === "repo.agentRuntime.sessions.read") {
        const sid = payload.runtimeSessionId ?? "";
        return {
          ok: true,
          status: "ready",
          session: { runtimeSessionId: sid, providerSessionId: null, instanceId: "inst-agy" },
          settlement: activeSessions.has(sid)
            ? null
            : { outcome: "failed", exitCode: 1, code: "provider_exit", reason: null },
          result: null,
          watermark: 1,
          sourceRevision: 1,
        };
      }
      return { ok: true };
    },
    spawnRuntime: async (
      _repoId: string,
      payload: Readonly<Record<string, unknown>>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      if (payload.taskId) {
        return { runtimeSessionId: `rt-worker-${spawned.length + 1}` };
      }
      const index = spawned.length;
      const receipt = options.spawnRuntime
        ? await options.spawnRuntime(payload, receivedAuth, index)
        : { runtimeSessionId: `rt-ceo-${index + 1}` };
      activeSessions.add(receipt.runtimeSessionId);
      spawned.push({
        runtimeSessionId: receipt.runtimeSessionId,
        dispatchKey: String(payload.dispatchKey ?? ""),
        prompt: String(payload.prompt ?? ""),
        token: receivedAuth.oidcPrincipal?.accessToken ?? null,
        payload,
      });
      return receipt;
    },
    awaitRuntimeSessions: async (
      _repoId: string,
      payload: Readonly<{ runtimeSessionIds: readonly string[] }>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      const sid = payload.runtimeSessionIds[0]!;
      const res = await options.awaitSession(sid, receivedAuth);
      activeSessions.delete(sid);
      return res;
    },
    cancelRuntime: async (
      _repoId: string,
      payload: Readonly<{ runtimeSessionId: string; reason?: string }>,
      receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
    ) => {
      assertFreshAuth(receivedAuth);
      activeSessions.delete(payload.runtimeSessionId);
      cancelledSessions.push({ runtimeSessionId: payload.runtimeSessionId, reason: payload.reason ?? "" });
      options.onCancelRuntime?.(payload.runtimeSessionId, payload.reason ?? "");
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
      cells: new Map([[repoId, cell]]),
      warming: new Map(),
      unavailable: new Map(),
      binding: async (
        _root: string,
        receivedAuth: { readonly oidcPrincipal?: { readonly accessToken: string; readonly expiresAt: number } },
      ) => {
        assertFreshAuth(receivedAuth);
        return {};
      },
      oidc: {
        bind: async (incomingAuth: Record<string, unknown>) => {
          oidcBindCalls += 1;
          const renewed = options.onOidcBind?.() ?? {
            accessToken: `tok-renewed-${oidcBindCalls}`,
            expiresAt: clockMs + 300_000,
          };
          return {
            ...incomingAuth,
            oidcPrincipal: makePrincipal(personId, renewed.accessToken, renewed.expiresAt),
          };
        },
      },
      decisionProviders: { list: () => [], port: {} as never },
      host: fakeHost,
    } as never,
    guardCenterRelocation: () => undefined,
    runtimeNodeId: () => "center",
    ...(options.providerFaultRetry ? { providerFaultRetry: options.providerFaultRetry } : {}),
  });
  t.after(async () => {
    await controller.closeResidentCeos();
  });

  const initialAuth =
    options.initialTokenExpiresAt !== undefined
      ? {
          ...auth,
          sessionEnvironment: { cwd: rootDir },
          oidcPrincipal: makePrincipal(personId, "tok-initial-1", options.initialTokenExpiresAt),
        }
      : auth;

  const svc = controller.service(repoId, initialAuth as never);
  await svc.configure(personId, {
    repoId,
    runtimeInstanceId: "inst-agy",
    model: "gemini-4-neon",
    heartbeatIntervalSec: 0,
    executionPolicy: "approval-gated",
    defaultWorkId: "task_work_1",
    trustedSenders: [{ personId: "lab-runner", trust: "ha-full-trusted" }],
  });
  await svc.start(personId, repoId);

  return {
    personId,
    repoId,
    rootDir,
    controller,
    svc,
    initialAuth,
    activeSessions,
    spawned,
    cancelledSessions,
    runActions,
    advanceClockMs: (ms: number) => {
      clockMs += ms;
    },
    oidcBindCalls: () => oidcBindCalls,
  };
}

describe("resident-ceo-runtime bounded provider_fault retry", () => {
  test("Positive 1: initial turn transient provider_fault (loadCodeAssist EOF) retries with fresh OIDC auth and :retry:1 dispatchKey, succeeds on attempt 2, and executes actions once", async (t) => {
    const eofReason =
      'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF';
    const recordedDelays: number[] = [];
    const startClock = Date.parse("2026-12-16T08:00:00.000Z");
    let h!: Awaited<ReturnType<typeof setupRetryHarness>>;
    h = await setupRetryHarness(t, {
      name: "pos1-initial-eof",
      initialClockMs: startClock,
      // Token expires 45s after start; we advance clock by 60s during backoff to prove auth renewal.
      initialTokenExpiresAt: startClock + 45_000,
      providerFaultRetry: {
        wait: async (ms, signal) => {
          signal.throwIfAborted();
          recordedDelays.push(ms);
          h.advanceClockMs(60_000);
        },
      },
      awaitSession: async (sid) => {
        if (sid === "rt-ceo-1") {
          return makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: eofReason,
          });
        }
        return makeSessionResult(sid, {
          outcome: "succeeded",
          text: JSON.stringify({
            reply: "Created the requested task.",
            actions: [
              {
                action: "propose_task",
                title: "Recovered task",
                workId: "task_work_1",
                prompt: "Execute recovered task",
                rationale: "Run after transient EOF retry",
              },
            ],
          }),
        });
      },
    });

    const res = await h.svc.submitDelegation(
      h.personId,
      {
        external: true,
        callerId: "lab-runner",
        callerKind: "agent",
        idempotencyKey: "pos1-idem",
        message: "Create the task",
        prompt: "Create the task",
      },
      h.repoId,
    );

    assert.equal(h.spawned.length, 2, "must spawn initial attempt + 1 retry");
    assert.equal(h.spawned[1]!.dispatchKey, `${h.spawned[0]!.dispatchKey}:retry:1`);
    assert.equal(h.spawned[0]!.token, "tok-initial-1");
    assert.equal(h.spawned[1]!.token, "tok-renewed-1", "must refresh OIDC auth before retry spawn");
    assert.equal(h.oidcBindCalls(), 1);
    assert.equal(recordedDelays.length, 1);
    assert.ok(
      recordedDelays[0]! >= 1 && recordedDelays[0]! <= 1_000,
      `first default backoff must be in [1, 1000]ms; got ${recordedDelays[0]}`,
    );
    assert.equal(
      h.runActions.filter((entry) => entry.kind === "task-create").length,
      1,
      "Tier 1 action must execute exactly once after attempt 2 succeeds",
    );
    assert.equal(res.delegation.childRuntimeSessionIds.includes("rt-ceo-2"), true);
    assert.equal(res.response?.includes("Created the requested task."), true);
  });

  test("Positive 2: Read-Then-Act round 2 follow-up transient provider_fault retries without losing round 1 read results", async (t) => {
    const recordedDelays: number[] = [];
    const h = await setupRetryHarness(t, {
      name: "pos2-rta-followup",
      providerFaultRetry: {
        wait: async (ms, signal) => {
          signal.throwIfAborted();
          recordedDelays.push(ms);
        },
      },
      awaitSession: async (sid) => {
        if (sid === "rt-ceo-1") {
          return makeSessionResult(sid, {
            outcome: "succeeded",
            providerSessionId: "ps-round1",
            text: JSON.stringify({
              actions: [{ action: "ha_command", command: "task-list", args: {}, rationale: "Inspect open tasks" }],
            }),
          });
        }
        if (sid === "rt-ceo-2" || sid === "rt-ceo-3") {
          return makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: sid === "rt-ceo-2" ? "upstream 502 Bad Gateway" : "ECONNRESET",
          });
        }
        return makeSessionResult(sid, {
          outcome: "succeeded",
          providerSessionId: "ps-round2-recovered",
          text: JSON.stringify({
            reply: "Round 2 completed after 2 transient retries.",
            actions: [
              {
                action: "propose_task",
                title: "Follow-up task",
                workId: "task_work_1",
                prompt: "Follow up on inspected tasks",
                rationale: "Act on round 1 task-list result",
              },
            ],
          }),
        });
      },
    });

    const res = await h.svc.submitDelegation(
      h.personId,
      {
        external: true,
        callerId: "lab-runner",
        callerKind: "agent",
        idempotencyKey: "pos2-idem",
        message: "Inspect tasks then create follow-up",
        prompt: "Inspect tasks then create follow-up",
      },
      h.repoId,
    );

    assert.equal(h.spawned.length, 4, "round 1 (1 attempt) + round 2 (initial + 2 retries)");
    const baseKey = h.spawned[0]!.dispatchKey;
    assert.deepEqual(
      h.spawned.map((entry) => entry.dispatchKey),
      [baseKey, `${baseKey}:r1`, `${baseKey}:r1:retry:1`, `${baseKey}:r1:retry:2`],
    );
    assert.equal(
      h.spawned[3]!.prompt,
      h.spawned[1]!.prompt,
      "retry preserves round 1 read receipts in follow-up prompt",
    );
    assert.equal(h.spawned[3]!.payload.providerSessionId, "ps-round1");
    assert.equal(recordedDelays.length, 2);
    assert.ok(recordedDelays[0]! >= 1 && recordedDelays[0]! <= 1_000, `retry 1 backoff: ${recordedDelays[0]}`);
    assert.ok(recordedDelays[1]! >= 1 && recordedDelays[1]! <= 3_000, `retry 2 backoff: ${recordedDelays[1]}`);
    assert.equal(
      h.runActions.filter((entry) => entry.kind === "task-list").length,
      1,
      "round 1 read command must not re-run when round 2 retries",
    );
    assert.equal(h.runActions.filter((entry) => entry.kind === "task-create").length, 1);
    assert.equal(res.actionReceipts?.length, 2, "must retain both round 1 and round 2 receipts");
    assert.equal(res.response?.includes("Round 2 completed after 2 transient retries."), true);
  });

  test("Positive 3: exhausting all retries (3 consecutive provider_fault) fails cleanly with resident_ceo_runtime_failed and original reason", async (t) => {
    const finalReason =
      'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF';
    const recordedDelays: number[] = [];
    const h = await setupRetryHarness(t, {
      name: "pos3-exhausted",
      providerFaultRetry: {
        backoffMs: (retryIndex) => retryIndex * 100,
        wait: async (ms, signal) => {
          signal.throwIfAborted();
          recordedDelays.push(ms);
        },
      },
      awaitSession: async (sid) =>
        makeSessionResult(sid, {
          outcome: "failed",
          classification: "provider_fault",
          reason: finalReason,
        }),
    });

    await assert.rejects(
      h.svc.submitDelegation(
        h.personId,
        {
          external: true,
          callerId: "lab-runner",
          callerKind: "agent",
          idempotencyKey: "pos3-idem",
          message: "Will exhaust retries",
          prompt: "Will exhaust retries",
        },
        h.repoId,
      ),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "resident_ceo_runtime_failed");
        assert.equal((error as Error).message, finalReason);
        return true;
      },
    );

    assert.equal(h.spawned.length, 3, "initial + 2 retries = 3 total attempts");
    const baseKey = h.spawned[0]!.dispatchKey;
    assert.deepEqual(
      h.spawned.map((entry) => entry.dispatchKey),
      [baseKey, `${baseKey}:retry:1`, `${baseKey}:retry:2`],
    );
    assert.deepEqual(recordedDelays, [100, 200]);
    assert.equal(h.runActions.length, 0, "no actions may execute when all attempts fail");
  });

  test("Negative 1: non-provider_fault failures, non-failed outcomes, and spawnRuntime errors NEVER retry (total attempts === 1)", async (t) => {
    const nonRetryableSettlements: ReadonlyArray<{ readonly label: string; readonly spec: StubSessionOutcome }> = [
      { label: "gate_red", spec: { outcome: "failed", classification: "gate_red", reason: "provider exited 1" } },
      { label: "worker_stop", spec: { outcome: "failed", classification: "worker_stop", reason: "worker stopped" } },
      {
        label: "provider_quota",
        spec: {
          outcome: "failed",
          classification: "provider_quota",
          faultClass: "quota_exhausted",
          reason: "quota exhausted",
        },
      },
      {
        label: "missing_attempt_chain",
        spec: { outcome: "failed", omitAttemptChain: true, reason: "legacy peer failure" },
      },
      {
        label: "cancelled_outcome",
        spec: { outcome: "cancelled", classification: "provider_fault", reason: "cancelled by operator" },
      },
      {
        label: "stopped_outcome",
        spec: { outcome: "stopped", classification: "provider_fault", reason: "stopped by policy" },
      },
      {
        label: "unknown_outcome",
        spec: { outcome: "unknown", classification: "provider_fault", reason: "indeterminate exit" },
      },
    ];

    for (const scenario of nonRetryableSettlements) {
      let waitCalls = 0;
      const h = await setupRetryHarness(t, {
        name: `neg1-${scenario.label}`,
        providerFaultRetry: {
          wait: async () => {
            waitCalls += 1;
          },
        },
        awaitSession: async (sid) => makeSessionResult(sid, scenario.spec),
      });

      await assert.rejects(
        h.svc.submitDelegation(
          h.personId,
          {
            external: true,
            callerId: "lab-runner",
            callerKind: "agent",
            idempotencyKey: `idem-${scenario.label}`,
            message: `Trigger ${scenario.label}`,
            prompt: `Trigger ${scenario.label}`,
          },
          h.repoId,
        ),
        { code: "resident_ceo_runtime_failed" },
        scenario.label,
      );

      assert.equal(h.spawned.length, 1, `${scenario.label} must not retry`);
      assert.equal(waitCalls, 0, `${scenario.label} must not enter backoff`);
    }

    // Also verify spawnRuntime failure (e.g. runtime_subscription_required / policy_denied) fails immediately with 0 retries.
    let spawnCalls = 0;
    let waitCalls = 0;
    const hSpawnErr = await setupRetryHarness(t, {
      name: "neg1-spawn-err",
      providerFaultRetry: {
        wait: async () => {
          waitCalls += 1;
        },
      },
      spawnRuntime: async () => {
        spawnCalls += 1;
        throw Object.assign(new Error("Subscription required"), { code: "runtime_subscription_required" });
      },
      awaitSession: async () => {
        throw new Error("should not await when spawn failed");
      },
    });
    await assert.rejects(
      hSpawnErr.svc.submitDelegation(
        hSpawnErr.personId,
        {
          external: true,
          callerId: "lab-runner",
          callerKind: "agent",
          idempotencyKey: "idem-spawn-err",
          message: "Spawn error",
          prompt: "Spawn error",
        },
        hSpawnErr.repoId,
      ),
      { code: "runtime_subscription_required" },
    );
    assert.equal(spawnCalls, 1);
    assert.equal(waitCalls, 0);
  });

  test("Negative 2a: cancelling delegation during backoff aborts immediately without waiting or spawning attempt 2 (and isolates sibling delegations)", async (t) => {
    const enteredBackoff = deferred<void>();
    const siblingEnteredBackoff = deferred<void>();
    const releaseSiblingBackoff = deferred<void>();
    let targetBackoffAbortedImmediately = false;

    let h!: Awaited<ReturnType<typeof setupRetryHarness>>;
    h = await setupRetryHarness(t, {
      name: "neg2a-cancel-backoff",
      providerFaultRetry: {
        backoffMs: () => 60_000,
        wait: async (_ms, signal) => {
          if (!enteredBackoff.promise) return;
          // First waiter is target delegation; second waiter is sibling delegation.
          if (h.spawned.length === 1) {
            enteredBackoff.resolve();
            await new Promise<void>((_resolve, reject) => {
              const onAbort = () => {
                targetBackoffAbortedImmediately = true;
                reject(signal.reason);
              };
              if (signal.aborted) {
                onAbort();
                return;
              }
              signal.addEventListener("abort", onAbort, { once: true });
            });
            return;
          }
          siblingEnteredBackoff.resolve();
          await releaseSiblingBackoff.promise;
          signal.throwIfAborted();
        },
      },
      awaitSession: async (sid) => {
        if (sid === "rt-ceo-1" || sid === "rt-ceo-2") {
          return makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: "loadCodeAssist: EOF",
          });
        }
        return makeSessionResult(sid, {
          outcome: "succeeded",
          text: "Sibling succeeded on retry",
        });
      },
    });

    const targetPromise = h.svc.submitDelegation(
      h.personId,
      {
        external: true,
        callerId: "lab-runner",
        callerKind: "agent",
        idempotencyKey: "cancel-target",
        message: "Target delegation",
        prompt: "Target delegation",
      },
      h.repoId,
    );
    await enteredBackoff.promise;

    const siblingPromise = h.svc.submitDelegation(
      h.personId,
      {
        external: true,
        callerId: "lab-runner",
        callerKind: "agent",
        idempotencyKey: "cancel-sibling",
        message: "Sibling delegation",
        prompt: "Sibling delegation",
      },
      h.repoId,
    );
    await siblingEnteredBackoff.promise;

    const profileBeforeCancel = await h.controller.profiles(h.repoId, h.initialAuth as never).read(h.personId);
    const targetDelegation = profileBeforeCancel?.delegations?.find((d) => d.idempotencyKey === "cancel-target");
    assert.ok(targetDelegation, "target delegation must be persisted");

    // Cancel target from a fresh service instance (matching a separate RPC call).
    const proof = await h.controller
      .service(h.repoId, h.initialAuth as never)
      .cancelDelegation(h.personId, targetDelegation.delegationId, "operator stop during backoff", h.repoId);

    assert.equal(targetBackoffAbortedImmediately, true, "backoff wait must abort immediately on cancel");
    assert.equal(proof.status, "cancelled");
    assert.equal(proof.quiescent, true, JSON.stringify(proof));
    assert.equal(proof.ceoStillRunning, true);

    const targetResult = await targetPromise;
    assert.equal(targetResult.delegation.status, "cancelled");

    // Sibling must NOT have been aborted; release its backoff and confirm it retries and succeeds.
    releaseSiblingBackoff.resolve();
    const siblingResult = await siblingPromise;
    assert.equal(siblingResult.delegation.status, "completed");
    assert.equal(siblingResult.response, "Sibling succeeded on retry");

    // Target spawned 1 attempt (never spawned :retry:1); sibling spawned 2 attempts (initial + :retry:1).
    const targetSpawns = h.spawned.filter((entry) => entry.prompt === "Target delegation");
    const siblingSpawns = h.spawned.filter((entry) => entry.prompt === "Sibling delegation");
    assert.equal(targetSpawns.length, 1, "cancelled target must never spawn attempt 2");
    assert.equal(siblingSpawns.length, 2, "sibling must complete retry normally");
  });

  test("Negative 2b: cancelling delegation during retry attempt 2 cancels the active retry session and never spawns attempt 3", async (t) => {
    const retry2Started = deferred<void>();
    const retry2Cancelled = deferred<void>();

    const h = await setupRetryHarness(t, {
      name: "neg2b-cancel-retry2",
      providerFaultRetry: {
        backoffMs: () => 0,
      },
      onCancelRuntime: (sid) => {
        if (sid === "rt-ceo-2") retry2Cancelled.resolve();
      },
      awaitSession: async (sid) => {
        if (sid === "rt-ceo-1") {
          return makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: "503 Service Unavailable",
          });
        }
        assert.equal(sid, "rt-ceo-2");
        retry2Started.resolve();
        await retry2Cancelled.promise;
        return makeSessionResult(sid, {
          outcome: "cancelled",
          classification: "worker_stop",
          reason: "operator cancelled retry attempt 2",
        });
      },
    });

    const livePromise = h.svc.submitDelegation(
      h.personId,
      {
        external: true,
        callerId: "lab-runner",
        callerKind: "agent",
        idempotencyKey: "cancel-retry2",
        message: "Cancel while retry 2 is live",
        prompt: "Cancel while retry 2 is live",
      },
      h.repoId,
    );
    await retry2Started.promise;

    const profile = await h.controller.profiles(h.repoId, h.initialAuth as never).read(h.personId);
    const record = profile?.delegations?.[0];
    assert.ok(record, "delegation must be persisted");
    assert.equal(record.wake.runtimeSessionId, "rt-ceo-1", "initial dead session recorded on wake");
    assert.deepEqual(
      record.childRuntimeSessionIds,
      ["rt-ceo-2"],
      "active retry session must be registered on delegation",
    );

    const proof = await h.controller
      .service(h.repoId, h.initialAuth as never)
      .cancelDelegation(h.personId, record.delegationId, "stop retry 2", h.repoId);

    assert.equal(proof.status, "cancelled");
    assert.equal(proof.quiescent, true, JSON.stringify(proof));
    assert.deepEqual(proof.cancelledChildRuntimeSessionIds, ["rt-ceo-2"]);
    assert.deepEqual(proof.remainingActiveRuntimeSessionIds, []);
    assert.deepEqual(
      h.cancelledSessions.map((entry) => entry.runtimeSessionId),
      ["rt-ceo-2"],
      "must cancel active retry session rt-ceo-2, not dead first attempt rt-ceo-1",
    );

    const settled = await livePromise;
    assert.equal(settled.delegation.status, "cancelled");
    assert.equal(h.spawned.length, 2, "must not spawn attempt 3 after cancellation");
  });

  test("Negative 3a: plain ha ceo stop while delegation retry attempt 2 is active cancels retry 2 before returning and suppresses a late succeeded result", async (t) => {
    const retry2Started = deferred<void>();
    const lateSuccess = deferred<ReturnType<typeof makeSessionResult>>();

    const h = await setupRetryHarness(t, {
      name: "neg3a-plain-stop-delegation-late-success",
      providerFaultRetry: {
        backoffMs: () => 0,
      },
      awaitSession: async (sid) => {
        if (sid === "rt-ceo-1") {
          return makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: 'Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
          });
        }
        assert.equal(sid, "rt-ceo-2");
        retry2Started.resolve();
        return lateSuccess.promise;
      },
    });

    const liveOutcome = Promise.allSettled([
      h.svc.submitDelegation(
        h.personId,
        {
          external: true,
          callerId: "lab-runner",
          callerKind: "agent",
          idempotencyKey: "plain-stop-retry2",
          message: "Create task unless stopped",
          prompt: "Create task unless stopped",
        },
        h.repoId,
      ),
    ]);
    await retry2Started.promise;

    // Plain ha ceo stop (no --delegation-id) from a separate RPC service instance.
    const stoppedProfile = await h.controller.service(h.repoId, h.initialAuth as never).stop(h.personId, h.repoId);
    assert.equal(stoppedProfile.status, "stopped");
    assert.deepEqual(
      h.cancelledSessions.map((entry) => entry.runtimeSessionId),
      ["rt-ceo-2"],
      "plain stop must cancel the active retry session before returning",
    );

    // Deliver a late succeeded result with both reply and Tier 1 action AFTER stop returned.
    lateSuccess.resolve(
      makeSessionResult("rt-ceo-2", {
        outcome: "succeeded",
        text: JSON.stringify({
          reply: "Late reply that must be suppressed after stop.",
          actions: [
            {
              action: "propose_task",
              title: "Late task after stop",
              workId: "task_work_1",
              prompt: "Must never be created",
              rationale: "Late success after plain stop",
            },
          ],
        }),
      }),
    );

    const [settled] = await liveOutcome;
    assert.equal(settled.status, "rejected", "stopped delegation wake must reject instead of consuming late success");
    assert.equal((settled.reason as { code?: string }).code, "resident_ceo_stopped");
    assert.equal(h.runActions.length, 0, "no actions may execute from a late succeeded result after stop");
    assert.equal(h.spawned.length, 2, "must not spawn attempt 3 after stop");

    const finalProfile = await h.controller.profiles(h.repoId, h.initialAuth as never).read(h.personId);
    assert.equal(finalProfile?.status, "stopped");
    assert.equal((finalProfile?.proposals ?? []).length, 0, "no proposals may be recorded after stop");
    const finalDelegation = finalProfile?.delegations?.find((entry) => entry.idempotencyKey === "plain-stop-retry2");
    assert.equal(finalDelegation?.status, "failed");
    assert.equal(finalDelegation?.delivery, null);
  });

  test("Negative 3b: plain ha ceo stop while peer-request retry attempt 2 is active cancels retry 2 and suppresses late peer reply and actions", async (t) => {
    const retry2Started = deferred<void>();
    const lateSuccess = deferred<ReturnType<typeof makeSessionResult>>();

    const h = await setupRetryHarness(t, {
      name: "neg3b-plain-stop-peer-late-success",
      providerFaultRetry: {
        backoffMs: () => 0,
      },
      awaitSession: async (sid) => {
        if (sid === "rt-ceo-1") {
          return makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: "502 Bad Gateway",
          });
        }
        assert.equal(sid, "rt-ceo-2");
        retry2Started.resolve();
        return lateSuccess.promise;
      },
    });

    const wakeOutcome = Promise.allSettled([
      h.svc.wake(h.personId, "peer-request", "Respond to peer request", "peer_req_stop_1", h.repoId, {
        fromPersonId: "lab-runner",
        peerSummary: "Peer request",
        requestText: "Please handle this",
      }),
    ]);
    await retry2Started.promise;

    const stoppedProfile = await h.controller.service(h.repoId, h.initialAuth as never).stop(h.personId, h.repoId);
    assert.equal(stoppedProfile.status, "stopped");
    assert.deepEqual(
      h.cancelledSessions.map((entry) => entry.runtimeSessionId),
      ["rt-ceo-2"],
      "plain stop must cancel active peer-request retry session before returning",
    );

    lateSuccess.resolve(
      makeSessionResult("rt-ceo-2", {
        outcome: "succeeded",
        text: JSON.stringify({
          reply: "Late peer reply that must be suppressed.",
          actions: [
            {
              action: "propose_task",
              title: "Late peer task",
              workId: "task_work_1",
              prompt: "Must never be created",
              rationale: "Late peer success after stop",
            },
          ],
        }),
      }),
    );

    const [settled] = await wakeOutcome;
    assert.equal(settled.status, "rejected", "stopped peer wake must reject instead of replying");
    assert.equal((settled.reason as { code?: string }).code, "resident_ceo_stopped");
    assert.equal(h.runActions.length, 0, "no peer-reply or task-create action may run after stop");
    assert.equal(h.spawned.length, 2);

    const finalProfile = await h.controller.profiles(h.repoId, h.initialAuth as never).read(h.personId);
    assert.equal(finalProfile?.status, "stopped");
    assert.equal((finalProfile?.proposals ?? []).length, 0);
  });

  test("Negative 3c: targeted delegation cancel racing with a late succeeded retry 2 preserves cancelledChildRuntimeSessionIds and suppresses actions", async (t) => {
    const retry2Started = deferred<void>();
    const lateSuccess = deferred<ReturnType<typeof makeSessionResult>>();

    const h = await setupRetryHarness(t, {
      name: "neg3c-targeted-cancel-late-success",
      providerFaultRetry: {
        backoffMs: () => 0,
      },
      awaitSession: async (sid) => {
        if (sid === "rt-ceo-1") {
          return makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: "ECONNRESET",
          });
        }
        assert.equal(sid, "rt-ceo-2");
        retry2Started.resolve();
        return lateSuccess.promise;
      },
    });

    const livePromise = h.svc.submitDelegation(
      h.personId,
      {
        external: true,
        callerId: "lab-runner",
        callerKind: "agent",
        idempotencyKey: "targeted-cancel-late-success",
        message: "Race targeted cancel with late success",
        prompt: "Race targeted cancel with late success",
      },
      h.repoId,
    );
    await retry2Started.promise;

    const profile = await h.controller.profiles(h.repoId, h.initialAuth as never).read(h.personId);
    const record = profile?.delegations?.[0];
    assert.ok(record);

    const proof = await h.controller
      .service(h.repoId, h.initialAuth as never)
      .cancelDelegation(h.personId, record.delegationId, "targeted stop racing late success", h.repoId);
    assert.equal(proof.status, "cancelled");
    assert.equal(proof.quiescent, true, JSON.stringify(proof));
    assert.deepEqual(proof.cancelledChildRuntimeSessionIds, ["rt-ceo-2"]);

    // Late succeeded settlement arrives AFTER cancelDelegation returned.
    lateSuccess.resolve(
      makeSessionResult("rt-ceo-2", {
        outcome: "succeeded",
        text: JSON.stringify({
          reply: "Late reply after targeted cancel.",
          actions: [
            {
              action: "propose_task",
              title: "Late task after targeted cancel",
              workId: "task_work_1",
              prompt: "Must never be created",
              rationale: "Late success after targeted cancel",
            },
          ],
        }),
      }),
    );

    const settled = await livePromise;
    assert.equal(settled.delegation.status, "cancelled");
    assert.equal(settled.response, null);
    assert.equal(h.runActions.length, 0, "late succeeded result must not execute actions after targeted cancel");
    assert.equal(h.spawned.length, 2);
  });

  test("Negative 3d: late succeeded retry 2 arriving after an out-of-band profile stop is rejected by post-settlement ensureWakeActive before actions run", async (t) => {
    const retry2Started = deferred<void>();
    const lateSuccess = deferred<ReturnType<typeof makeSessionResult>>();

    const h = await setupRetryHarness(t, {
      name: "neg3d-out-of-band-stop-late-success",
      providerFaultRetry: {
        backoffMs: () => 0,
      },
      awaitSession: async (sid) => {
        if (sid === "rt-ceo-1") {
          return makeSessionResult(sid, {
            outcome: "failed",
            classification: "provider_fault",
            reason: "503 Service Unavailable",
          });
        }
        assert.equal(sid, "rt-ceo-2");
        retry2Started.resolve();
        return lateSuccess.promise;
      },
    });

    const liveOutcome = Promise.allSettled([
      h.svc.submitDelegation(
        h.personId,
        {
          external: true,
          callerId: "lab-runner",
          callerKind: "agent",
          idempotencyKey: "oob-stop-late-success",
          message: "Out-of-band stop race",
          prompt: "Out-of-band stop race",
        },
        h.repoId,
      ),
    ]);
    await retry2Started.promise;

    // Persist status="stopped" directly to local settings without triggering in-memory abort,
    // exercising the post-settlement ensureWakeActive() gate when a late succeeded result lands.
    const current = await h.controller.profiles(h.repoId, h.initialAuth as never).read(h.personId);
    assert.ok(current);
    const stoppedProfile = { ...current, status: "stopped" as const, updatedAt: "2026-12-16T08:05:00.000Z" };
    const layout = resolveHarnessLayout(h.rootDir);
    writeFileSync(
      layout.settingsLocalPath,
      serializeLocalSettings(
        localSettings({ residentCeoProfilesJson: JSON.stringify({ [h.personId]: stoppedProfile }) }),
      ),
    );

    lateSuccess.resolve(
      makeSessionResult("rt-ceo-2", {
        outcome: "succeeded",
        text: JSON.stringify({
          reply: "Late reply after out-of-band stop.",
          actions: [
            {
              action: "propose_task",
              title: "Should be blocked post-settlement",
              workId: "task_work_1",
              prompt: "Must never be created",
              rationale: "Out-of-band stop race",
            },
          ],
        }),
      }),
    );

    const [settled] = await liveOutcome;
    assert.equal(settled.status, "rejected");
    assert.equal((settled.reason as { code?: string }).code, "resident_ceo_stopped");
    assert.equal(
      h.runActions.length,
      0,
      "post-settlement ensureWakeActive must suppress actions when profile is stopped",
    );
    assert.equal(h.spawned.length, 2);
  });
});
