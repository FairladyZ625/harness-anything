// harness-test-tier: integration
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { waitForArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import {
  appendRuntimeWorkerRecord,
  dispatchStreamPath,
  openDispatchStream,
  readDispatchStreamHeader,
  readDispatchStreamHeaders,
} from "../src/daemon-host/dispatch-stream.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import { git } from "./fleet-runtime-recovery.fixtures.ts";
import { prepareHandoffFleetPair, writeHandoffCodexExecutable } from "./fixtures/runtime-handoff.ts";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import { openGoldenBootstrappedRepoCell } from "./fixtures/task-golden-cell.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openFencedRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { reviewRuntimeInstance as instance } from "./review-independence.fixtures.ts";

const owner = withPolicyGroup(
  { actor: { principal: { personId: "person-ceo" }, executor: null }, source: "local" as const },
  "admin",
);
const taskId = "task-provider-wait";
const session = "provider-wait-session";

async function showTask(cell: Awaited<ReturnType<typeof openFencedRepoCell>>) {
  const receipt = await cell.run({ kind: "task-show", taskId }, owner);
  assert.notEqual(receipt.outcome, "op_rejected", JSON.stringify(receipt));
  return JSON.parse(String(receipt.evidence));
}

async function fixture(t: TestContext, phase: "login" | "resume") {
  const root = mkdtempSync(path.join(tmpdir(), "ha-provider-wait-")),
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    processes: ReturnType<typeof fixtureRuntimeProcess>[] = [];

  let seed = phase === "resume";
  let finishSource!: () => Promise<void>;
  const cell = await openGoldenBootstrappedRepoCell({
    repoId: workspaceId("provider-wait"),
    rootDir: canonicalRoot(root),
    ownerId: "provider-wait",
    runtimeDaemonRoute: {
      userRoot: path.join(root, ".daemon-user"),
      daemonId: "fixture",
      endpoint: path.join(root, "socket"),
    },
    runtimeInstances: () => [instance],
    prepareRuntimeLaunch: async (instanceId, request) => {
      if (phase === "login") {
        entered.resolve();
        await release.promise;
      }
      return {
        definition: {
          schema: "agent-definition-snapshot/v1",
          configVersion: 1,
          instanceId,
          installationId: instance.installationId,
          kindId: "codex",
          providerId: "openai",
          model: "review-model",
          reasoningEffort: null,
          endpointKind: "official",
          baseUrlHash: null,
          authMode: "subscription",
        },
        installation: {
          installationId: instance.installationId,
          kindId: "codex",
          executablePath: "/fixture/codex",
          version: "1.0.0",
          observedAt: "2026-11-23T00:00:00.000Z",
        },
        executablePath: "/fixture/codex",
        args: [],
        env: process.env,
        cwd: request.cwd,
        prompt: request.prompt,
      };
    },
    runtimeLaunch: (_prepared, persistence) => {
      const child = fixtureRuntimeProcess(t, persistence);
      if (seed) {
        let output!: (chunk: string) => void;
        return {
          ...child,
          onOutput: (listener) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (exit) => {
            finishSource = async () => {
              output(
                [
                  { type: "thread.started", thread_id: session },
                  { type: "item.completed", item: { id: "message", type: "agent_message", text: "stopping" } },
                  { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
                ]
                  .map((event) => JSON.stringify(event) + "\n")
                  .join(""),
              );
              await child.terminateTree();
              exit(0);
            };
          },
        };
      }
      processes.push(child);
      return {
        ...child,
        onOutput: (listener) => {
          if (phase === "resume") {
            entered.resolve();
            void release.promise.then(() =>
              listener(JSON.stringify({ type: "thread.started", thread_id: session }) + "\n"),
            );
          }
        },
        onErrorOutput: () => undefined,
        onExit: () => undefined,
      };
    },
  });
  const created = await cell.run({ kind: "task-create", taskId, title: "Provider wait", presetId: "docs-task" }, owner);
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  await waitForFixturePublication(cell, created.opId, owner);
  await realizeTaskPlanFixture(
    root,
    String((created as Record<string, unknown>).packagePath),
    (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, owner),
    "Provider wait",
  );
  let dispatchId: string | undefined;
  if (seed) {
    const source = await cell.spawnRuntime(
      {
        taskId,
        runtimeInstanceId: instance.instanceId,
        prompt: "Original task",
        dispatchKey: "provider-source",
      },
      owner,
    );
    dispatchId = String(source.dispatchId);
    await finishSource();
    await cell.awaitRuntimeOutcome(String(source.runtimeSessionId));
    seed = false;
  }
  const payload = {
    runtimeInstanceId: instance.instanceId,
    taskId,
    prompt: "Continue the task",
    dispatchKey: "provider-wait",
    ...(dispatchId ? { dispatchId } : {}),
  };
  const pending = cell.spawnRuntime(payload, owner);
  t.after(async () => {
    release.resolve();
    await Promise.allSettled([pending]);
    await cell.close();
    removeTempRepository(root);
  });
  await Promise.race([entered.promise, pending.then(() => assert.fail("missing provider wait"))]);
  const show = () => showTask(cell);
  return { cell, payload, pending, release: release.resolve, processes, show, root };
}

for (const phase of ["login", "resume"] as const) {
  test(`a paused ${phase} allows a durable write and exactly one worker and lease`, { timeout: 45000 }, async (t) => {
    const f = await fixture(t, phase);
    const other = await f.cell.run(
      { kind: "task-create", taskId: "task-independent", title: "Independent write" },
      owner,
    );
    assert.equal(other.status, "accepted_durable", JSON.stringify(other));
    assert.equal(other.outcome, "applied");
    assert.equal(f.processes.length, phase === "login" ? 0 : 1);
    await assert.rejects(f.cell.spawnRuntime(f.payload, owner), { code: "SLOT_DUPLICATE" });
    f.release();
    const receipt = await f.pending;
    assert.equal(receipt.outcome, "applied");
    assert.equal(f.processes.length, 1);
    const shown = await f.show();
    assert.equal(shown.lease.phase, "held");
    assert.equal(shown.lease.actor.executor.id, `runtime-session:${String(receipt.runtimeSessionId)}`);
  });

  test(`shutdown interrupts ${phase} without admitting or retaining a worker`, { timeout: 45000 }, async (t) => {
    const f = await fixture(t, phase);
    const stopped = assert.rejects(f.pending, (error: Error) => /clos|drain|abort/iu.test(error.message));
    await f.cell.close();
    await stopped;
    for (const child of f.processes) assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
    const reopened = await openFencedRepoCell({
      repoId: workspaceId("provider-wait"),
      rootDir: canonicalRoot(f.root),
      ownerId: "provider-wait",
    });
    try {
      const shown = await showTask(reopened);
      assert.notEqual(shown.lease?.phase, "held");
    } finally {
      await reopened.close();
    }
  });

  test(`cancelling the task during ${phase} fences publication`, { timeout: 45000 }, async (t) => {
    const f = await fixture(t, phase);
    if (phase === "resume") {
      const released = await f.cell.run(
        {
          kind: "task-release",
          taskId,
          forceTakeover: true,
          reason: "Cancel the pending continuation",
        },
        owner,
      );
      assert.equal(released.outcome, "applied", JSON.stringify(released));
    }
    const cancelled = await f.cell.run(
      {
        kind: "task-transition",
        taskId,
        status: "cancelled",
        reason: "Superseded",
        force: true,
      },
      owner,
    );
    assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));
    f.release();
    await assert.rejects(f.pending, { code: "execution_scope_mismatch" });
    assert.notEqual((await f.show()).lease?.phase, "held");
    for (const child of f.processes) assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
  });
}

test("a new executor keeps its lease when the old resume confirms", { timeout: 45000 }, async (t) => {
  const f = await fixture(t, "resume");
  const released = await f.cell.run(
    { kind: "task-release", taskId, forceTakeover: true, reason: "Transfer execution" },
    owner,
  );
  assert.equal(released.outcome, "applied", JSON.stringify(released));
  const started = await f.cell.run({ kind: "task-start", taskId }, owner);
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  const { lease } = await f.show();
  assert.equal(lease.phase, "held");
  assert.deepEqual(lease.actor, owner.actor);
  f.release();
  await assert.rejects(f.pending, { code: "execution_scope_mismatch" });
  assert.deepEqual((await f.show()).lease, lease);
  assert.throws(() => process.kill(f.processes[0]!.pid, 0), { code: "ESRCH" });
});

test(
  "restart retires a recorded local resume with no dispatch event and releases its exact lease",
  { timeout: 45000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-interrupted-resume-"));
    const input = {
      repoId: workspaceId("interrupted-resume"),
      rootDir: canonicalRoot(root),
      ownerId: "interrupted-resume",
      identitySession: async () => owner.identityAuthorization.session,
    };
    const cell = await openGoldenBootstrappedRepoCell(input);
    const runtimeSessionId = "runtime_222222222222222222222222",
      dispatchId = "dispatch_222222222222222222222222";
    const binding = {
      ...owner,
      actor: { ...owner.actor, executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` } },
    };
    const created = await cell.run(
      { kind: "task-create", taskId, title: "Interrupted resume", presetId: "docs-task" },
      owner,
    );
    await waitForFixturePublication(cell, created.opId, owner);
    await realizeTaskPlanFixture(
      root,
      String((created as Record<string, unknown>).packagePath),
      (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, owner),
      "Interrupted resume",
    );
    const started = await cell.run({ kind: "task-start", taskId }, binding);
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    const { lease } = await showTask(cell);
    await cell.close();
    // Recreate the durable cut after process_started and before the provider's matching frame.
    openDispatchStream(root, {
      dispatchId,
      runtimeSessionId,
      instanceId: instance.instanceId,
      taskId,
      executionId: lease.executionId,
      leaseVersion: lease.version,
      executionOwner: "local",
      dispatchOpId: "interrupted",
      binding: { actor: binding.actor, source: binding.source },
      resumeProviderSessionId: session,
      startedAt: new Date().toISOString(),
    });
    const child = fixtureRuntimeProcess(t, { rootDir: root, dispatchId });
    appendRuntimeWorkerRecord(root, dispatchId, {
      kind: "process_started",
      pid: child.pid,
      occurredAt: new Date().toISOString(),
    });
    if (process.platform === "win32") await child.terminateTree();
    const reopened = await openFencedRepoCell(input);
    try {
      await waitForArrival(
        () => (readDispatchStreamHeader(root, dispatchId) ? null : true),
        watchFileArrival(dispatchStreamPath(root, dispatchId)),
      );
      assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
      const shown = await showTask(reopened);
      assert.notEqual(shown.lease?.phase, "held");
    } finally {
      await reopened.close();
      removeTempRepository(root);
    }
  },
);

for (const interruption of ["cancel", "shutdown", "lease release"] as const) {
  test(
    `an admitted handoff settles once on ${interruption} before provider confirmation`,
    { timeout: 120_000 },
    async (t) => {
      let marker!: string;
      const { f, repoId, taskId, instance, localAuth, sourceRoot, targetRoot, openEdgeNode } =
        await prepareHandoffFleetPair(t, {
          probePrefix: "ha-pending-handoff-",
          isolationState: "enforced",
          resolveExecutable: (root) => {
            marker = path.join(root, "confirming");
            return writeHandoffCodexExecutable(path.join(root, "codex.mjs"), session, "handoff fixture", marker);
          },
        });
      const source = await openEdgeNode("node-one", sourceRoot);
      const target = await openEdgeNode("node-two", targetRoot);
      const first = await source.run("repo.agentRuntime.spawn", {
        taskId,
        agentId: "handoff-worker",
        runtimeInstanceId: instance.instanceId,
        handoffEnabled: true,
        dispatchKey: "source",
        prompt: "Prepare handoff",
      });
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      const settled = await f.host.awaitRuntimeSessions(
        repoId,
        { runtimeSessionIds: [first.runtimeSessionId], mode: "all" },
        { ...localAuth, connectionSignal: t.signal },
      );
      assert.equal(settled.outcome, "stopped", JSON.stringify(settled));
      git(path.join(sourceRoot, ".worktrees", taskId), "push", "-q", "origin", `HEAD:refs/heads/${taskId}`);
      const exported = await source.run("repo.agentRuntime.handoff", {
        operation: "export",
        dispatchId: first.dispatchId,
      });
      assert.equal(exported.outcome, "applied", JSON.stringify(exported));
      const started = await f.host.run(
        repoId,
        { kind: "task-start", taskId },
        f.owners.auth({ ...f.subject, nodeId: "node-two", viewId: "node-two" }),
      );
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const pending = target.run("repo.agentRuntime.handoff", {
        operation: "claim",
        dispatchId: first.dispatchId,
        runtimeInstanceId: instance.instanceId,
        prompt: "Continue handoff",
        dispatchKey: "target",
      });
      await Promise.race([
        waitForArrival(() => (existsSync(marker) ? true : null), watchFileArrival(marker)),
        pending.then((receipt) => assert.fail(JSON.stringify(receipt))),
      ]);
      const [header] = readDispatchStreamHeaders(targetRoot);
      assert.ok(header);
      const { runtimeSessionId } = header;
      const events = () =>
        makeTaskEventReader({ rootDir: f.repo, repoId })
          .read()
          .events.filter(
            (event) => "runtimeSessionId" in event.payload && event.payload.runtimeSessionId === runtimeSessionId,
          );
      assert.equal(events().filter((event) => event.type === "runtime_dispatch_requested").length, 1);
      const pid = Number(readFileSync(marker, "utf8"));
      process.kill(pid, 0);
      if (interruption === "shutdown") {
        await Promise.all([assert.rejects(pending, /daemon closed|Runtime spawner closed/u), target.host.close()]);
      } else if (interruption === "cancel") {
        const [cancelled] = await Promise.all([
          target.run("repo.agentRuntime.cancel", { runtimeSessionId }),
          assert.rejects(pending, { code: "runtime_resume_failed" }),
        ]);
        assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));
      } else {
        const released = await f.host.run(
          repoId,
          { kind: "task-release", taskId, forceTakeover: true, reason: "Withdraw handoff" },
          localAuth,
        );
        assert.equal(released.outcome, "applied", JSON.stringify(released));
        writeFileSync(marker + ".go", "");
        await assert.rejects(pending, { code: "execution_scope_mismatch" });
      }
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      const terminal = events().flatMap((event) =>
        event.type === "runtime_session_outcome_observed" ? [event.payload.outcome] : [],
      );
      assert.deepEqual(terminal, [interruption === "cancel" ? "cancelled" : "failed"]);
      const shown = await f.host.run(repoId, { kind: "task-show", taskId }, localAuth);
      assert.notEqual(JSON.parse(String(shown.evidence)).lease?.phase, "held");
    },
  );
}
