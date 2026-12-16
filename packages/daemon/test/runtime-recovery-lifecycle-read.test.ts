// harness-test-tier: fast
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { DispatchLifecycleQuery } from "@harness-anything/kernel";
import { createDaemonHostRepositoryApi } from "../src/daemon-host/daemon-host-repository-api.ts";
import type { DaemonHostApiContext } from "../src/daemon-host/daemon-host-context.ts";
import { hostCodedError } from "../src/daemon-host/daemon-host-errors.ts";
import { dispatchAdoptionStatePath } from "../src/daemon-host/dispatch-adoption-state.ts";
import { appendRuntimeWorkerRecord, openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import {
  deterministicReplicaConfirmFailure,
  isPermanentRuntimeRecoveryError,
  retryableRuntimeRecoveryError,
  runReplicaConfirmedRound,
} from "../src/daemon-host/runtime-recovery-watch.ts";
import { createRuntimeInstanceDispatchState } from "../src/daemon-host/runtime-instance-selection.ts";
import {
  adoptRuntimes,
  SETTLED_TEMP_SWEEP_CONCURRENCY,
  sweepSettledRuntimeTempDirectories,
} from "../src/daemon-host/runtime-spawn-adoption.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import { scheduleFallbackContinuation } from "../src/daemon-host/runtime-spawn-fallback.ts";
import type { RuntimeBinding } from "../src/daemon-host/runtime-spawn-types.ts";
import { lifecycleReadFor } from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const localBinding: RuntimeBinding = {
  actor: { principal: { personId: "person-owner" }, executor: null },
  source: "local",
};

const edgeNode = { nodeId: "node-edge-1" };
const edgeBinding: RuntimeBinding = {
  actor: { principal: { personId: "person-owner" }, executor: null },
  source: { kind: "node", ...edgeNode },
};

function dispatchHex(index: number): string {
  return `dispatch_${index.toString(16).padStart(24, "0")}`;
}

function runtimeHex(index: number): string {
  return `runtime_${index.toString(16).padStart(24, "0")}`;
}

function createAbnormalStream(
  rootDir: string,
  ids: { readonly dispatchId: string; readonly runtimeSessionId: string; readonly instanceId?: string },
  binding: RuntimeBinding = localBinding,
): void {
  openDispatchStream(rootDir, {
    dispatchId: ids.dispatchId,
    runtimeSessionId: ids.runtimeSessionId,
    taskId: null,
    executionId: null,
    instanceId: ids.instanceId ?? "worker",
    startedAt: "2026-11-29T00:00:00.000Z",
    dispatchOpId: `op-${ids.dispatchId}`,
    kindId: "codex",
    permissionMode: "bypass",
    cwd: rootDir,
    binding,
    prompt: "Recovery probe",
    model: "gpt-5.6-sol",
    reasoningEffort: null,
    evidenceTrackingVersion: 1,
  });
  appendRuntimeWorkerRecord(rootDir, ids.dispatchId, {
    kind: "evidence_state",
    occurredAt: "2026-11-29T00:00:01.000Z",
    state: "pending",
    reason: "unsettled_abnormal_retention",
  });
}

test("permanent execution_credential_rejected stops infinite 15s recovery loops and avoids replica_confirm_failed", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-recovery-cred-stop-")),
    loggedErrors: string[] = [],
    originalError = console.error;
  t.after(() => {
    console.error = originalError;
    removeTempRepository(rootDir);
  });
  console.error = ((line: unknown) => {
    loggedErrors.push(String(line));
  }) as typeof console.error;

  const dispatchId = dispatchHex(9001),
    runtimeSessionId = runtimeHex(9001);
  createAbnormalStream(rootDir, { dispatchId, runtimeSessionId, instanceId: "edge-worker" }, edgeBinding);

  const lifecycle = lifecycleReadFor([
    {
      runtimeSessionId,
      dispatchId,
      instanceId: "edge-worker",
      owner: `node:${edgeNode.nodeId}`,
      process: "alive",
      attemptSettled: false,
    },
  ]);

  let activeReadCount = 0,
    dispatchReadCount = 0,
    sessionReadCount = 0;
  const lifecycleEvents: { readonly event?: string; readonly code?: string }[] = [];

  const makeContext = () => {
    const dispatchState = createRuntimeInstanceDispatchState();
    return {
      dispatchState,
      processes: new Map(),
      exiting: new Set(),
      runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      input: {
        rootDir,
        runtimeNode: edgeNode,
        runtimeInstances: () => [{ instanceId: "edge-worker" }],
        recordLifecycle: (event: { readonly event?: string; readonly code?: string }) => {
          lifecycleEvents.push(event);
        },
        remote: {
          readDispatchLifecycle: async (query: DispatchLifecycleQuery) => {
            if (query.by === "active") activeReadCount += 1;
            if (query.by === "dispatch") dispatchReadCount += 1;
            return lifecycle(query);
          },
          readRuntimeSession: async () => {
            sessionReadCount += 1;
            throw Object.assign(new Error("Execution credential expired or revoked."), {
              code: "execution_credential_rejected",
            });
          },
        },
      },
    } as unknown as RuntimeSpawnerContext;
  };

  assert.equal(
    isPermanentRuntimeRecoveryError({ code: "execution_credential_rejected" }),
    true,
    "execution_credential_rejected must be classified as permanent",
  );

  const context1 = makeContext(),
    observedRecoveryFailures: unknown[] = [];
  let adoptedOnce = false;

  // Simulate 5 consecutive 15s replica confirm ticks using the exact edge-runtime contract:
  // retryableRuntimeRecoveryError returns null for permanent execution_credential_rejected,
  // so adoptedOnce flips to true and no infinite runtime_recovery_failed / replica_confirm_failed loop forms.
  for (let tick = 0; tick < 5; tick += 1) {
    await runReplicaConfirmedRound({
      reconcile: async () => {
        if (!adoptedOnce) {
          const results = await adoptRuntimes(context1),
            retryable = retryableRuntimeRecoveryError(results);
          if (retryable) throw retryable;
          adoptedOnce = true;
        }
      },
      observeRecovery: (failures) => {
        observedRecoveryFailures.push(...failures);
      },
      triggers: [],
    });
  }

  assert.equal(
    adoptedOnce,
    true,
    "permanent failure must mark initial adoption settled so the 15s timer does not loop",
  );
  assert.deepEqual(
    observedRecoveryFailures,
    [],
    "replica_confirm_failed must not be triggered by permanent adoption refusal",
  );
  assert.equal(sessionReadCount, 1, "credential-rejected dispatch should only hit remote recovery once");
  assert.equal(dispatchReadCount, 1, "by:dispatch lifecycle query should run once on initial attempt");
  assert.equal(context1.dispatchState?.readActiveLoads().size, 0, "slot reservation must be released");
  const adoptionState = JSON.parse(readFileSync(dispatchAdoptionStatePath(rootDir), "utf8")) as {
    unrecoverable?: Record<string, { readonly code?: string }>;
  };
  assert.equal(
    adoptionState.unrecoverable?.[dispatchId]?.code,
    "execution_credential_rejected",
    "permanent failure must be persisted in adoption-settled.json",
  );
  assert.equal(
    lifecycleEvents.filter(
      (entry) => entry.event === "runtime_recovery_failed" && entry.code === "execution_credential_rejected",
    ).length,
    1,
    "runtime_recovery_failed should be recorded once, not on every tick",
  );

  // Even a direct adoptRuntimes call after restart skips re-executing the permanently unrecoverable dispatch.
  const restartedContext = makeContext(),
    secondRun = await adoptRuntimes(context1),
    restartedRun = await adoptRuntimes(restartedContext);
  assert.equal(secondRun[0]?.outcome, "failed");
  assert.equal(restartedRun[0]?.outcome, "failed");
  assert.equal(sessionReadCount, 1, "restarted edge must not hit remote session read or event publish again");
  assert.equal(dispatchReadCount, 1, "persisted unrecoverable state skips repeated by:dispatch queries");
  assert.equal(activeReadCount, 3, "only the 3 actual adoptRuntimes invocations query by:active");
  assert.equal(
    lifecycleEvents.filter((entry) => entry.event === "runtime_recovery_failed").length,
    1,
    "restarted edge must not emit duplicate runtime_recovery_failed events",
  );

  // Verify replica confirm failure classification treats execution_credential_rejected as deterministic (non-retryable).
  const confirmFailure = deterministicReplicaConfirmFailure(
    Object.assign(new Error("Execution credential expired or revoked."), {
      code: "execution_credential_rejected",
    }),
  );
  assert.equal(confirmFailure?.code, "execution_credential_rejected");
});

test("permanent runtime_fallback_schedule_missing stops infinite recovery loops while transient runtime_event_missing stays retryable", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-recovery-missing-schedule-")),
    loggedErrors: string[] = [],
    originalError = console.error;
  t.after(() => {
    console.error = originalError;
    removeTempRepository(rootDir);
  });
  console.error = ((line: unknown) => {
    loggedErrors.push(String(line));
  }) as typeof console.error;

  const dispatchId = dispatchHex(9011),
    runtimeSessionId = runtimeHex(9011);
  const stream = openDispatchStream(rootDir, {
    dispatchId,
    runtimeSessionId,
    taskId: null,
    executionId: null,
    instanceId: "edge-worker",
    startedAt: "2026-12-16T00:00:00.000Z",
    dispatchOpId: `op-${dispatchId}`,
    kindId: "codex",
    permissionMode: "bypass",
    cwd: rootDir,
    binding: edgeBinding,
    prompt: "Fallback recovery probe",
    model: "gpt-5.6-sol",
    reasoningEffort: null,
    fallbackAttempt: {
      attemptGroupId: dispatchId,
      attemptIndex: 0,
      rootDispatchKey: "missing-schedule-key",
      originalMission: "Fallback recovery probe",
      candidates: [{ instance: "edge-worker" }, { instance: "edge-backup" }],
    },
  });
  stream.appendAttemptOutcome(
    {
      attemptGroupId: dispatchId,
      attemptIndex: 0,
      classification: "provider_quota",
      reason: "quota exhausted",
      provider: { instance: "edge-worker", model: "gpt-5.6-sol", kind: "codex" },
    },
    "2026-12-16T00:00:01.000Z",
  );

  const baseLifecycle = lifecycleReadFor([
    {
      runtimeSessionId,
      dispatchId,
      instanceId: "edge-worker",
      owner: `node:${edgeNode.nodeId}`,
      attemptSettled: true,
      groupSettled: false,
      fallbackPending: true,
      successorAdmissible: true,
      stopProof: "proven_stopped",
    },
  ]);

  let activeReadCount = 0,
    dispatchReadCount = 0,
    reconcileFallbackCalls = 0;
  const lifecycleEvents: { readonly event?: string; readonly code?: string }[] = [];

  const makeContext = () => {
    const dispatchState = createRuntimeInstanceDispatchState();
    const context = {
      dispatchState,
      processes: new Map(),
      exiting: new Set(),
      runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      reconcileFallback: async (targetDispatchId: string) => {
        reconcileFallbackCalls += 1;
        await scheduleFallbackContinuation({
          context,
          dispatchId: targetDispatchId,
          launch: async () => assert.fail("missing canonical schedule must not launch"),
        });
      },
      input: {
        rootDir,
        now: () => "2026-12-16T00:00:05.000Z",
        runtimeNode: edgeNode,
        runtimeInstances: () => [{ instanceId: "edge-worker" }],
        recordLifecycle: (event: { readonly event?: string; readonly code?: string }) => {
          lifecycleEvents.push(event);
        },
        remote: {
          readDispatchLifecycle: async (query: DispatchLifecycleQuery) => {
            if (query.by === "active") activeReadCount += 1;
            if (query.by === "dispatch") dispatchReadCount += 1;
            const read = await baseLifecycle(query);
            return {
              ...read,
              rows: read.rows.map((row) => ({ ...row, successor: { ...row.successor, schedule: null } })),
            };
          },
        },
      },
    } as unknown as RuntimeSpawnerContext;
    return context;
  };

  const context1 = makeContext(),
    observedRecoveryFailures: unknown[] = [];
  let adoptedOnce = false,
    firstResults: Awaited<ReturnType<typeof adoptRuntimes>> = [];

  for (let tick = 0; tick < 5; tick += 1) {
    await runReplicaConfirmedRound({
      reconcile: async () => {
        if (!adoptedOnce) {
          const results = await adoptRuntimes(context1),
            retryable = retryableRuntimeRecoveryError(results);
          firstResults = results;
          if (retryable) throw retryable;
          adoptedOnce = true;
        }
      },
      observeRecovery: (failures) => {
        observedRecoveryFailures.push(...failures);
      },
      triggers: [],
    });
  }

  assert.equal(firstResults.length, 1);
  assert.equal(firstResults[0]?.outcome, "failed");
  assert.equal(
    (firstResults[0]?.error as { readonly code?: unknown } | undefined)?.code,
    "runtime_fallback_schedule_missing",
  );
  assert.equal(
    isPermanentRuntimeRecoveryError(firstResults[0]?.error),
    true,
    "runtime_fallback_schedule_missing must be classified as permanent",
  );
  assert.equal(
    retryableRuntimeRecoveryError(firstResults),
    null,
    "retryableRuntimeRecoveryError must exclude runtime_fallback_schedule_missing",
  );
  assert.equal(adoptedOnce, true, "permanent missing fallback schedule must let adoptedOnce flip to true");
  assert.deepEqual(observedRecoveryFailures, []);
  assert.equal(reconcileFallbackCalls, 1, "scheduleFallbackContinuation must run only once");
  assert.equal(dispatchReadCount, 1, "by:dispatch lifecycle query must run only once");
  assert.equal(context1.dispatchState?.readActiveLoads().size, 0, "slot reservation must be released");

  const adoptionState = JSON.parse(readFileSync(dispatchAdoptionStatePath(rootDir), "utf8")) as {
    unrecoverable?: Record<string, { readonly code?: string }>;
  };
  assert.equal(
    adoptionState.unrecoverable?.[dispatchId]?.code,
    "runtime_fallback_schedule_missing",
    "permanent missing fallback schedule must persist in adoption-settled.json",
  );

  // Repeat on the same context and after restart: never re-hits scheduleFallbackContinuation.
  const secondRun = await adoptRuntimes(context1),
    restartedRun = await adoptRuntimes(makeContext());
  assert.equal(secondRun[0]?.outcome, "failed");
  assert.equal(restartedRun[0]?.outcome, "failed");
  assert.equal(
    reconcileFallbackCalls,
    1,
    "persisted unrecoverable state skips re-running scheduleFallbackContinuation",
  );
  assert.equal(dispatchReadCount, 1, "persisted unrecoverable state skips repeated by:dispatch queries");
  assert.equal(activeReadCount, 3, "only the 3 direct adoptRuntimes calls query by:active");
  assert.equal(
    lifecycleEvents.filter((entry) => entry.event === "runtime_recovery_failed").length,
    1,
    "persisted unrecoverable state must not spam duplicate runtime_recovery_failed events",
  );
  assert.equal(deterministicReplicaConfirmFailure(firstResults[0]?.error)?.code, "runtime_fallback_schedule_missing");

  // Negative controls: transient runtime_event_missing, dispatch_lifecycle_pending, and Fleet response timeout stay retryable.
  for (const transientError of [
    Object.assign(new Error("Dispatch lifecycle dispatch_abc is not ready."), { code: "runtime_event_missing" }),
    Object.assign(new Error("Fallback lifecycle is not ready."), { code: "dispatch_lifecycle_pending" }),
    new Error("Fleet response timeout"),
  ]) {
    assert.equal(
      isPermanentRuntimeRecoveryError(transientError),
      false,
      `transient error must remain retryable: ${transientError.message}`,
    );
    const retryable = retryableRuntimeRecoveryError([
      { runtimeSessionId, dispatchId, outcome: "failed", error: transientError },
    ]);
    assert.ok(retryable !== null, `retryableRuntimeRecoveryError must keep transient error: ${transientError.message}`);
  }
});

test("hundreds of preserved historical dispatches/*.jsonl stay O(1) across repeated adoptRuntimes calls and restart", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-adoption-historical-scale-"));
  t.after(() => removeTempRepository(rootDir));

  const count = 320,
    entries = Array.from({ length: count }, (_, index) => {
      const dispatchId = dispatchHex(index + 1),
        runtimeSessionId = runtimeHex(index + 1);
      createAbnormalStream(rootDir, { dispatchId, runtimeSessionId });
      return {
        runtimeSessionId,
        dispatchId,
        instanceId: "worker",
        owner: "local" as const,
        attemptSettled: true,
        groupSettled: true,
        successorAdmissible: false,
        stopProof: "proven_stopped" as const,
      };
    });

  let activeCalls = 0,
    dispatchCalls = 0,
    queriedDispatchIds = 0,
    sessionReads = 0,
    dynamicEntries = [...entries];

  const makeContext = () =>
    ({
      processes: new Map(),
      exiting: new Set(),
      runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      requiredRuntimeProjection: () => ({
        readDispatchLifecycle: async (query: DispatchLifecycleQuery) => {
          if (query.by === "active") activeCalls += 1;
          if (query.by === "dispatch") {
            dispatchCalls += 1;
            queriedDispatchIds += query.dispatchIds.length;
          }
          return lifecycleReadFor(dynamicEntries)(query);
        },
        readRuntimeSessions: () => {
          sessionReads += 1;
          return [];
        },
      }),
      input: {
        rootDir,
      },
    }) as unknown as RuntimeSpawnerContext;

  const context1 = makeContext();
  await adoptRuntimes(context1);
  assert.equal(activeCalls, 1);
  assert.equal(dispatchCalls, 4, "initial scan batches 320 historical files within 100-item pages (4 reads, not 320)");
  assert.equal(queriedDispatchIds, count);
  assert.equal(sessionReads, 0, "settled headers with proven_stopped skip per-item readRuntimeSessions");
  assert.equal(
    readdirSync(path.join(rootDir, ".harness", "runtime", "dispatches")).filter((name) => name.endsWith(".jsonl"))
      .length,
    count,
    "preserved abnormal streams remain on disk in dispatches/",
  );
  assert.equal(existsSync(dispatchAdoptionStatePath(rootDir)), true);
  const persisted = JSON.parse(readFileSync(dispatchAdoptionStatePath(rootDir), "utf8")) as {
    settledByOwner?: Record<string, string[]>;
  };
  assert.equal(persisted.settledByOwner?.local?.length, count);

  // Repeated call on the same context and a brand-new context after daemon restart do 0 by:dispatch reads.
  await adoptRuntimes(context1);
  await adoptRuntimes(makeContext());
  assert.equal(activeCalls, 3);
  assert.equal(
    dispatchCalls,
    4,
    "settled historical streams must stay O(1) with 0 by:dispatch reads on repeat/restart",
  );
  assert.equal(queriedDispatchIds, count);
  assert.equal(sessionReads, 0);

  // Adding 1 new unsettled stream on disk only queries that 1 new dispatch, never the 320 historical streams.
  const freshDispatchId = dispatchHex(999),
    freshSessionId = runtimeHex(999);
  createAbnormalStream(rootDir, { dispatchId: freshDispatchId, runtimeSessionId: freshSessionId });
  dynamicEntries = [
    ...dynamicEntries,
    {
      runtimeSessionId: freshSessionId,
      dispatchId: freshDispatchId,
      instanceId: "worker",
      owner: "local",
      attemptSettled: true,
      groupSettled: true,
      successorAdmissible: false,
      stopProof: "proven_stopped",
    },
  ];
  await adoptRuntimes(makeContext());
  assert.equal(dispatchCalls, 5);
  assert.equal(queriedDispatchIds, count + 1, "only the newly created stream triggers a lifecycle read");
});

test("unproven or unsettled dispatches are not cached as settled until proven_stopped and groupSettled", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-adoption-unproven-"));
  t.after(() => removeTempRepository(rootDir));

  const dispatchId = dispatchHex(5001),
    runtimeSessionId = runtimeHex(5001);
  createAbnormalStream(rootDir, { dispatchId, runtimeSessionId });

  let stopProof: "unproven" | "proven_stopped" = "unproven",
    dispatchReadCount = 0;

  const makeContext = () =>
    ({
      processes: new Map(),
      exiting: new Set(),
      runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
      requiredRuntimeProjection: () => ({
        readDispatchLifecycle: async (query: DispatchLifecycleQuery) => {
          if (query.by === "dispatch") dispatchReadCount += 1;
          return lifecycleReadFor([
            {
              runtimeSessionId,
              dispatchId,
              instanceId: "worker",
              owner: "local",
              attemptSettled: true,
              groupSettled: true,
              successorAdmissible: false,
              stopProof,
            },
          ])(query);
        },
        readRuntimeSessions: () => [],
      }),
      input: {
        rootDir,
      },
    }) as unknown as RuntimeSpawnerContext;

  await adoptRuntimes(makeContext());
  await adoptRuntimes(makeContext());
  assert.equal(dispatchReadCount, 2, "unproven dispatch must not be persisted as settled across restarts");

  stopProof = "proven_stopped";
  const settledContext = makeContext();
  await adoptRuntimes(settledContext);
  await adoptRuntimes(settledContext);
  await adoptRuntimes(makeContext());
  assert.equal(dispatchReadCount, 3, "once proven_stopped and groupSettled, repeat and restart stop querying it");
});

test("sweepSettledRuntimeTempDirectories caps readDispatchLifecycle concurrency to SETTLED_TEMP_SWEEP_CONCURRENCY", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-sweep-concurrency-"));
  t.after(() => removeTempRepository(rootDir));

  assert.equal(SETTLED_TEMP_SWEEP_CONCURRENCY, 2);
  const sessionIds = Array.from({ length: 16 }, (_, index) => `runtime_${String(index).padStart(24, "0")}`);
  mkdirSync(path.join(rootDir, ".harness", "runtime"), { recursive: true });

  const runWithConcurrency = async (concurrency?: number) => {
    let inFlight = 0,
      maxInFlight = 0,
      reads = 0;
    const context = {
      exiting: new Set<string>(),
      processes: new Map(),
      requiredRuntimeProjection: () => ({
        readDispatchLifecycle: async (query: DispatchLifecycleQuery) => {
          reads += 1;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight -= 1;
          return lifecycleReadFor(
            sessionIds.map((runtimeSessionId, index) => ({
              runtimeSessionId,
              dispatchId: dispatchHex(index + 7000),
              instanceId: "worker",
              owner: "local",
              attemptSettled: true,
              groupSettled: true,
            })),
          )(query);
        },
      }),
      input: {
        rootDir,
        listRuntimeTempSessionIds: () => sessionIds,
        reclaimSettledRuntimeTempDirectories: () => [],
      },
    } as unknown as RuntimeSpawnerContext;
    await sweepSettledRuntimeTempDirectories(context, concurrency === undefined ? undefined : { concurrency });
    return { maxInFlight, reads };
  };

  const defaultRun = await runWithConcurrency();
  assert.equal(defaultRun.reads, sessionIds.length);
  assert.ok(
    defaultRun.maxInFlight <= SETTLED_TEMP_SWEEP_CONCURRENCY && defaultRun.maxInFlight >= 2,
    `expected bounded concurrency <= ${SETTLED_TEMP_SWEEP_CONCURRENCY}, observed ${defaultRun.maxInFlight}`,
  );

  const sequentialRun = await runWithConcurrency(0);
  assert.equal(sequentialRun.reads, sessionIds.length);
  assert.equal(sequentialRun.maxInFlight, 1, "concurrency floor must clamp to at least 1 worker");
});

test("host readDispatchLifecycle skips repo.settings.read while preserving repo_unavailable and binding auth", async () => {
  let settingsReads = 0,
    bindingCalls = 0,
    lifecycleCalls = 0,
    allowBinding = true;

  const expected = {
      status: "ready" as const,
      rows: [],
      cursor: { next: null },
    },
    attachedRoot = "/tmp/attached-repo",
    context = {
      hostCodedError,
      binding: async (rootDir: string) => {
        bindingCalls += 1;
        assert.equal(rootDir, attachedRoot);
        if (!allowBinding) throw hostCodedError("execution_credential_rejected", "Credential rejected.");
        return { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" };
      },
      cells: new Map([
        [
          "repo-attached",
          {
            status: () => ({ mode: "local", state: "attached", rootDir: attachedRoot }),
            read: async () => {
              settingsReads += 1;
              throw new Error("readDispatchLifecycle must not perform redundant repo.settings.read");
            },
            readDispatchLifecycle: async (_query: DispatchLifecycleQuery, _signal?: AbortSignal) => {
              lifecycleCalls += 1;
              return expected;
            },
          },
        ],
        [
          "repo-detached",
          {
            status: () => ({ mode: "local", state: "detached", rootDir: "/tmp/detached", lastError: "Detached cell." }),
          },
        ],
        [
          "repo-edge",
          {
            status: () => ({ mode: "remote-edge", state: "attached", rootDir: "/tmp/edge" }),
          },
        ],
      ]),
    } as unknown as DaemonHostApiContext,
    api = createDaemonHostRepositoryApi(context),
    auth = { connectionSignal: new AbortController().signal } as never;

  const result = await api.readDispatchLifecycle("repo-attached", { by: "active" }, auth);
  assert.deepEqual(result, expected);
  assert.equal(settingsReads, 0, "host readDispatchLifecycle must make 0 repo.settings.read calls");
  assert.equal(bindingCalls, 1);
  assert.equal(lifecycleCalls, 1);

  for (const repoId of ["repo-detached", "repo-edge", "repo-missing"]) {
    await assert.rejects(() => api.readDispatchLifecycle(repoId, { by: "active" }, auth), {
      code: "repo_unavailable",
    });
  }
  assert.equal(bindingCalls, 1, "unavailable repos must reject before binding check");
  assert.equal(lifecycleCalls, 1);

  allowBinding = false;
  await assert.rejects(() => api.readDispatchLifecycle("repo-attached", { by: "active" }, auth), {
    code: "execution_credential_rejected",
  });
  assert.equal(bindingCalls, 2);
  assert.equal(lifecycleCalls, 1, "rejected binding must block cell.readDispatchLifecycle");
});
