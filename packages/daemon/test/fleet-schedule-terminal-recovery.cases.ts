import { waitForDurableValue } from "../../../tools/fixtures/event-arrival.ts";
import assert from "node:assert/strict";
import { makeTaskEventReader } from "@harness-anything/storage";

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
type CaseFn = (t: TestContext) => void | Promise<void>;
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { appendRuntimeWorkerRecord, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { withEdgeReadModel } from "../src/daemon-host/fleet-edge-task-read.ts";
import { readScheduleRuns } from "@harness-anything/application/internal/queries/schedule-runs-read.ts";
import { readEdgeViewBlob } from "../src/daemon-host/runtime-result-read.ts";
import { locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { fleetFixture, localAuthFixture } from "./fleet-runtime-recovery.fixtures.ts";
import { definition, initHarnessRepo, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";

export const loop_1_items = [false, true];
type Loop1Item = (typeof loop_1_items)[number];
export const loop_1_case_1 = (restart: Loop1Item): CaseFn => {
  return async (t) => {
    const installation = {
      installationId: definition.installationId,
      kindId: definition.kindId,
      executablePath: process.execPath,
      version: "fixture",
      observedAt: "2026-09-12T00:00:00.000Z",
    };
    const fixture = await fleetFixture(t, ["agents", "schedules"], [installation], "remote-center");
    t.after(() => fixture.close());
    const instance = await fixture.host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        kind: "runtime-instance-create",
        instanceId: definition.instanceId,
        name: "Schedule test",
        kindId: definition.kindId,
        installationId: definition.installationId,
        providerId: definition.providerId,
        models: [definition.model],
        authMode: "subscription",
      },
      localAuthFixture(),
    );
    assert.equal(instance.outcome, "applied", JSON.stringify(instance));
    const packageSource = path.join(fixture.repo, "source/schedule-agent");
    mkdirSync(packageSource, { recursive: true });
    writeFileSync(
      path.join(packageSource, "agent.json"),
      JSON.stringify({
        schema: "agent-declaration/v1",
        id: "recovery-agent",
        name: "Recovery Agent",
        instructions: "Check state.",
        runtimes: [{ type: "codex" }],
        role: "worker",
      }),
    );
    const installed = await fixture.host.run(
      fixture.subject.repoId,
      { kind: "agent-install", packageSource, expectedVersion: 0, idempotencyKey: "recovery-agent" },
      localAuthFixture(),
    );
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    const scheduleId = "recovery-schedule";
    const subject = { nodeId: fixture.subject.nodeId, repoId: fixture.subject.repoId };
    const outcomeArrived = Promise.withResolvers<void>(),
      releaseOutcome = Promise.withResolvers<void>();
    t.after(() => releaseOutcome.resolve());
    const startCenter = (port?: number) =>
      fixture.hold(
        listenFleetTls({
          host: {
            ...fixture.host,
            runtimeIngress: async (...args) => {
              if (args[1].kind === "event" && args[1].type === "runtime_session_outcome_observed") {
                outcomeArrived.resolve();
                await releaseOutcome.promise;
              }
              return fixture.host.runtimeIngress(...args);
            },
          },
          stateRoot: fixture.stateRoot,
          ...fixture.writerOptions,
          key: fixture.key,
          cert: fixture.cert,
          port,
          replicaDiskQuotaBytes: 64 * 1024 * 1024,
          authenticate: (nodeId, credential) =>
            [subject.nodeId, "node-two"].includes(nodeId) && credential === "machine-secret",
          nodeOwner: fixture.owners.nodeOwner,
          verifyHuman: fixture.owners.verifyHuman,
          onError: ({ error }) => t.diagnostic(`center publication: ${String(error)}`),
        }),
      );
    const center = await startCenter();
    const workspaceRoot = path.join(fixture.root, "schedule-edge");
    initHarnessRepo(workspaceRoot, "fleet");
    const reportBody = "完整 schedule result\n".repeat(6000) + "HARNESS-OUTCOME: succeeded";
    let terminal: (() => void) | undefined;
    const createRuntime = () =>
      openFleetEdgeRuntime({
        readBinding: () => fixture.owners.binding(subject.nodeId),
        readAccessToken: fixture.owners.readAccessToken(subject.nodeId),
        controlBinding: () => fixture.owners.binding(subject.nodeId),
        resolveLocation: () => ({
          host: "127.0.0.1",
          port: center.port,
          caPath: fixture.certFile,
          servername: "localhost",
          nodeId: subject.nodeId,
          credential: "machine-secret",
          repoId: subject.repoId,
          viewRoot: path.join(fixture.root, "schedule-view"),
          quotaBytes: 64 * 1024 * 1024,
          workspaceRoot,
          method: "repo.schedule.run",
          action: {},
        }),
        daemonGeneration: 1,
        daemonRoute: {
          userRoot: path.join(fixture.root, "schedule-user"),
          daemonId: "schedule-edge",
          endpoint: path.join(fixture.root, "schedule.sock"),
        },
        ports: scheduleRuntimePorts(),
        launch: () => {
          let output: ((chunk: string, persisted?: boolean) => void) | undefined;
          return {
            pid: syntheticStoppedPid(),
            onOutput: (listener) => {
              output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              terminal = () => {
                const frames = [
                  { type: "thread.started", thread_id: "schedule-recovery-provider" },
                  {
                    type: "item.completed",
                    item: { id: "final", type: "agent_message", text: reportBody },
                  },
                  { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
                ];
                // Match runtime-worker-host: raw provider output and exit are durable before callbacks.
                for (const event of frames)
                  appendRuntimeWorkerRecord(workspaceRoot, String(launched.dispatchId), {
                    kind: "provider_event",
                    occurredAt: new Date().toISOString(),
                    event,
                  });
                appendRuntimeWorkerRecord(workspaceRoot, String(launched.dispatchId), {
                  kind: "process_exit",
                  occurredAt: new Date().toISOString(),
                  exitCode: 0,
                  signal: null,
                });
                for (const frame of frames) output?.(JSON.stringify(frame) + "\n", true);
                listener(0);
              };
            },
            terminate: () => undefined,
          };
        },
      });
    let runtime = createRuntime();
    fixture.track(() => runtime.close());
    // The resident stream is part of the edge write-after-read contract; explicit catch-up remains
    // useful after the center restarts and the test replaces that stream.
    const catchUpOwner = (port: number) =>
      catchUpReplica({
        readAccessToken: async () => `device-token-${subject.nodeId}`,
        port,
        ca: fixture.cert,
        servername: "localhost",
        nodeId: subject.nodeId,
        credential: "machine-secret",
        repoId: subject.repoId,
        viewRoot: path.join(fixture.root, "schedule-view"),
        diskQuotaBytes: 64 * 1024 * 1024,
      });
    await catchUpOwner(center.port);
    let replicaSync = startResidentReplicaSync({
      readAccessToken: async () => `device-token-${subject.nodeId}`,
      port: center.port,
      ca: fixture.cert,
      servername: "localhost",
      nodeId: subject.nodeId,
      credential: "machine-secret",
      repoId: subject.repoId,
      viewRoot: path.join(fixture.root, "schedule-view"),
      diskQuotaBytes: 64 * 1024 * 1024,
    });
    t.after(() => replicaSync.close());
    const created = await runtime.run("repo.schedule.run", {
      kind: "schedule-create",
      scheduleId,
      name: "Recovery",
      mode: "detect",
      everyMs: 300_000,
      agentId: "recovery-agent",
      mission: "Check state.",
      idempotencyKey: "create-recovery",
    });
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await catchUpOwner(center.port);
    const launched = await runtime
      .run("repo.schedule.run", { kind: "schedule-run-now", scheduleId, idempotencyKey: "run-recovery" })
      .catch(async (error: unknown) => {
        t.diagnostic(
          JSON.stringify(
            await fixture.host.run(subject.repoId, { kind: "schedule-show", scheduleId }, localAuthFixture()),
          ),
        );
        throw error;
      });
    assert.equal(launched.outcome, "applied", JSON.stringify(launched));
    assert.ok(terminal);
    appendRuntimeWorkerRecord(workspaceRoot, String(launched.dispatchId), {
      kind: "process_started",
      occurredAt: new Date().toISOString(),
      pid: syntheticStoppedPid(),
    });
    await replicaSync.close();
    await center.close();
    terminal();
    // Queue a reconcile behind the exit work so the assertion below observes a completed terminal
    // attempt. A console-error barrier can be won by the earlier liveness publication instead.
    await runtime.reconcile().catch(() => undefined);
    // A failed Schedule settlement must leave the dispatch replayable: the terminal snapshot is
    // appended only after the claim settlement, so adoption retries settlement before publishing.
    assert.equal(readDispatchStream(workspaceRoot, String(launched.dispatchId))?.terminalOutcome ?? null, null);
    if (restart) {
      runtime.close();
      runtime = createRuntime();
    }
    const restoredCenter = await startCenter(center.port);
    // Reconnect the edge's resident stream after the center restart before recovering settlement.
    await catchUpOwner(restoredCenter.port);
    replicaSync = startResidentReplicaSync({
      readAccessToken: async () => `device-token-${subject.nodeId}`,
      port: restoredCenter.port,
      ca: fixture.cert,
      servername: "localhost",
      nodeId: subject.nodeId,
      credential: "machine-secret",
      repoId: subject.repoId,
      viewRoot: path.join(fixture.root, "schedule-view"),
      diskQuotaBytes: 64 * 1024 * 1024,
    });
    const recovery = runtime.reconcile();
    const recovered = Promise.allSettled([recovery]);
    const observerRoot = path.join(fixture.root, "schedule-reader-view");
    await outcomeArrived.promise;
    try {
      // Settlement has reached the center, but the outcome's claim and bytes cannot
      // append until this barrier opens. A second node must still receive a complete cut.
      const events = makeTaskEventReader({ repoId: subject.repoId, rootDir: fixture.repo }).read().events;
      assert.ok(events.some((event) => event.type === "schedule_run_settled"));
      assert.equal(
        events.some((event) => event.type === "runtime_session_outcome_observed"),
        false,
      );
      await catchUpReplica({
        readAccessToken: async () => `device-token-${"node-two"}`,
        hostname: "127.0.0.1",
        port: restoredCenter.port,
        ca: fixture.cert,
        servername: "localhost",
        nodeId: "node-two",
        credential: "machine-secret",
        repoId: subject.repoId,
        viewRoot: observerRoot,
        diskQuotaBytes: 64 * 1024 * 1024,
      });
      const pending = withEdgeReadModel(
        { viewRoot: observerRoot, repoId: subject.repoId, nodeId: "node-two", principalId: "person-owner" },
        (projection) => readScheduleRuns({ projection }, scheduleId),
      );
      assert.equal(pending.runs[0]?.outcome, "succeeded");
      assert.equal(pending.runs[0]?.reportRef, null);
      assert.equal(pending.runs[0]?.reportText, null);
      t.diagnostic(
        `barrier cut revision=${events.at(-1)?.workspaceRevision}: settled schedule, no outcome, no dangling result`,
      );
    } finally {
      releaseOutcome.resolve();
      await recovered;
    }
    await recovery;
    let shown = await runtime.run("repo.schedule.run", { kind: "schedule-show", scheduleId });
    await runtime.reconcile();
    await waitForDurableValue(async () => {
      // schedule-show itself must never pull or trigger terminal publication.
      await catchUpOwner(restoredCenter.port);
      shown = await runtime.run("repo.schedule.run", { kind: "schedule-show", scheduleId });
      return (shown.schedule as { status: { activeRun: unknown } }).status.activeRun === null ? true : null;
    });
    assert.equal((shown.schedule as { status: { activeRun: unknown } }).status.activeRun, null, JSON.stringify(shown));
    assert.equal(
      (shown.schedule as { status: { lastRun: { claimFence: string } } }).status.lastRun.claimFence,
      launched.claimFence,
    );
    const observed = readDispatchStream(workspaceRoot, String(launched.dispatchId));
    t.diagnostic(
      JSON.stringify({
        process: observed?.process,
        outcome: observed?.attemptOutcome,
        provider: observed?.providerSessionId,
      }),
    );
    assert.equal(
      (shown.schedule as { status: { lastRun: { outcome: string } } }).status.lastRun.outcome,
      "succeeded",
      JSON.stringify(shown),
    );
    const outcomes = () =>
      makeTaskEventReader({ repoId: subject.repoId, rootDir: fixture.repo })
        .read()
        .events.filter(
          (event) =>
            event.type === "runtime_session_outcome_observed" &&
            event.payload.runtimeSessionId === launched.runtimeSessionId,
        );
    // Schedule settlement precedes the runtime terminal events. Observe the whole
    // recovery before measuring whether a subsequent read adds another event.
    await waitForDurableValue(() => (outcomes().length > 0 ? true : null));
    assert.equal(outcomes().length, 1, "recovery publishes one runtime outcome");
    const revision = fixture.eventCount();
    const again = await runtime.run("repo.schedule.run", { kind: "schedule-show", scheduleId });
    assert.deepEqual(
      again.schedule,
      shown.schedule,
      "recovery and subsequent reads do not replace or duplicate settlement",
    );
    assert.equal(fixture.eventCount(), revision, "a recovered claim must not settle again");
    await catchUpReplica({
      readAccessToken: async () => `device-token-${"node-two"}`,
      hostname: "127.0.0.1",
      port: restoredCenter.port,
      ca: fixture.cert,
      servername: "localhost",
      nodeId: "node-two",
      credential: "machine-secret",
      repoId: subject.repoId,
      viewRoot: observerRoot,
      diskQuotaBytes: 64 * 1024 * 1024,
    });
    await restoredCenter.close();
    const result = withEdgeReadModel(
      { viewRoot: observerRoot, repoId: subject.repoId, nodeId: "node-two", principalId: "person-owner" },
      (projection) =>
        readScheduleRuns(
          {
            projection,
            store: {
              readContentBlob: (sha) =>
                readEdgeViewBlob(locateFleetMirrorView(observerRoot, subject.repoId, "node-two")!, sha),
            },
          },
          scheduleId,
        ),
    );
    assert.equal(
      result.runs[0]?.reportText,
      reportBody,
      "a reader node without owner stream reads the full uploaded schedule result while offline",
    );
    t.diagnostic(`B offline schedule report bytes=${Buffer.byteLength(reportBody)} from the accepted result cut`);
  };
};
