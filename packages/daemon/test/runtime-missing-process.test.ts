// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendRuntimeWorkerRecord,
  archiveDispatchStream,
  dispatchStreamPath,
  openDispatchStream,
  readDispatchStream,
} from "../src/daemon-host/dispatch-stream.ts";
import { writeDispatchEvidenceState } from "../src/daemon-host/dispatch-evidence-state.ts";
import { attachReceiptAcceptance } from "@harness-anything/kernel";
import { validateDaemonGuiCommandReceipt } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { adoptRuntimes } from "../src/daemon-host/runtime-spawn-adoption.ts";
import { runtimeSpawnError } from "../src/runtime-engine/runtime-spawn-errors.ts";
import { cancelRuntime, closeRuntimes, steerRuntime } from "../src/daemon-host/runtime-spawn-control.ts";
import { makeRuntimeSpawner } from "../src/daemon-host/runtime-spawner.ts";
import { ModelSlotQueue } from "../src/daemon-host/runtime/model-slot-queue.ts";
import type { RuntimeSpawnerContext } from "../src/daemon-host/runtime-spawn-context.ts";
import type { RuntimeSpawnerInput } from "../src/daemon-host/runtime-spawn-types.ts";
import {
  dispatchLifecycleReadOf,
  emptyDispatchLifecycleRead,
  lifecycleEvent,
  lifecycleReadFor,
} from "./dispatch-lifecycle-read.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const binding = { actor: { principal: { personId: "operator" }, executor: null }, source: "local" as const };

test("restart adoption archives only owned streams with durable evidence", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-adoption-archive-"));
  try {
    for (const scenario of ["pending", "stored", "linked"] as const) {
      await t.test(scenario, async () => {
        const rootDir = path.join(root, scenario),
          external = path.join(root, "external"),
          dispatchId = "dispatch_acacacacacacacacacacacac",
          runtimeSessionId = "runtime_acacacacacacacacacacacac";
        openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-settled");
        writeDispatchEvidenceState(rootDir, dispatchId, scenario === "stored" ? "stored" : "not-required");
        if (scenario === "pending")
          appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "evidence_state", state: "pending" });
        const live = dispatchStreamPath(rootDir, dispatchId);
        const archive = path.join(path.dirname(live), "archive");
        if (scenario === "linked") {
          mkdirSync(external);
          symlinkSync(external, archive, process.platform === "win32" ? "junction" : "dir");
        }
        const raw = readFileSync(live);
        const recovery = await adoptRuntimes({
          input: { rootDir, runtimeInstances: () => [{ instanceId: "instance-1" }] },
          requiredRuntimeProjection: () => ({
            readDispatchLifecycle: lifecycleReadFor([
              {
                runtimeSessionId,
                dispatchId,
                instanceId: "instance-1",
                owner: "local",
                attemptSettled: true,
                groupSettled: true,
                process: "exited",
                stopProof: "proven_stopped",
              },
            ]),
            readRuntimeSession: () => liveSession(runtimeSessionId),
          }),
          processes: new Map(),
          exiting: new Set(),
          runtimeSpawnError,
        } as unknown as RuntimeSpawnerContext);
        assert.equal(recovery[0]?.outcome, "settled", scenario);
        if (scenario === "stored") {
          assert.equal(existsSync(live), false, "durable evidence permits archival");
          assert.equal(existsSync(path.join(archive, path.basename(live))), true);
        } else {
          assert.equal(existsSync(live), true, `${scenario} must stay in the original directory`);
          assert.deepEqual(readFileSync(live), raw, scenario);
          assert.equal(existsSync(path.join(archive, path.basename(live))), false, scenario);
        }
      });
    }
  } finally {
    removeTempRepository(root);
  }
});

test("adoption cannot settle a launch that still owns its model slot before PID registration", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-launch-adoption-race-")),
    entered = Promise.withResolvers<string>(),
    release = Promise.withResolvers<void>(),
    modelSlotQueue = new ModelSlotQueue({ globalCapacity: 2, perOwnerCapacity: 2 }),
    dispatchId = "dispatch_121212121212121212121212";
  let publishedSessionId: string | null = null;
  const spawner = makeRuntimeSpawner({
    repoId: "launch-adoption-race",
    rootDir,
    daemonGeneration: 1,
    modelSlotQueue,
    store: () => ({ readEvent: () => null }),
    projection: () => ({
      readRuntimeSession(id: string) {
        return (
          this.readRuntimeSessions().find(
            (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
          ) ?? null
        );
      },
      readDispatchLifecycle: (query) =>
        lifecycleReadFor(
          publishedSessionId
            ? [{ runtimeSessionId: publishedSessionId, dispatchId, instanceId: "worker", owner: "local" }]
            : [],
        )(query),
      readRuntimeSessions: () => (publishedSessionId ? [liveSession(publishedSessionId)] : []),
      readRuntimeDispatch: () => ({ source: "local", payload: { dispatchId } }),
      currentLease: () => null,
      getEntity: () => ({ value: { runtime: { allowedInstances: ["worker"] } } }),
    }),
    runtimeInstances: () => [
      {
        instanceId: "worker",
        name: "Worker",
        kindId: "codex",
        models: ["gpt-5.6-sol"],
        defaultModel: "gpt-5.6-sol",
        enabled: true,
        authMode: "subscription",
        authReadiness: { status: "ready", code: null, hint: null },
        permissionMode: "bypass",
      },
    ],
    prepareLaunch: async (_instanceId, request) => {
      entered.resolve(request.runtimeSessionId!);
      await release.promise;
      throw new Error("controlled preparation refusal");
    },
    // Maintenance is independent of the adoption whose ownership this test exercises.
    schedule: () => undefined,
    now: () => "2026-11-01T00:00:00.000Z",
  } as unknown as RuntimeSpawnerInput);
  const launch = assert.rejects(
    spawner.spawn(
      {
        runtimeInstanceId: "worker",
        cwd: { scope: "repo-root" },
        prompt: "Hold the local attempt",
        dispatchKey: "held-launch",
      },
      binding,
    ),
    /controlled preparation refusal/u,
  );
  try {
    publishedSessionId = await entered.promise;
    assert.equal(modelSlotQueue.position(publishedSessionId), 0);
    assert.deepEqual(
      (await spawner.adopt()).map(({ outcome }) => outcome),
      ["ready"],
      "the active reservation protects the attempt before its process header is registered",
    );
    // A center publication can become readable before the local process registration.
    openMissingProcessStream(rootDir, dispatchId, publishedSessionId, "held-launch");
    const recovery = await spawner.adopt();
    assert.equal(recovery[0]?.outcome, "ready");
    release.resolve();
    await launch;
    assert.equal(
      modelSlotQueue.position(publishedSessionId),
      null,
      "failed preparation releases the existing reservation",
    );
  } finally {
    release.resolve();
    await launch;
    spawner.close();
    modelSlotQueue.close();
    removeTempRepository(rootDir);
  }
});

test("adoption leaves an unproven missing-PID dispatch pending for loss reconciliation", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-dispatch-missing-process-"));
  try {
    const dispatchId = "dispatch_dddddddddddddddddddddddd",
      runtimeSessionId = "runtime_dddddddddddddddddddddddd";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-missing-process");
    const settled: Array<{ readonly runtimeSessionId: string; readonly reason: string | null }> = [],
      published: string[] = [],
      context = {
        input: {
          rootDir,
          repoId: "missing-process",
          now: () => "2026-09-13T00:01:00.000Z",
          runtimeInstances: () => [{ instanceId: "instance-1" }],
        },
        requiredRuntimeProjection: () => ({
          readRuntimeSession(id: string) {
            return (
              this.readRuntimeSessions().find(
                (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
              ) ?? null
            );
          },
          readDispatchLifecycle: (query) =>
            lifecycleReadFor([
              { runtimeSessionId, dispatchId, instanceId: "instance-1", owner: "local", process: "unobserved" },
            ])(query),
          readRuntimeSessions: () => [liveSession(runtimeSessionId)],
          readRuntimeDispatch: () => ({ source: "local", payload: { dispatchId } }),
        }),
        processes: new Map(),
        exiting: new Set<string>(),
        reconcileFallback: () => undefined,
        consumeLine: async () => undefined,
        publishRuntimeEvent: async (type: string) => {
          published.push(type);
          return {};
        },
        publishExit: async (active: { runtimeSessionId: string; lossReason: string | null }) => {
          settled.push({ runtimeSessionId: active.runtimeSessionId, reason: active.lossReason });
          context.processes.delete(active.runtimeSessionId);
        },
      };
    const recovery = await adoptRuntimes(context as never);
    assert.equal(recovery[0]?.outcome, "failed", "without a PID, reconciliation cannot prove the process stopped");
    assert.deepEqual(settled, [], "the worker is not declared exited from an absent process record");
    assert.deepEqual(published, ["runtime_session_liveness_changed"]);
    assert.equal(context.processes.size, 0);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("adoption replays an archived dead dispatch whose canonical outcome was not projected", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-dispatch-archived-dead-process-"));
  try {
    const dispatchId = "dispatch_acacacacacacacacacacacac",
      runtimeSessionId = "runtime_acacacacacacacacacacacac";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-archived-dead-process");
    appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_started", pid: 2_147_483_646 });
    appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_exit", exitCode: 1, signal: null });
    archiveDispatchStream(rootDir, dispatchId);
    let settled = false;
    const settledSessions: Array<{ readonly runtimeSessionId: string; readonly lossReason: string | null }> = [],
      context = {
        input: {
          rootDir,
          repoId: "archived-dead-process",
          now: () => "2026-10-31T04:00:00.000Z",
          runtimeInstances: () => [{ instanceId: "instance-1" }],
        },
        requiredRuntimeProjection: () => ({
          readRuntimeSession(id: string) {
            return (
              this.readRuntimeSessions().find(
                (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
              ) ?? null
            );
          },
          readDispatchLifecycle: (query) =>
            lifecycleReadFor([
              {
                runtimeSessionId,
                dispatchId,
                instanceId: "instance-1",
                owner: "local",
                attemptSettled: settled,
                groupSettled: settled,
                process: settled ? "exited" : "unknown",
              },
            ])(query),
          readRuntimeSessions: () => [liveSession(runtimeSessionId)],
          readRuntimeDispatch: () => ({ source: "local", payload: { dispatchId } }),
        }),
        processes: new Map(),
        exiting: new Set<string>(),
        reconcileFallback: () => undefined,
        consumeLine: async () => undefined,
        publishRuntimeEvent: async () => ({}),
        publishExit: async (active: { runtimeSessionId: string; lossReason: string | null }) => {
          settledSessions.push({ runtimeSessionId: active.runtimeSessionId, lossReason: active.lossReason });
          settled = true;
          context.processes.delete(active.runtimeSessionId);
        },
      };
    await adoptRuntimes(context as never);
    assert.deepEqual(settledSessions, [{ runtimeSessionId, lossReason: null }]);
    assert.equal(settled, true);
    assert.equal(context.processes.size, 0);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("adoption reports completed restores independently of a pending or failed sibling", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-adoption-progress-"));
  const pending = Promise.withResolvers<void>(),
    secondStarted = Promise.withResolvers<void>();
  let context: RuntimeSpawnerContext | null = null;
  try {
    const sessions = ["a", "b", "c"].map((id) => liveSession(`runtime_${id.repeat(24)}`));
    const progress: number[] = [];
    const dispatchIds = sessions.map((_, index) => `dispatch_${String(index).repeat(24)}`);
    for (const [index, session] of sessions.entries()) {
      openMissingProcessStream(rootDir, dispatchIds[index]!, session.runtimeSessionId, `op-${index}`);
      appendRuntimeWorkerRecord(rootDir, dispatchIds[index]!, { kind: "process_started", pid: process.pid });
    }
    const lifecycleEntries = sessions.map((session, index) => ({
      runtimeSessionId: session.runtimeSessionId,
      dispatchId: dispatchIds[index]!,
      instanceId: "instance-1",
      owner: "local",
      process: "alive" as const,
    }));
    context = {
      input: {
        rootDir,
        now: () => "2026-09-13T00:01:00.000Z",
        runtimeInstances: () => [{ instanceId: "instance-1" }],
        schedule: async (work: () => Promise<void> | void) => {
          await work();
        },
      },
      requiredRuntimeProjection: () => ({
        readRuntimeSession(id: string) {
          return (
            this.readRuntimeSessions().find(
              (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
            ) ?? null
          );
        },
        readDispatchLifecycle: async (query) => {
          if (query.by === "active") return lifecycleReadFor(lifecycleEntries)(query);
          const dispatchIndex = query.by === "dispatch" ? dispatchIds.indexOf(query.dispatchIds[0]!) : -1;
          if (dispatchIndex === 1) {
            secondStarted.resolve();
            await pending.promise;
          }
          if (dispatchIndex === 2) throw new Error("settlement stalled");
          return lifecycleReadFor(lifecycleEntries)(query);
        },
        readRuntimeSessions: () => sessions,
        readRuntimeDispatch: (id: string) => ({
          source: "local",
          payload: {
            dispatchId: `dispatch_${String(sessions.findIndex((s) => s.runtimeSessionId === id)).repeat(24)}`,
          },
        }),
      }),
      processes: new Map(),
      exiting: new Set<string>(),
      publishRuntimeEvent: async () => ({}),
    } as unknown as RuntimeSpawnerContext;
    const adopting = adoptRuntimes(context, (completed) => progress.push(completed));
    await secondStarted.promise;
    pending.resolve();
    assert.deepEqual(
      (await adopting).map((r) => r.outcome),
      ["ready", "ready", "failed"],
    );
    assert.deepEqual(progress, [1, 2]);
  } finally {
    pending.resolve();
    if (context) closeRuntimes(context);
    removeTempRepository(rootDir);
  }
});

test("runtime cancel settles a missing-process stream only after its canonical group is proven stopped", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-cancel-missing-process-"));
  try {
    const dispatchId = "dispatch_eeeeeeeeeeeeeeeeeeeeeeee",
      runtimeSessionId = "runtime_eeeeeeeeeeeeeeeeeeeeeeee";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-cancel-missing-process");
    const published: Array<{
        readonly type: string;
        readonly payload: Record<string, unknown>;
        readonly resultBody?: string;
        readonly binding: unknown;
      }> = [],
      context = {
        input: { rootDir, repoId: "cancel-missing-process", now: () => "2026-11-11T00:00:00.000Z" },
        requiredRuntimeProjection: () => ({
          readRuntimeSession: () => liveSession(runtimeSessionId),
          readDispatchLifecycle: dispatchLifecycleReadOf(() => [
            lifecycleEvent("R", runtimeSessionId, { dispatchId, instanceId: "instance-1", source: "local" }),
          ]),
          readRuntimeSessions: () => [liveSession(runtimeSessionId)],
          readRuntimeDispatch: () => ({ actor: binding.actor, source: "local", payload: { dispatchId } }),
          readRuntimeSessionEvents: () => [
            {
              type: "runtime_session_liveness_changed",
              source: "local",
              payload: { processGroupPid: 2_147_483_646 },
            },
          ],
          readRuntimeSessionEventsByType: () => [
            {
              type: "runtime_session_liveness_changed",
              source: "local",
              payload: { processGroupPid: 2_147_483_646 },
            },
          ],
        }),
        processes: new Map(),
        exiting: new Set<string>(),
        publishRuntimeEvent: async (
          type: string,
          payload: Record<string, unknown>,
          _opId: string,
          eventBinding: unknown,
          resultBody?: string,
        ) => {
          published.push({ type, payload, resultBody, binding: eventBinding });
          return {};
        },
        controlReceipt: (_opId: string, _runtimeSessionId: string, detail: string) => ({ detail }),
      };
    const receipt = await cancelRuntime(
      context as never,
      { runtimeSessionId },
      { actor: binding.actor, source: { kind: "node", nodeId: "edge-a" } },
    );
    assert.equal(
      published.find(({ type }) => type === "runtime_session_outcome_observed")?.resultBody,
      "Runtime session cancelled after its worker process was no longer available.",
    );
    assert.equal(receipt.detail, "cancelled");
    assert.deepEqual(
      published.find(({ type }) => type === "runtime_session_cancelled")?.binding,
      { actor: binding.actor, source: "local" },
      "owner cancellation must keep the admitted source even when the fresh owner arrived through another node",
    );
    assert.deepEqual(
      published.map(({ type, payload }) => [type, payload]),
      [
        ["runtime_session_exited", { runtimeSessionId, dispatchId }],
        ["runtime_session_cancelled", { runtimeSessionId }],
        [
          "runtime_session_outcome_observed",
          {
            runtimeSessionId,
            outcome: "cancelled",
            exitCode: null,
            resultRef: `artifact:runtime-result/sha256/${createHash("sha256").update("Runtime session cancelled after its worker process was no longer available.").digest("hex")}`,
            result: {
              sha256: createHash("sha256")
                .update("Runtime session cancelled after its worker process was no longer available.")
                .digest("hex"),
              size: Buffer.byteLength("Runtime session cancelled after its worker process was no longer available."),
              mediaType: "text/plain; charset=utf-8",
            },
            reasonCode: "runtime_process_missing",
            dispatchId,
          },
        ],
      ],
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime cancel leaves a missing-process task dispatch live when stop proof is unaccepted", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-cancel-unproven-task-process-"));
  try {
    const dispatchId = "dispatch_cccccccccccccccccccccccc",
      runtimeSessionId = "runtime_dddddddddddddddddddddddd",
      published: string[] = [],
      terminals: unknown[] = [];
    let leaseHeld = true;
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "unproven-task-cancel", {
      taskId: "task-cancel-unproven",
      executionId: "execution-cancel-unproven",
    });
    const context = {
      input: {
        rootDir,
        repoId: "cancel-unproven-task-process",
        now: () => "2026-11-02T00:00:00.000Z",
        onAttemptTerminal: async (terminal: unknown) => {
          terminals.push(terminal);
          leaseHeld = false;
          assert.fail("the settlement writer must not run before lifecycle accepts stop proof");
        },
      },
      requiredRuntimeProjection: () => ({
        readRuntimeSession: () => liveSession(runtimeSessionId),
        readDispatchLifecycle: dispatchLifecycleReadOf(() => [
          lifecycleEvent("R", runtimeSessionId, { dispatchId, instanceId: "instance-1", source: "local" }),
        ]),
        readRuntimeSessions: () => [liveSession(runtimeSessionId)],
        readRuntimeDispatch: () => ({ actor: binding.actor, source: "local", payload: { dispatchId } }),
        readRuntimeSessionEvents: () => [
          { type: "runtime_session_liveness_changed", source: "local", payload: { processGroupPid: 2_147_483_646 } },
        ],
        readRuntimeSessionEventsByType: () => [
          { type: "runtime_session_liveness_changed", source: "local", payload: { processGroupPid: 2_147_483_646 } },
        ],
      }),
      processes: new Map(),
      exiting: new Set<string>(),
      publishRuntimeEvent: async (type: string) => {
        published.push(type);
        if (type === "runtime_session_exited")
          throw Object.assign(new Error("lifecycle rejected stop proof"), {
            code: "runtime_transition_rejected",
          });
        return {};
      },
      controlReceipt: (_opId: string, _runtimeSessionId: string, detail: string) => ({ detail }),
    };

    await assert.rejects(
      cancelRuntime(
        context as never,
        { runtimeSessionId },
        { actor: binding.actor, source: { kind: "node", nodeId: "edge-a" } },
      ),
      { code: "runtime_transition_rejected" },
    );
    assert.equal(terminals.length, 0, "an unaccepted stop proof must not reach the settlement writer");
    assert.equal(leaseHeld, true, "a rejected stop proof keeps the task lease held");
    assert.deepEqual(
      published,
      ["runtime_session_exited"],
      "stop proof is published before the release guard; the refused lease still suppresses the outcome",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

for (const scenario of [
  "live",
  "unknown",
  "EPERM",
  "different-dispatch",
  "different-source",
  "different-person",
] as const) {
  test(`runtime cancel refuses a missing-process stream with ${scenario} group evidence`, async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-stream-group-proof-")),
      runtimeSessionId = "runtime_161616161616161616161616",
      dispatchId = "dispatch_161616161616161616161616",
      published: string[] = [],
      reclaimed: string[] = [],
      probes: Array<[number, unknown]> = [];
    let processGroupPid = 2_147_483_645;
    t.after(() => removeTempRepository(rootDir));
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "stream-group-proof");
    if (scenario === "live") {
      // A detached worker owns a real process group, but its stream lost process_started.
      // The IPC listener keeps it alive without a timer; ready is the launch boundary.
      const worker = spawn(process.execPath, ["-e", 'process.on("message", () => {}); process.send("ready");'], {
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      t.after(async () => {
        const exited = once(worker, "exit");
        worker.kill();
        await exited;
      });
      await once(worker, "message");
      processGroupPid = worker.pid!;
      assert.equal(process.kill(processGroupPid, 0), true);
    } else {
      t.mock.method(process, "kill", (pid: number, signal: unknown) => {
        probes.push([pid, signal]);
        throw Object.assign(new Error(scenario === "EPERM" ? "denied" : "stopped"), {
          code: scenario === "EPERM" ? "EPERM" : "ESRCH",
        });
      });
    }
    const context = {
      input: {
        rootDir,
        repoId: "stream-group-proof",
        reclaimRuntimeTempDirectory: () => reclaimed.push(runtimeSessionId),
        remote: {
          async readRuntimeSession(id: string) {
            return (
              (await this.readRuntimeSessions()).find(
                (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
              ) ?? null
            );
          },
          readDispatchLifecycle: dispatchLifecycleReadOf(() => [
            lifecycleEvent("R", runtimeSessionId, { dispatchId, instanceId: "instance-1", source: "local" }),
          ]),
          readRuntimeSessions: async () => [liveSession(runtimeSessionId)],
          readRuntimeDispatch: async () => ({
            actor: scenario === "different-person" ? { principal: { personId: "other" } } : binding.actor,
            source: scenario === "different-source" ? { kind: "node", nodeId: "other" } : "local",
            payload: { dispatchId: scenario === "different-dispatch" ? "dispatch_other" : dispatchId },
            instanceId: "instance-1",
            processGroupPid: scenario === "unknown" ? null : processGroupPid,
          }),
        },
      },
      processes: new Map(),
      exiting: new Set<string>(),
      publishRuntimeEvent: async (type: string) => published.push(type),
      controlReceipt: () => ({ detail: "cancelled" }),
    };
    await assert.rejects(
      cancelRuntime(context as never, { runtimeSessionId }, binding),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime_process_group_unproven",
    );
    assert.deepEqual(published, [], "no cancelled, exited or terminal outcome may become durable");
    assert.deepEqual(reclaimed, [], "the missing record cannot authorize reclaiming the worker workspace");
    assert.equal(readDispatchStream(rootDir, dispatchId)!.records.length, 0);
    if (scenario === "live") assert.equal(process.kill(processGroupPid, 0), true, "the live worker stays protected");
    else
      assert.deepEqual(
        probes,
        scenario === "EPERM" ? [[-processGroupPid, 0]] : [],
        "only an identified owner group may be probed, without a termination signal",
      );
  });
}

test("runtime cancel closes an exited session whose dispatch stream is missing", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-cancel-exited-missing-stream-"));
  try {
    const runtimeSessionId = "runtime_exited_missing_stream",
      dispatchId = "dispatch_exited_missing_stream",
      published: string[] = [],
      context = {
        input: {
          rootDir,
          repoId: "cancel-exited-missing-stream",
          runtimeNode: { nodeId: "edge-a" },
          remote: {
            async readRuntimeSession(id: string) {
              return (
                (await this.readRuntimeSessions()).find(
                  (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
                ) ?? null
              );
            },
            readDispatchLifecycle: lifecycleReadFor([
              { runtimeSessionId, dispatchId, instanceId: "instance-1", owner: "node:edge-a", process: "unknown" },
            ]),
            readRuntimeSessions: async () => [{ ...liveSession(runtimeSessionId), liveness: "exited" }],
            readRuntimeDispatch: async () => ({
              actor: binding.actor,
              source: { kind: "node" as const, nodeId: "edge-a" },
              payload: { dispatchId },
              instanceId: "instance-exited-missing-stream",
              processGroupPid: 2_147_483_647,
            }),
          },
        },
        processes: new Map(),
        exiting: new Set<string>(),
        publishRuntimeEvent: async (type: string) => {
          published.push(type);
          return {};
        },
        controlReceipt: (_opId: string, _runtimeSessionId: string, detail: string) => ({ detail }),
      };
    const receipt = await cancelRuntime(
      context as never,
      { runtimeSessionId },
      { actor: binding.actor, source: { kind: "node", nodeId: "edge-a" } },
    );
    assert.equal(receipt.detail, "cancelled");
    assert.deepEqual(published, [
      "runtime_session_exited",
      "runtime_session_cancelled",
      "runtime_session_outcome_observed",
    ]);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime cancel settles a live remote session when the owner stream is gone", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-cancel-ghost-owner-"));
  try {
    const runtimeSessionId = "runtime_121212121212121212121212",
      dispatchId = "dispatch_121212121212121212121212",
      instanceId = "instance-ghost-owner",
      edgeBinding = {
        actor: binding.actor,
        source: { kind: "node" as const, nodeId: "edge-a" },
      },
      owner = {
        actor: edgeBinding.actor,
        source: edgeBinding.source,
        payload: { dispatchId },
        instanceId,
        processGroupPid: 2_147_483_646,
      },
      published: string[] = [],
      reclaimed: Array<[string, string]> = [],
      context = {
        input: {
          rootDir,
          repoId: "cancel-ghost-owner",
          runtimeNode: { nodeId: "edge-a" },
          runtimeInstances: () => [{ instanceId }],
          reclaimRuntimeTempDirectory: (ownerInstanceId: string, ownerRuntimeSessionId: string) => {
            reclaimed.push([ownerInstanceId, ownerRuntimeSessionId]);
            return null;
          },
          remote: {
            async readRuntimeSession(id: string) {
              return (
                (await this.readRuntimeSessions()).find(
                  (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
                ) ?? null
              );
            },
            readDispatchLifecycle: lifecycleReadFor([
              {
                runtimeSessionId,
                dispatchId,
                instanceId,
                owner: "node:edge-a",
                process: "unknown",
              },
            ]),
            readRuntimeSessions: async () => [liveSession(runtimeSessionId)],
            readRuntimeDispatch: async () => owner,
          },
        },
        processes: new Map(),
        exiting: new Set<string>(),
        runtimeSpawnError,
        publishRuntimeEvent: async (type: string) => {
          published.push(type);
          return {};
        },
        controlReceipt: (_opId: string, _runtimeSessionId: string, detail: string) => ({ detail }),
      };
    const receipt = await cancelRuntime(context as never, { runtimeSessionId }, edgeBinding);
    assert.equal(receipt.detail, "cancelled");
    assert.deepEqual(reclaimed, [[instanceId, runtimeSessionId]]);
    assert.deepEqual(published, [
      "runtime_session_exited",
      "runtime_session_cancelled",
      "runtime_session_outcome_observed",
    ]);
  } finally {
    removeTempRepository(rootDir);
  }
});

test("Issue #4788: adoptRuntimes recovers retired-instance orphans whose missing-stream PID is proven stopped, and preserves live or unproven processes", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-adopt-retired-missing-stream-"));
  t.after(() => removeTempRepository(rootDir));
  const deadDispatchId = "dispatch_478800000000000000000001",
    deadSessionId = "runtime_478800000000000000000001",
    liveDispatchId = "dispatch_478800000000000000000002",
    liveSessionId = "runtime_478800000000000000000002",
    unprovenDispatchId = "dispatch_478800000000000000000003",
    unprovenSessionId = "runtime_478800000000000000000003",
    edgeBinding = { actor: binding.actor, source: { kind: "node" as const, nodeId: "edge-a" } };
  const liveChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  t.after(() => {
    try {
      if (liveChild.pid) process.kill(-liveChild.pid, "SIGKILL");
    } catch {
      liveChild.kill("SIGKILL");
    }
  });
  const published: Array<{ readonly type: string; readonly runtimeSessionId: string }> = [],
    deactivated: string[] = [];
  const owners = new Map<
    string,
    {
      readonly actor: typeof binding.actor;
      readonly source: typeof edgeBinding.source;
      readonly payload: { readonly dispatchId: string };
      readonly instanceId: string;
      readonly processGroupPid: number | null;
    }
  >([
    [
      deadSessionId,
      {
        actor: edgeBinding.actor,
        source: edgeBinding.source,
        payload: { dispatchId: deadDispatchId },
        instanceId: "retired-instance",
        processGroupPid: 2_147_483_646,
      },
    ],
    [
      liveSessionId,
      {
        actor: edgeBinding.actor,
        source: edgeBinding.source,
        payload: { dispatchId: liveDispatchId },
        instanceId: "retired-instance",
        processGroupPid: liveChild.pid ?? null,
      },
    ],
    [
      unprovenSessionId,
      {
        actor: edgeBinding.actor,
        source: edgeBinding.source,
        payload: { dispatchId: unprovenDispatchId },
        instanceId: "retired-instance",
        processGroupPid: null,
      },
    ],
  ]);
  const sessions = [liveSession(deadSessionId), liveSession(liveSessionId), liveSession(unprovenSessionId)];
  const context = {
    input: {
      rootDir,
      repoId: "adopt-retired-missing-stream",
      runtimeNode: { nodeId: "edge-a" },
      now: () => "2026-11-23T08:00:00.000Z",
      // Instance "retired-instance" is deliberately absent from current runtimeInstances().
      runtimeInstances: () => [],
      remote: {
        readRuntimeSession: async (id: string) => sessions.find((s) => s.runtimeSessionId === id) ?? null,
        readRuntimeSessions: async () => sessions,
        readRuntimeDispatch: async (id: string) => owners.get(id) ?? null,
        readDispatchLifecycle: lifecycleReadFor([
          {
            runtimeSessionId: deadSessionId,
            dispatchId: deadDispatchId,
            instanceId: "retired-instance",
            owner: "node:edge-a",
            process: "alive",
          },
          {
            runtimeSessionId: liveSessionId,
            dispatchId: liveDispatchId,
            instanceId: "retired-instance",
            owner: "node:edge-a",
            process: "alive",
          },
          {
            runtimeSessionId: unprovenSessionId,
            dispatchId: unprovenDispatchId,
            instanceId: "retired-instance",
            owner: "node:edge-a",
            process: "alive",
          },
        ]),
      },
    },
    processes: new Map(),
    exiting: new Set<string>(),
    dispatchState: {
      activate: () => undefined,
      deactivate: (id: string) => deactivated.push(id),
    },
    runtimeSpawnError,
    publishRuntimeEvent: async (type: string, payload: { readonly runtimeSessionId: string }) => {
      published.push({ type, runtimeSessionId: payload.runtimeSessionId });
      return {};
    },
  };
  const results = await adoptRuntimes(context as never);
  const byId = new Map(results.map((r) => [r.runtimeSessionId, r]));
  if (process.platform !== "win32") {
    assert.equal(byId.get(deadSessionId)?.outcome, "settled", "dead PID on retired instance must settle");
    assert.deepEqual(
      published.filter((e) => e.runtimeSessionId === deadSessionId).map((e) => e.type),
      ["runtime_session_exited", "runtime_session_outcome_observed"],
    );
    assert.ok(deactivated.includes(deadSessionId));
  }
  assert.equal(byId.get(liveSessionId)?.outcome, "failed", "live OS process group must never be settled");
  assert.equal((byId.get(liveSessionId)?.error as { code?: string }).code, "runtime_recovery_missing_dispatch");
  assert.equal(byId.get(unprovenSessionId)?.outcome, "failed", "null PID without stopProof must fail closed");
  assert.equal((byId.get(unprovenSessionId)?.error as { code?: string }).code, "runtime_recovery_missing_dispatch");
  assert.deepEqual(
    published.filter((e) => e.runtimeSessionId !== deadSessionId),
    [],
    "live and unproven sessions must publish zero exit/outcome events",
  );
});

test("runtime cancel refuses to settle an owner session when its process group is unproven", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-cancel-unproven-owner-"));
  try {
    const runtimeSessionId = "runtime_131313131313131313131313",
      edgeBinding = { actor: binding.actor, source: { kind: "node" as const, nodeId: "edge-a" } },
      context = {
        input: {
          rootDir,
          repoId: "cancel-unproven-owner",
          runtimeNode: { nodeId: "edge-a" },
          remote: {
            async readRuntimeSession(id: string) {
              return (
                (await this.readRuntimeSessions()).find(
                  (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
                ) ?? null
              );
            },
            readDispatchLifecycle: lifecycleReadFor([
              {
                runtimeSessionId,
                dispatchId: "dispatch_131313131313131313131313",
                instanceId: "instance-unproven-owner",
                owner: "node:edge-a",
                process: "unknown",
              },
            ]),
            readRuntimeSessions: async () => [{ ...liveSession(runtimeSessionId), liveness: "unknown" }],
            readRuntimeDispatch: async () => ({
              actor: edgeBinding.actor,
              source: edgeBinding.source,
              dispatchId: "dispatch_131313131313131313131313",
              instanceId: "instance-unproven-owner",
              processGroupPid: null,
            }),
          },
        },
        processes: new Map(),
        exiting: new Set<string>(),
        publishRuntimeEvent: async () => assert.fail("unproven owner process group must not settle"),
        controlReceipt: () => ({ detail: "cancelled" }),
      };
    await assert.rejects(
      cancelRuntime(context as never, { runtimeSessionId }, edgeBinding),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime_process_group_unproven",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime cancel cannot settle a remote owner's runtime from another node", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-cancel-foreign-owner-"));
  try {
    const runtimeSessionId = "runtime_141414141414141414141414",
      foreignBinding = { actor: binding.actor, source: { kind: "node" as const, nodeId: "edge-b" } },
      context = {
        input: {
          rootDir,
          repoId: "cancel-foreign-owner",
          runtimeNode: { nodeId: "edge-b" },
          remote: {
            async readRuntimeSession(id: string) {
              return (
                (await this.readRuntimeSessions()).find(
                  (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
                ) ?? null
              );
            },
            readDispatchLifecycle: emptyDispatchLifecycleRead,
            readRuntimeSessions: async () => [liveSession(runtimeSessionId)],
            readRuntimeDispatch: async () => ({
              actor: binding.actor,
              source: { kind: "node" as const, nodeId: "edge-a" },
              dispatchId: "dispatch_141414141414141414141414",
              instanceId: "instance-foreign-owner",
              processGroupPid: 2_147_483_646,
            }),
          },
        },
        processes: new Map(),
        exiting: new Set<string>(),
        publishRuntimeEvent: async () => assert.fail("another node cannot settle the owner runtime"),
      };
    await assert.rejects(
      cancelRuntime(context as never, { runtimeSessionId }, foreignBinding),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "execution_scope_mismatch",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime cancel on a non-owner converges after the owner publishes a terminal outcome", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-cancel-terminal-remote-owner-"));
  try {
    const runtimeSessionId = "runtime_151515151515151515151515",
      foreignBinding = { actor: binding.actor, source: { kind: "node" as const, nodeId: "edge-b" } },
      published: string[] = [],
      context = {
        input: {
          rootDir,
          repoId: "cancel-terminal-remote-owner",
          runtimeNode: { nodeId: "edge-b" },
          remote: {
            readRuntimeSession: async (id: string) => {
              assert.equal(id, runtimeSessionId);
              return { ...liveSession(runtimeSessionId), liveness: "exited", outcome: "succeeded" };
            },
            readDispatchLifecycle: emptyDispatchLifecycleRead,
            readRuntimeSessions: async () => assert.fail("cancel must point-read the requested runtime"),
            readRuntimeDispatch: async () => ({
              actor: binding.actor,
              source: { kind: "node" as const, nodeId: "edge-a" },
              payload: { dispatchId: "dispatch_151515151515151515151515" },
              instanceId: "instance-terminal-owner",
              processGroupPid: 2_147_483_646,
            }),
          },
        },
        processes: new Map(),
        exiting: new Set<string>(),
        publishRuntimeEvent: async (type: string) => {
          published.push(type);
          return {};
        },
        controlReceipt: (_opId: string, _runtimeSessionId: string, detail: string) => ({ detail }),
      };
    const receipt = await cancelRuntime(context as never, { runtimeSessionId }, foreignBinding);
    assert.equal(receipt.detail, "already-exited");
    assert.deepEqual(published, [], "a non-owner must observe terminal state without writing owner events");
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime steer records the requesting actor and prompt without settling the dispatch", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-steer-"));
  try {
    const dispatchId = "dispatch_ffffffffffffffffffffffff",
      runtimeSessionId = "runtime_ffffffffffffffffffffffff";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-steer");
    const active = {
        dispatchId,
        runtimeSessionId,
        kindId: "codex",
        providerSessionId: "provider-thread",
        process: { pid: process.pid },
      },
      context = {
        input: {
          rootDir,
          remote: { readDispatchLifecycle: lifecycleReadFor([{ dispatchId, runtimeSessionId, process: "alive" }]) },
          repoId: "steer-test",
          now: () => "2026-09-13T00:01:00.000Z",
        },
        processes: new Map([[runtimeSessionId, active]]),
      };
    const receipt = await steerRuntime(
      context as never,
      { dispatchId, prompt: "Stop exploring; fix the parser." },
      binding,
    );
    assert.equal(receipt.outcome, "applied");
    const records = readDispatchStream(rootDir, dispatchId)!.records;
    assert.deepEqual(
      records.filter((record) => record.kind === "steer_requested").map((record) => [record.actor, record.prompt]),
      [[binding.actor, "Stop exploring; fix the parser."]],
    );
    assert.equal(
      records.some((record) => record.kind === "process_exit"),
      false,
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("a successful steer receipt survives the GUI write exit instead of reporting ok must be false", async () => {
  // The reported defect: the prompt reached the dispatch stream, but the CLI answered
  // `invalid_result: field=ok; actual=true; must be false`. The steer receipt was passed through
  // ledger acceptance even though steer never writes the ledger, so `applied` became
  // `indeterminate` while `ok` stayed true — a shape the GUI receipt exit has to reject.
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-steer-gui-receipt-"));
  try {
    const dispatchId = "dispatch_bbbbbbbbbbbbbbbbbbbbbbbb",
      runtimeSessionId = "runtime_bbbbbbbbbbbbbbbbbbbbbbbb";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-steer-gui-receipt");
    const context = {
        input: {
          rootDir,
          remote: { readDispatchLifecycle: lifecycleReadFor([{ dispatchId, runtimeSessionId, process: "alive" }]) },
          repoId: "steer-gui-receipt",
          now: () => "2026-09-13T00:01:00.000Z",
        },
        processes: new Map([
          [
            runtimeSessionId,
            {
              dispatchId,
              runtimeSessionId,
              kindId: "codex",
              providerSessionId: "provider-thread",
              process: { pid: process.pid },
            },
          ],
        ]),
      },
      receipt = await steerRuntime(context as never, { dispatchId, prompt: "Also cover the timeout." }, binding),
      // `repo.agentRuntime.steer` answers through its own RPC branch: the receipt goes straight to
      // parseDaemonActionResult, with no makeDaemonCommandReceipt to recompute `ok`. That is why
      // the reported failure shows actual=true — the acceptance step had already turned the outcome
      // indeterminate while `ok` stayed true. A store without a command outcome is production's
      // state: a steer appends to the dispatch stream and never to the ledger.
      wire = attachReceiptAcceptance(
        receipt as never,
        { readCommandOutcome: () => null } as never,
        { readCut: () => ({ watermark: 0 }) } as never,
      ) as unknown as Record<string, unknown>;
    assert.equal(wire.ok, true, JSON.stringify(wire));
    assert.equal(wire.outcome, "applied", JSON.stringify(wire));
    assert.deepEqual(validateDaemonGuiCommandReceipt(wire), [], JSON.stringify(wire));
    assert.equal(
      readDispatchStream(rootDir, dispatchId)!.records.some((record) => record.kind === "steer_requested"),
      true,
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime steer applies to an ACP kind through the dispatch stream, adopted process included", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-steer-acp-"));
  try {
    const dispatchId = "dispatch_0123456789abcdef01234567",
      runtimeSessionId = "runtime_0123456789abcdef01234567";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-steer-acp");
    // An adopted process has no in-memory control handle; the dispatch stream is the channel.
    const active = {
        dispatchId,
        runtimeSessionId,
        kindId: "codex-acp",
        providerSessionId: "provider-session",
        process: { pid: process.pid },
      },
      context = {
        input: {
          rootDir,
          remote: { readDispatchLifecycle: lifecycleReadFor([{ dispatchId, runtimeSessionId, process: "alive" }]) },
          repoId: "steer-acp-test",
          now: () => "2026-09-13T00:01:00.000Z",
        },
        processes: new Map([[runtimeSessionId, active]]),
      };
    const receipt = await steerRuntime(
      context as never,
      { runtimeSessionId, prompt: "Focus on the failing test." },
      binding,
    );
    assert.equal(receipt.outcome, "applied");
    assert.equal(receipt.runtimeSessionId, runtimeSessionId);
    assert.deepEqual(
      readDispatchStream(rootDir, dispatchId)!
        .records.filter((record) => record.kind === "steer_requested")
        .map((record) => record.prompt),
      ["Focus on the failing test."],
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime steer still refuses before the provider established a session", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-steer-unbound-"));
  try {
    const dispatchId = "dispatch_111111111111111111111111",
      runtimeSessionId = "runtime_111111111111111111111111";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-steer-unbound");
    const context = {
      input: {
        rootDir,
        remote: { readDispatchLifecycle: lifecycleReadFor([{ dispatchId, runtimeSessionId, process: "alive" }]) },
        repoId: "steer-unbound-test",
        now: () => "2026-09-13T00:01:00.000Z",
      },
      processes: new Map([
        [
          runtimeSessionId,
          {
            dispatchId,
            runtimeSessionId,
            kindId: "codex-acp",
            providerSessionId: null,
            process: { pid: process.pid },
          },
        ],
      ]),
    };
    await assert.rejects(
      steerRuntime(context as never, { runtimeSessionId, prompt: "Continue" }, binding),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime_steer_unavailable",
    );
    assert.equal(
      readDispatchStream(rootDir, dispatchId)!.records.some((record) => record.kind === "steer_requested"),
      false,
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime steer rejects a provider without a declared steer strategy", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-steer-unsupported-"));
  try {
    const dispatchId = "dispatch_eeeeeeeeeeeeeeeeeeeeeeee",
      runtimeSessionId = "runtime_eeeeeeeeeeeeeeeeeeeeeeee";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-steer-unsupported");
    const context = {
      input: {
        rootDir,
        remote: {
          readDispatchLifecycle: lifecycleReadFor([{ dispatchId, runtimeSessionId, kindId: "agy", process: "alive" }]),
        },
        repoId: "steer-test",
        now: () => "2026-09-13T00:01:00.000Z",
      },
      processes: new Map([
        [
          runtimeSessionId,
          {
            dispatchId,
            runtimeSessionId,
            kindId: "agy",
            providerSessionId: "provider-session",
            process: { pid: process.pid },
          },
        ],
      ]),
    };
    await assert.rejects(
      steerRuntime(context as never, { runtimeSessionId, prompt: "Continue" }, binding),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime_steer_unsupported",
    );
    assert.equal(
      readDispatchStream(rootDir, dispatchId)!.records.some((record) => record.kind === "steer_requested"),
      false,
      "a rejected steer must not write a command record",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

test("runtime steer refuses a dispatch whose worker host is already gone", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-steer-dead-host-"));
  try {
    const dispatchId = "dispatch_dddddddddddddddddddddddd",
      runtimeSessionId = "runtime_dddddddddddddddddddddddd";
    openMissingProcessStream(rootDir, dispatchId, runtimeSessionId, "dispatch-op-steer-dead-host");
    const context = {
      input: {
        rootDir,
        remote: { readDispatchLifecycle: lifecycleReadFor([{ dispatchId, runtimeSessionId, process: "unknown" }]) },
        repoId: "steer-dead-host-test",
        now: () => "2026-09-13T00:01:00.000Z",
      },
      processes: new Map([
        [
          runtimeSessionId,
          {
            dispatchId,
            runtimeSessionId,
            kindId: "codex-acp",
            providerSessionId: "provider-session",
            // A pid that cannot exist: the request would land in a stream nobody follows, so the
            // command must be refused rather than reported as applied.
            process: { pid: 2_147_483_646 },
          },
        ],
      ]),
    };
    await assert.rejects(
      steerRuntime(context as never, { runtimeSessionId, prompt: "Continue" }, binding),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "runtime_steer_unavailable",
    );
    assert.equal(
      readDispatchStream(rootDir, dispatchId)!.records.some((record) => record.kind === "steer_requested"),
      false,
      "a refused steer must not leave a command record behind",
    );
  } finally {
    removeTempRepository(rootDir);
  }
});

function openMissingProcessStream(
  rootDir: string,
  dispatchId: string,
  runtimeSessionId: string,
  dispatchOpId: string,
  task: { readonly taskId: string; readonly executionId: string } | null = null,
) {
  openDispatchStream(rootDir, {
    dispatchId,
    taskId: task?.taskId ?? null,
    executionId: task?.executionId ?? null,
    runtimeSessionId,
    instanceId: "instance-1",
    startedAt: "2026-09-13T00:00:00.000Z",
    dispatchOpId,
    kindId: "codex",
    permissionMode: null,
    binding,
    cwd: rootDir,
    prompt: "missing process",
    model: "gpt-5.6-sol",
    reasoningEffort: null,
    fast: false,
  });
}

function liveSession(runtimeSessionId: string) {
  return { runtimeSessionId, instanceId: "instance-1", providerSessionId: null, liveness: "live", outcome: null };
}
