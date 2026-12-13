// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { localSettings, resolveHarnessLayout } from "@harness-anything/kernel";
import { adoptRuntimes, type RuntimeRecoveryResult } from "../src/daemon-host/runtime-spawn-adoption.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import { emptyDispatchLifecycleRead } from "./dispatch-lifecycle-read.fixtures.ts";
import { openNodeAutoDispatchLoop, type NodeAutoDispatchCandidate } from "../src/daemon-host/node-auto-dispatch.ts";
import {
  createReplicaConfirmRoundProgress,
  deterministicReplicaConfirmFailure,
  isPermanentRuntimeRecoveryError,
  openRuntimeRecoveryWatch,
  renderReplicaConfirmFailure,
  renderStuckRuntimeRecoveries,
  runReplicaConfirmedRound,
  runtimeRecoveryError,
  type RuntimeRecoveryFailure,
} from "../src/daemon-host/runtime-recovery-watch.ts";
import { FleetEdgeGitPreflightError } from "../src/daemon-host/fleet-edge-git-preflight.ts";
import {
  createConfirmedMirrorCutCache,
  FleetMirrorError,
  mirrorPathsFingerprint,
  pullBlockedMirrorError,
} from "../src/daemon-host/fleet-edge-mirror.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const reworkCandidate: NodeAutoDispatchCandidate = {
  repoId: "repo-edge",
  taskId: "task_rework",
  executionId: "exe_rework",
  kind: "rework",
  requiredNodeId: "node-edge",
  dispatchKey: "rework:task_rework:exe_rework",
  payload: { taskId: "task_rework" },
};

/** A remote edge whose canonical session has no readable dispatch: adoption can never succeed. */
function unadoptableRuntimeContext(rootDir: string, lifecycle: unknown[]): RuntimeSpawnerContext {
  const session = {
    runtimeSessionId: "runtime_unadoptable",
    instanceId: "reviewer",
    providerSessionId: null,
    liveness: "running" as const,
    outcome: null,
  };
  return {
    input: {
      rootDir,
      now: () => "2026-11-07T10:00:00.000Z",
      recordLifecycle: (event: unknown) => lifecycle.push(event),
      remote: {
        readRuntimeSessions: async () => [session],
        readRuntimeDispatch: async () => null,
        readDispatchLifecycle: emptyDispatchLifecycleRead,
      },
    },
    processes: new Map(),
    exiting: new Set(),
    runtimeSpawnError: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as unknown as RuntimeSpawnerContext;
}

test("an unadoptable runtime does not stop the same confirmed round from dispatching a pending rework", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "runtime-recovery-watch-"));
  t.after(() => removeTempRepository(rootDir));
  t.mock.method(console, "error", () => undefined);
  const lifecycle: unknown[] = [],
    observed: (readonly RuntimeRecoveryFailure[] | null)[] = [],
    spawned: string[] = [];
  const context = unadoptableRuntimeContext(rootDir, lifecycle);
  const autoDispatch = openNodeAutoDispatchLoop({
    read: async () => [reworkCandidate],
    spawn: async (candidate) => {
      spawned.push(candidate.dispatchKey);
    },
  });
  t.after(() => autoDispatch.close());

  await runReplicaConfirmedRound({
    reconcile: async () => {
      const failed = runtimeRecoveryError(await adoptRuntimes(context));
      if (failed) throw failed;
    },
    observeRecovery: (failures) => observed.push(failures),
    triggers: [async () => undefined, () => autoDispatch.trigger("replica-confirmed")],
  });
  assert.deepEqual(spawned, [reworkCandidate.dispatchKey], "the rework must be dispatched in the same round");
  assert.deepEqual(observed, [[]], "only lifecycle-owned active dispatches enter recovery");
  assert.deepEqual(lifecycle, [], "an orphan session with no dispatch is outside adoption");
});

test("a failed auto-claim trigger does not stop auto-dispatch, and every failure surfaces", async () => {
  const ran: string[] = [];
  await assert.rejects(
    runReplicaConfirmedRound({
      reconcile: async () => {
        throw Object.assign(new Error("center unreachable"), { code: "ECONNREFUSED" });
      },
      observeRecovery: (failures) => assert.equal(failures, null, "a scan without verdicts changes no runtime"),
      triggers: [
        async () => {
          ran.push("claim");
          throw new Error("claim read failed");
        },
        async () => {
          ran.push("dispatch");
        },
      ],
    }),
    (error: AggregateError) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(
        error.errors.map((entry: Error) => entry.message),
        ["center unreachable", "claim read failed"],
      );
      return true;
    },
  );
  assert.deepEqual(ran, ["claim", "dispatch"]);
});

test("a scan error names every failed runtime; one failure keeps its own code", () => {
  const failed = (runtimeSessionId: string, code: string): RuntimeRecoveryResult => ({
    runtimeSessionId,
    dispatchId: `dispatch_${runtimeSessionId}`,
    outcome: "failed",
    error: Object.assign(new Error(`${runtimeSessionId} broke`), { code }),
  });
  const ready: RuntimeRecoveryResult = { runtimeSessionId: "runtime_ok", dispatchId: null, outcome: "ready" };
  assert.equal(runtimeRecoveryError([ready]), null);
  const many = runtimeRecoveryError([failed("runtime_a", "review_admission_denied"), ready, failed("runtime_b", "x")]);
  assert.equal((many as Error & { code?: string }).code, "runtime_recovery_failed");
  assert.match(many!.message, /runtime_a \[review_admission_denied\].*runtime_b \[x\]/u);
  assert.equal(
    (runtimeRecoveryError([failed("runtime_a", "review_admission_denied")]) as Error & { code?: string }).code,
    "review_admission_denied",
  );
});

test("the watch reports a runtime only after it keeps failing, and forgets it once a scan recovers it", () => {
  const watch = openRuntimeRecoveryWatch();
  const failure: RuntimeRecoveryFailure = {
    runtimeSessionId: "runtime_03449bd7",
    dispatchId: "dispatch_reviewer",
    code: "review_admission_denied",
    message: "Task task_5963d4c3 is not in review.",
  };
  watch.observe("repo-edge", [failure], "2026-11-07T11:11:55.000Z");
  assert.deepEqual(watch.stuck("repo-edge", "2026-11-07T11:12:30.000Z"), [], "a transient failure stays quiet");
  watch.observe("repo-edge", [failure], "2026-11-07T11:20:00.000Z");
  watch.observe("repo-edge", null, "2026-11-07T11:21:00.000Z");
  const at = "2026-11-07T11:41:38.000Z",
    stuck = watch.stuck("repo-edge", at);
  assert.deepEqual(stuck, [
    { ...failure, firstFailedAt: "2026-11-07T11:11:55.000Z", lastFailedAt: "2026-11-07T11:20:00.000Z" },
  ]);
  assert.deepEqual(watch.stuck("repo-other", at), []);
  assert.equal(
    renderStuckRuntimeRecoveries(stuck, at),
    "本节点 runtime 清点卡住 (1) — 收养/结算持续失败；其余 runtime 与自动派工不受影响，详情见 lifecycle 日志 runtime_recovery_failed\n" +
      "- runtime_03449bd7 / dispatch dispatch_reviewer [review_admission_denied] 已持续 29 分钟（自 2026-11-07T11:11:55.000Z）— Task task_5963d4c3 is not in review.",
  );
  watch.observe("repo-edge", [], at);
  assert.deepEqual(watch.stuck("repo-edge", "2026-11-07T12:00:00.000Z"), []);
});

test("a deterministic mirror failure is isolated from reconcile and auto-dispatch, enters agenda immediately, and clears on recovery", async () => {
  const watch = openRuntimeRecoveryWatch(),
    steps: string[] = [],
    conflictError = pullBlockedMirrorError({
      dirtyPaths: ["tasks/task_1/task_plan.md"],
      conflicts: [],
    });

  await assert.rejects(
    runReplicaConfirmedRound({
      materialize: () => {
        steps.push("materialize");
        throw conflictError;
      },
      observeConfirm: (failure) => watch.observeConfirm("repo-edge", failure, "2026-11-20T05:00:00.000Z", "fp-1"),
      reconcile: async () => {
        steps.push("reconcile");
      },
      observeRecovery: (failures) => watch.observe("repo-edge", failures, "2026-11-20T05:00:00.000Z"),
      triggers: [
        async () => {
          steps.push("auto-claim");
        },
        async () => {
          steps.push("auto-dispatch");
        },
      ],
    }),
    (error: unknown) => (error as { code?: string }).code === "pull_blocked",
  );

  assert.deepEqual(steps, ["materialize", "reconcile", "auto-claim", "auto-dispatch"]);
  const active = watch.confirmFailure("repo-edge");
  assert.ok(active !== null);
  assert.equal(active.code, "pull_blocked");
  assert.deepEqual(active.dirtyPaths, ["tasks/task_1/task_plan.md"]);
  assert.equal(watch.confirmDirtyFingerprint("repo-edge"), "fp-1");
  assert.equal(watch.confirmFailure("repo-other"), null);
  assert.match(
    renderReplicaConfirmFailure(active, "2026-11-20T05:03:10.000Z"),
    /本节点副本确认待处理 \[阻塞\][\s\S]*\[pull_blocked\] 已持续 3 分钟（自 2026-11-20T05:00:00\.000Z）[\s\S]*tasks\/task_1\/task_plan\.md/u,
  );

  assert.equal(watch.noteConfirmFailure("repo-edge", conflictError), true, "first deterministic occurrence logs");
  assert.equal(watch.noteConfirmFailure("repo-edge", conflictError), false, "identical state is suppressed");
  assert.equal(watch.noteConfirmFailure("repo-other", conflictError), true, "deduplication is scoped per repoId");

  const diverged = new FleetEdgeGitPreflightError("edge_default_branch_diverged", "edge branch diverged");
  assert.equal(watch.noteConfirmFailure("repo-edge", diverged), true, "a changed deterministic state logs once");
  assert.equal(watch.noteConfirmFailure("repo-edge", diverged), false, "unchanged diverged state stays suppressed");

  const transient = Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
  assert.equal(deterministicReplicaConfirmFailure(transient), null);
  assert.equal(
    watch.noteConfirmFailure("repo-edge", transient),
    true,
    "transient errors are never latched as deterministic",
  );

  await runReplicaConfirmedRound({
    materialize: () => {
      steps.push("materialize-recovered");
    },
    observeConfirm: (failure) => watch.observeConfirm("repo-edge", failure, "2026-11-20T05:05:00.000Z"),
    reconcile: async () => {
      steps.push("reconcile-recovered");
    },
    observeRecovery: (failures) => watch.observe("repo-edge", failures, "2026-11-20T05:05:00.000Z"),
    triggers: [],
  });

  assert.equal(watch.confirmFailure("repo-edge"), null, "confirmed recovery clears the agenda alert");
  assert.equal(watch.noteConfirmFailure("repo-edge", conflictError), true, "a new conflict after recovery logs again");
});

test("mirrorPathsFingerprint reflects only edits on the tracked conflicting paths", (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "mirror-fingerprint-"));
  t.after(() => removeTempRepository(rootDir));
  assert.equal(mirrorPathsFingerprint(rootDir, []), "");
  const missing = mirrorPathsFingerprint(rootDir, ["tasks/task_1/task_plan.md"]);
  assert.match(missing, /:missing$/u);
  const error = new FleetMirrorError("pull_blocked", "blocked", ["tasks/task_1/task_plan.md"]);
  assert.deepEqual(deterministicReplicaConfirmFailure(error)?.dirtyPaths, ["tasks/task_1/task_plan.md"]);
});

test("authentication_required and deterministic auth failures stop immediate confirm retries without being marked permanent adoption failures", () => {
  for (const code of [
    "authentication_required",
    "authentication_failed",
    "authorization_denied",
    "human_confirmation_required",
    "oidc_device_expired",
    "oidc_session_unavailable",
  ]) {
    const error = Object.assign(new Error(`auth failure: ${code}`), { code });
    const classified = deterministicReplicaConfirmFailure(error);
    assert.ok(classified !== null, `${code} must be classified as a deterministic replica confirm failure`);
    assert.equal(classified.code, code);
    assert.equal(
      isPermanentRuntimeRecoveryError(error),
      false,
      `${code} must remain recoverable after re-login instead of permanently settling adoption`,
    );
  }
  const multiAuthRecovery = runtimeRecoveryError([
    {
      runtimeSessionId: "runtime_a",
      dispatchId: "dispatch_a",
      outcome: "failed",
      error: Object.assign(new Error("Sign in"), { code: "authentication_required" }),
    },
    {
      runtimeSessionId: "runtime_b",
      dispatchId: "dispatch_b",
      outcome: "failed",
      error: Object.assign(new Error("Sign in"), { code: "authentication_required" }),
    },
  ]);
  assert.equal(
    deterministicReplicaConfirmFailure(multiAuthRecovery)?.code,
    "replica_confirm_failed",
    "multi-runtime deterministic auth recovery failure must still classify as deterministic",
  );
});

test("staged runReplicaConfirmedRound skips already-succeeded materialize and triggers on transient retry and tags failure stage", async () => {
  const watch = openRuntimeRecoveryWatch(),
    progress = createReplicaConfirmRoundProgress();
  let materializeCalls = 0,
    reconcileCalls = 0,
    triggerCalls = 0;

  // Attempt 0: materialize + trigger succeed, reconcile fails transiently.
  await assert.rejects(
    runReplicaConfirmedRound({
      progress,
      materialize: async () => {
        materializeCalls += 1;
      },
      observeConfirm: (failure) => watch.observeConfirm("repo-edge", failure, "2026-12-13T10:00:00.000Z"),
      reconcile: async () => {
        reconcileCalls += 1;
        if (reconcileCalls === 1) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
      },
      observeRecovery: () => undefined,
      triggers: [
        async () => {
          triggerCalls += 1;
        },
      ],
    }),
    (error: { code?: string }) => error.code === "ECONNRESET",
  );
  assert.equal(materializeCalls, 1);
  assert.equal(reconcileCalls, 1);
  assert.equal(triggerCalls, 1);

  // Attempt 1 (retry in same round): skips materialize & trigger, only retries reconcile.
  await runReplicaConfirmedRound({
    progress,
    materialize: async () => {
      materializeCalls += 1;
    },
    observeConfirm: (failure) => watch.observeConfirm("repo-edge", failure, "2026-12-13T10:00:01.000Z"),
    reconcile: async () => {
      reconcileCalls += 1;
    },
    observeRecovery: () => undefined,
    triggers: [
      async () => {
        triggerCalls += 1;
      },
    ],
  });
  assert.equal(materializeCalls, 1, "completed materialize must not replay on same-round retry");
  assert.equal(reconcileCalls, 2, "only the unfinished reconcile stage retries");
  assert.equal(triggerCalls, 1, "completed trigger must not replay on same-round retry");

  // Stage tagging: reconcile authentication_required is tagged stage="reconcile" (not "materialize")
  // so downstream auth failures never masquerade as latched mirror conflicts after re-login.
  await assert.rejects(
    runReplicaConfirmedRound({
      materialize: async () => undefined,
      observeConfirm: (failure) => watch.observeConfirm("repo-edge", failure, "2026-12-13T10:01:00.000Z"),
      reconcile: async () => {
        throw Object.assign(new Error("Sign in first."), { code: "authentication_required" });
      },
      observeRecovery: () => undefined,
      triggers: [],
    }),
    (error: { code?: string }) => error.code === "authentication_required",
  );
  assert.equal(watch.confirmFailure("repo-edge")?.stage, "reconcile");
  assert.equal(watch.confirmFailure("repo-edge")?.code, "authentication_required");

  // Mixed deterministic materialize (pull_blocked) + transient reconcile (ECONNRESET): retry skips re-running pull_blocked materialize.
  const mixedProgress = createReplicaConfirmRoundProgress();
  let mixedMaterialize = 0,
    mixedReconcile = 0;
  await assert.rejects(
    runReplicaConfirmedRound({
      progress: mixedProgress,
      materialize: async () => {
        mixedMaterialize += 1;
        throw pullBlockedMirrorError({ dirtyPaths: ["tasks/task_1/plan.md"], conflicts: [] });
      },
      reconcile: async () => {
        mixedReconcile += 1;
        if (mixedReconcile === 1) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
      },
      observeRecovery: () => undefined,
      triggers: [],
    }),
    (error: unknown) => error instanceof AggregateError,
  );
  await assert.rejects(
    runReplicaConfirmedRound({
      progress: mixedProgress,
      materialize: async () => {
        mixedMaterialize += 1;
      },
      observeConfirm: (failure) => watch.observeConfirm("repo-edge", failure, "2026-12-13T10:02:00.000Z"),
      reconcile: async () => {
        mixedReconcile += 1;
      },
      observeRecovery: () => undefined,
      triggers: [],
    }),
    (error: { code?: string }) => error.code === "pull_blocked",
  );
  assert.equal(mixedMaterialize, 1, "deterministic materialize failure must not replay on transient reconcile retry");
  assert.equal(mixedReconcile, 2);
  assert.equal(watch.confirmFailure("repo-edge")?.stage, "materialize");
});

test("createConfirmedMirrorCutCache short-circuits unchanged confirmed cuts and invalidates on revision, generation, policy, conflict, marker, quarantine, or detach", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "confirmed-mirror-cut-")),
    viewRoot = path.join(root, "views"),
    workspaceRoot = path.join(root, "workspace"),
    repoId = "repo-edge",
    viewId = "node-1",
    viewDir = path.join(viewRoot, "repos", repoId, "views", viewId),
    layout = resolveHarnessLayout(workspaceRoot),
    markerPath = path.join(layout.localRoot, "fleet-materialized.json"),
    target = { repoId, viewRoot, workspaceRoot, viewId };
  t.after(() => removeTempRepository(root));

  mkdirSync(viewDir, { recursive: true });
  mkdirSync(layout.localRoot, { recursive: true });
  writeFileSync(
    layout.settingsLocalPath,
    JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "in_flight" })),
  );
  const writePointer = (opts: {
    readonly id: string;
    readonly ledgerGeneration: number;
    readonly history: string;
    readonly sequence: number;
    readonly revision: number;
  }) => {
    writeFileSync(
      path.join(viewDir, "current.json"),
      JSON.stringify({
        id: opts.id,
        metadata: {
          schema: "fleet-basebackup/v4",
          repoId,
          ledgerGeneration: opts.ledgerGeneration,
          projectionSchema: 1,
          position: { history: opts.history, sequence: opts.sequence, revision: opts.revision },
        },
      }),
    );
  };

  writePointer({ id: "gen-1", ledgerGeneration: 1, history: "h1", sequence: 10, revision: 10 });
  const cache = createConfirmedMirrorCutCache();

  // Cold start: never skips.
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);

  // Record clean materialization at gen-1 / rev 10.
  const before = cache.snapshot(target);
  writeFileSync(markerPath, JSON.stringify({ revision: 10, generation: 1, entries: {} }));
  const after = cache.snapshot(target);
  cache.recordApplied(repoId, before, after, { outcome: "applied", toRevision: 10, dirtyPaths: [] });

  // Same cut + empty changedPaths (or samePosition heartbeat) -> short-circuit!
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), true);
  assert.equal(cache.matchesCut({ ...target, changedPaths: undefined, samePosition: true }), true);
  // Explicit changedPaths or non-samePosition full-cut -> never skip.
  assert.equal(cache.matchesCut({ ...target, changedPaths: ["tasks/t1/plan.md"], samePosition: false }), false);
  assert.equal(cache.matchesCut({ ...target, changedPaths: undefined, samePosition: false }), false);

  // Revision advance -> miss.
  writePointer({ id: "gen-1", ledgerGeneration: 1, history: "h1", sequence: 11, revision: 11 });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);
  // Revision rollback -> miss.
  writePointer({ id: "gen-1", ledgerGeneration: 1, history: "h1", sequence: 9, revision: 9 });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);
  // Basebackup reinstall (new generation id at same revision) -> miss.
  writePointer({ id: "gen-2", ledgerGeneration: 1, history: "h1", sequence: 10, revision: 10 });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);
  // Ledger generation change -> miss.
  writePointer({ id: "gen-1", ledgerGeneration: 2, history: "h1", sequence: 10, revision: 10 });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);
  // History fork -> miss.
  writePointer({ id: "gen-1", ledgerGeneration: 1, history: "h2", sequence: 10, revision: 10 });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);

  // Restore exact gen-1 / rev 10 -> hits again.
  writePointer({ id: "gen-1", ledgerGeneration: 1, history: "h1", sequence: 10, revision: 10 });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), true);

  // Policy change -> miss.
  writeFileSync(
    layout.settingsLocalPath,
    JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "include_done" })),
  );
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);
  writeFileSync(
    layout.settingsLocalPath,
    JSON.stringify(localSettings({ nodeTaskMaterializationPolicy: "in_flight" })),
  );
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), true);

  // Quarantine marker -> miss.
  const quarantinePath = path.join(viewDir, ".quarantine.json");
  writeFileSync(quarantinePath, JSON.stringify({ schema: "fleet-replica-quarantine/v1" }));
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);
  unlinkSync(quarantinePath);
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), true);

  // External marker removal (e.g. revokeFleetMirrorTree) -> miss.
  unlinkSync(markerPath);
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);
  writeFileSync(markerPath, JSON.stringify({ revision: 10, generation: 1, entries: {} }));

  // Recording dirtyPaths or pull_blocked invalidates cache.
  const snap = cache.snapshot(target);
  cache.recordApplied(repoId, snap, snap, { outcome: "applied", toRevision: 10, dirtyPaths: [] });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), true);
  cache.recordApplied(repoId, snap, snap, { outcome: "applied", toRevision: 10, dirtyPaths: ["tasks/t1/plan.md"] });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);

  cache.recordApplied(repoId, snap, snap, { outcome: "applied", toRevision: 10, dirtyPaths: [] });
  cache.recordApplied(repoId, snap, snap, { outcome: "pull_blocked", toRevision: 10, dirtyPaths: [] });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);

  // Detach / explicit invalidate -> miss.
  cache.recordApplied(repoId, snap, snap, { outcome: "applied", toRevision: 10, dirtyPaths: [] });
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), true);
  cache.invalidate(repoId);
  assert.equal(cache.matchesCut({ ...target, changedPaths: [], samePosition: true }), false);
});
