// harness-test-tier: integration
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import { type AgentDefinitionSnapshot, consumeKnownError } from "@harness-anything/kernel";
import {
  cmdShellInvocation,
  makeTaskEventReader,
  makeTaskProjection,
  openPersistentWriterEpoch,
  readLedgerWriterEpoch,
  type WriterEpochFenceDescriptor,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { appendRuntimeWorkerRecord, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { RuntimeProcessStartRejected } from "../src/daemon-host/runtime-spawn-process.ts";
import { launchExitNotification } from "../src/daemon-host/runtime-spawn.ts";
import { git, installation, installationFixture } from "./fixtures/runtime-ingress.ts";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";

function dispatchText(root: string, dispatchId: string): string {
  const stream = readDispatchStream(root, dispatchId);
  return stream ? [stream.header, ...stream.records].map((record) => JSON.stringify(record)).join("\n") : "";
}

async function stopFixtureGroup(child: ReturnType<typeof spawn>): Promise<void> {
  if (!child.pid) return;
  const exited =
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once("exit", () => resolve()));
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    }
  }
  child.kill("SIGKILL");
  await exited;
}

const definition: AgentDefinitionSnapshot = {
  schema: "agent-definition-snapshot/v1",
  configVersion: 1,
  instanceId: "codex-review",
  installationId: "installation-codex",
  kindId: "codex",
  providerId: "openai",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  endpointKind: "custom",
  baseUrlHash: "sha256:289d412cd8961bf0",
  authMode: "api-key",
};

test(
  "attached task runtime settlement releases its execution lease before publishing the terminal outcome",
  { timeout: 300_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-attached-tail-"));
    let fixtureChild: ReturnType<typeof spawn> | undefined,
      exit: ((code: number | null) => void) | null = null,
      output: ((chunk: string, persisted?: boolean) => void) | null = null,
      failLaunch = false,
      launchedPrompt: string | undefined;
    try {
      initIngressRepo(root, 4310);
      const cell = await openRepoCell({
        repoId: workspaceId("runtime-attached-tail"),
        rootDir: canonicalRoot(root),
        ownerId: "attached-tail-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user"),
          daemonId: "attached-tail-test",
          endpoint: path.join(root, ".daemon-user", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Codex Attached Tail",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => {
          launchedPrompt = request.prompt;
          return {
            definition,
            installation,
            executablePath: installation.executablePath,
            args: ["exec", "--json", "-"],
            env: process.env,
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
        runtimeLaunch: (_prepared, persistence) => {
          if (failLaunch) {
            failLaunch = false;
            // CH3 (dec_DA1602487428A58E8B446ECE38): the child is created only below this branch.
            throw new RuntimeProcessStartRejected(new Error("injected provider launch failure"));
          }
          const child = spawn(
            process.execPath,
            ["-e", "process.stdin.once('data', () => process.exit(0)); process.stdin.resume()"],
            {
              detached: true,
              stdio: ["pipe", "ignore", "ignore"],
            },
          );
          if (!child.pid) throw new Error("fixture worker child did not expose a pid");
          const pid = child.pid;
          child.unref();
          fixtureChild = child;
          let containmentRecorded = false;
          const markStopped = (): void => {
            if (containmentRecorded) return;
            containmentRecorded = true;
            recordStoppedFixtureContainment(persistence, pid);
          };
          child.once("exit", markStopped);
          const stop = (): void => {
            void stopFixtureGroup(child).then(markStopped);
          };
          return {
            pid,
            onOutput: (listener) => {
              output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              exit = () => {
                if (child.exitCode !== null || child.signalCode !== null) {
                  markStopped();
                  listener(0);
                  return;
                }
                child.once("exit", () => {
                  markStopped();
                  listener(0);
                });
                child.stdin.end("stop");
              };
            },
            terminate: stop,
            terminateTree: async () => {
              if (child.exitCode === null && child.signalCode === null) {
                const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
                child.stdin.end("stop");
                await exited;
              }
              markStopped();
            },
          };
        },
      });
      try {
        const taskId = "task-runtime-attached-tail",
          executionId = "execution-runtime-attached-tail",
          binding = withPolicyGroup(
            {
              actor: { principal: { personId: "person-attached-tail" }, executor: null },
              source: "local" as const,
            },
            "admin",
          );
        const created = await cell.run(
          { kind: "task-create", taskId, title: "Attached tail lease", presetId: "docs-task" },
          binding,
        );
        assert.equal(created.outcome, "applied");
        await waitForFixturePublication(cell, created.opId, binding);
        await realizeTaskPlanFixture(
          root,
          String((created as Record<string, unknown>).packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Attached tail lease",
        );
        assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied");
        const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Settle the durable tail after attach",
            taskId,
            dispatchKey: "attached-tail",
          },
          binding,
        );
        assert.match(
          dispatchText(root, String(receipt.dispatchId)),
          /"kind":"process_started"/u,
          "the fixture launcher must record the real child process group",
        );
        // A task-bound dispatch without an agent declaration is worker work and carries the shared discipline.
        assert.match(launchedPrompt ?? "", /^# Harness Execution Discipline/u);
        assert.match(
          launchedPrompt ?? "",
          /Host access: operator\. You may use host tools and services that already exist/u,
        );
        const claimedProjection = makeTaskProjection({
          rootDir: root,
          eventStore: makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root }),
        });
        try {
          assert.deepEqual(
            claimedProjection.read(taskId).snapshot.lease?.actor.executor,
            { kind: "agent", id: `runtime-session:${receipt.runtimeSessionId}` },
            "dispatch must hand the lease to the RuntimeSession before provider work starts",
          );
        } finally {
          claimedProjection.close();
        }
        const executor = { kind: "agent", id: `runtime-session:${receipt.runtimeSessionId}` } as const;
        const released = await cell.run({ kind: "task-release", taskId, executor }, binding);
        assert.equal(released.outcome, "applied", JSON.stringify(released));
        // A plain release/start rejoins the same round; returning to planned opens the next one.
        const rejoined = await cell.run({ kind: "task-start", taskId, executor }, binding);
        assert.equal(rejoined.outcome, "applied", JSON.stringify(rejoined));
        assert.equal(rejoined.executionId, executionId);
        assert.equal((await cell.run({ kind: "task-release", taskId, executor }, binding)).outcome, "applied");
        const returned = await cell.run(
          { kind: "task-transition", taskId, status: "planned", reason: "New iteration" },
          binding,
        );
        assert.equal(returned.outcome, "applied", JSON.stringify(returned));
        const restarted = await cell.run({ kind: "task-start", taskId, executor }, binding);
        assert.equal(restarted.outcome, "applied", JSON.stringify(restarted));
        const nextExecutionId = String(restarted.executionId);
        assert.notEqual(nextExecutionId, executionId);
        await waitForFixturePublication(cell, restarted.opId, binding);
        const reportPath = `${String((created as Record<string, unknown>).packagePath)}/artifacts/report.md`;
        mkdirSync(path.dirname(path.join(root, "harness", reportPath)), { recursive: true });
        writeFileSync(path.join(root, "harness", reportPath), "# Current lease report\n");
        const synced = await cell.run({ kind: "doc-submit", taskId, executor }, binding);
        assert.equal(synced.outcome, "applied", JSON.stringify(synced));
        const progress = await cell.run(
          { kind: "task-progress-append", taskId, text: "New iteration writer", executor },
          binding,
        );
        assert.equal(progress.outcome, "applied", JSON.stringify(progress));
        const rebuilt = await cell.run({ kind: "projection-rebuild" }, binding);
        assert.equal(rebuilt.outcome, "applied", JSON.stringify(rebuilt));
        const records = [
          { type: "thread.started", thread_id: "provider-attached-tail" },
          {
            type: "item.completed",
            item: {
              id: "write",
              type: "file_change",
              changes: [{ path: "result.txt", kind: "add" }],
              status: "completed",
            },
          },
          {
            type: "item.completed",
            item: { id: "message", type: "agent_message", text: "attached tail settled" },
          },
          { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
        ];
        for (const event of records) {
          appendRuntimeWorkerRecord(root, String(receipt.dispatchId), {
            kind: "provider_event",
            occurredAt: "2026-08-24T12:00:00.000Z",
            event,
          });
        }
        // Match the native observer: persisted provider output is delivered before exit.
        assert.ok(output, "runtime output listener must be attached before provider output");
        output(records.map((event) => `${JSON.stringify(event)}\n`).join(""), true);
        appendRuntimeWorkerRecord(root, String(receipt.dispatchId), {
          kind: "process_exit",
          occurredAt: "2026-08-24T12:00:01.000Z",
          exitCode: 0,
          signal: null,
        });
        assert.ok(exit, "runtime exit listener must be attached before the provider exits");
        exit(0);
        const events = await eventuallyValue(() => {
          const events = makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root }).read().events;
          return events.some(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === receipt.runtimeSessionId,
          )
            ? events
            : null;
        });
        const outcomeIndex = events.findIndex(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === receipt.runtimeSessionId,
          ),
          releaseIndex = events.findIndex(
            (event) =>
              event.type === "lease_released" &&
              event.taskId === taskId &&
              event.payload.execution.executionId === nextExecutionId,
          ),
          projection = makeTaskProjection({
            rootDir: root,
            projectionPath: path.join(root, ".harness/cache/runtime-attached-tail-observer.sqlite"),
            eventStore: makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root }),
          });
        projection.catchUp();
        const settled = projection.readRuntimeSession(String(receipt.runtimeSessionId))!,
          taskSnapshot = projection.read(taskId).snapshot;
        projection.close();
        assert.deepEqual(
          {
            liveness: settled.liveness,
            outcome: settled.outcome,
            exitCode: settled.exitCode,
          },
          { liveness: "exited", outcome: "stopped", exitCode: 0 },
        );
        assert.deepEqual(
          events
            .filter(
              (event) =>
                (event.type === "runtime_session_exited" || event.type === "runtime_session_outcome_observed") &&
                event.payload.runtimeSessionId === receipt.runtimeSessionId,
            )
            .map((event) => event.actor.executor),
          [
            { kind: "agent", id: `runtime-session:${receipt.runtimeSessionId}` },
            { kind: "agent", id: `runtime-session:${receipt.runtimeSessionId}` },
          ],
          "terminal Runtime events must use the daemon-derived RuntimeSession claim",
        );
        assert.ok(
          releaseIndex >= 0 && releaseIndex < outcomeIndex,
          "terminal outcome must not become visible before current lease release",
        );
        assert.equal(taskSnapshot.lease, null, "terminal RuntimeSession settlement must release the execution lease");

        const redispatched = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Complete the next iteration",
            taskId,
            dispatchKey: "attached-tail-redispatch",
          },
          binding,
        );
        const nextExecutor = { kind: "agent", id: `runtime-session:${redispatched.runtimeSessionId}` } as const;
        assert.notEqual(nextExecutor.id, executor.id);
        const stale = await cell.run({ kind: "task-progress-append", taskId, text: "Old runtime", executor }, binding);
        assert.equal(stale.code, "executor_binding_invalid");
        assert.equal(
          (await cell.run({ kind: "task-release", taskId, executor: nextExecutor }, binding)).outcome,
          "applied",
        );
        assert.equal(
          (
            await cell.run(
              { kind: "task-transition", taskId, status: "planned", reason: "Final delivery round" },
              binding,
            )
          ).outcome,
          "applied",
        );
        const deliveryStart = await cell.run({ kind: "task-start", taskId, executor: nextExecutor }, binding);
        assert.equal(deliveryStart.outcome, "applied", JSON.stringify(deliveryStart));
        assert.notEqual(deliveryStart.executionId, nextExecutionId);
        await waitForFixturePublication(cell, deliveryStart.opId, binding);
        writeFileSync(
          path.join(root, "harness", String((created as Record<string, unknown>).packagePath), "closeout.md"),
          "## Summary\nVerified runtime lease handoff and delivery: artifact:artifacts/report.md.\n## Verification\nIsolated lifecycle assertions.\n" +
            "## Residual Risk\nNo external provider integration exercised.\n## Same Mechanism Elsewhere\nReplay checked.\n",
        );
        const closeout = await cell.run({ kind: "doc-submit", taskId, executor: nextExecutor }, binding);
        assert.equal(closeout.outcome, "applied", JSON.stringify(closeout));
        const submitted = await cell.run(
          { kind: "task-submit", taskId, executionId: deliveryStart.executionId, executor: nextExecutor },
          binding,
        );
        assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
        const deliveryProjection = makeTaskProjection({
          rootDir: root,
          eventStore: makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root }),
        });
        try {
          assert.equal(deliveryProjection.read(taskId).snapshot.lease, null, "submit releases the current lease");
          assert.equal(deliveryProjection.read(taskId).snapshot.executions.at(-1)?.actor.executor?.id, nextExecutor.id);
        } finally {
          deliveryProjection.close();
        }

        for (const event of records) {
          appendRuntimeWorkerRecord(root, String(redispatched.dispatchId), {
            kind: "provider_event",
            occurredAt: "2026-08-24T12:00:02.000Z",
            event,
          });
        }
        assert.ok(output, "redispatched runtime output listener must be attached before provider output");
        output(records.map((event) => `${JSON.stringify(event)}\n`).join(""), true);
        appendRuntimeWorkerRecord(root, String(redispatched.dispatchId), {
          kind: "process_exit",
          occurredAt: "2026-08-24T12:00:03.000Z",
          exitCode: 0,
          signal: null,
        });
        assert.ok(exit, "redispatched runtime exit listener must remain attached");
        exit(0);
        await eventually(() =>
          makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root })
            .read()
            .events.some(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === redispatched.runtimeSessionId,
            ),
        );

        const launchFailureTaskId = "task-runtime-launch-failure",
          launchFailureExecutionId = "execution-runtime-launch-failure",
          launchFailureCreated = await cell.run(
            { kind: "task-create", taskId: launchFailureTaskId, title: "Failed provider launch" },
            binding,
          );
        assert.equal(launchFailureCreated.outcome, "applied");
        await waitForFixturePublication(cell, launchFailureCreated.opId, binding);
        await realizeTaskPlanFixture(
          root,
          String((launchFailureCreated as Record<string, unknown>).packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Failed provider launch",
        );
        assert.equal(
          (
            await cell.run(
              { kind: "task-start", taskId: launchFailureTaskId, executionId: launchFailureExecutionId },
              binding,
            )
          ).outcome,
          "applied",
        );
        failLaunch = true;
        await assert.rejects(
          cell.spawnRuntime(
            {
              runtimeInstanceId: definition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Fail after the canonical runtime session starts",
              taskId: launchFailureTaskId,
              dispatchKey: "provider-launch-failure",
            },
            binding,
          ),
          /injected provider launch failure/u,
        );
        const launchFailureEvents = await eventuallyValue(() => {
            const events = makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root }).read().events,
              dispatch = events.find(
                (event) =>
                  event.type === "runtime_dispatch_requested" &&
                  event.payload.dispatchKey === "provider-launch-failure",
              );
            if (!dispatch) return null;
            const runtimeSessionId = dispatch.payload.runtimeSessionId;
            return events.some(
              (event) => event.type === "runtime_session_exited" && event.payload.runtimeSessionId === runtimeSessionId,
            )
              ? events
              : null;
          }),
          launchFailureDispatch = launchFailureEvents.find(
            (event) =>
              event.type === "runtime_dispatch_requested" && event.payload.dispatchKey === "provider-launch-failure",
          ),
          launchFailureRuntimeSessionId = launchFailureDispatch?.payload.runtimeSessionId;
        assert.equal(typeof launchFailureRuntimeSessionId, "string");
        const exitedIndex = launchFailureEvents.findIndex(
            (event) =>
              event.type === "runtime_session_exited" &&
              event.payload.runtimeSessionId === launchFailureRuntimeSessionId,
          ),
          releasedIndex = launchFailureEvents.findIndex(
            (event, index) =>
              index > exitedIndex && event.type === "lease_released" && event.taskId === launchFailureTaskId,
          ),
          launchFailureProjection = makeTaskProjection({
            rootDir: root,
            projectionPath: path.join(root, ".harness/cache/runtime-launch-failure-observer.sqlite"),
            eventStore: makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root }),
          });
        try {
          launchFailureProjection.catchUp();
          assert.ok(exitedIndex >= 0, "failed launch must accept the canonical stop proof");
          assert.ok(
            releasedIndex > exitedIndex,
            `failed launch releases the lease only after stop proof: ${JSON.stringify({
              exitedIndex,
              releasedIndex,
              launchFailureTaskId,
              launchFailureRuntimeSessionId,
            })}`,
          );
          assert.equal(launchFailureProjection.read(launchFailureTaskId).snapshot.lease, null);
          const lifecycle = launchFailureProjection.readDispatchLifecycle({
            by: "session",
            runtimeSessionId: String(launchFailureRuntimeSessionId),
          });
          assert.equal(lifecycle.status, "ready");
          if (lifecycle.status === "ready") {
            assert.equal(lifecycle.rows[0]?.policy.attemptSettled, true);
            assert.equal(lifecycle.rows[0]?.attempt.outcome, "failed");
          }
        } finally {
          launchFailureProjection.close();
        }

        const preSessionTaskId = "task-runtime-pre-session-failure",
          preSessionExecutionId = "execution-runtime-pre-session-failure",
          preSessionCreated = await cell.run(
            { kind: "task-create", taskId: preSessionTaskId, title: "Pre-session failure" },
            binding,
          );
        assert.equal(preSessionCreated.outcome, "applied");
        await waitForFixturePublication(cell, preSessionCreated.opId, binding);
        await realizeTaskPlanFixture(
          root,
          String((preSessionCreated as Record<string, unknown>).packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Pre-session failure",
        );
        assert.equal(
          (
            await cell.run(
              { kind: "task-start", taskId: preSessionTaskId, executionId: preSessionExecutionId },
              binding,
            )
          ).outcome,
          "applied",
        );
        await assert.rejects(
          cell.spawnRuntime(
            {
              runtimeInstanceId: definition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Fail before runtime session start acceptance",
              taskId: preSessionTaskId,
              dispatchKey: "pre-session-start-failure",
              handoffEnabled: true,
            },
            binding,
          ),
          /Handoff is limited to task-bound Codex agent sessions/u,
        );
        const preSessionEvents = makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root }).read().events,
          preSessionDispatch = preSessionEvents.find(
            (event) =>
              event.type === "runtime_dispatch_requested" && event.payload.dispatchKey === "pre-session-start-failure",
          ),
          preSessionClaim = preSessionEvents.findLast(
            (event) => event.type === "execution_started" && event.taskId === preSessionTaskId,
          ),
          preSessionRuntimeSessionId =
            preSessionClaim?.type === "execution_started"
              ? preSessionClaim.payload.lease.actor.executor?.id.slice("runtime-session:".length)
              : undefined;
        // dec_AEB05951C69E47FCE53E53C341 CH1: refused admission must not invent an attempt to release its unused claim.
        assert.equal(preSessionDispatch, undefined, "preparation failure must not publish a ghost dispatch");
        assert.equal(typeof preSessionRuntimeSessionId, "string");
        const preSessionExitedIndex = preSessionEvents.findIndex(
            (event) =>
              event.type === "runtime_session_exited" && event.payload.runtimeSessionId === preSessionRuntimeSessionId,
          ),
          preSessionStarted = preSessionEvents.some(
            (event) =>
              event.type === "runtime_session_started" && event.payload.runtimeSessionId === preSessionRuntimeSessionId,
          ),
          preSessionReleasedIndex = preSessionEvents.findIndex(
            (event) => event.type === "lease_released" && event.taskId === preSessionTaskId,
          ),
          preSessionProjection = makeTaskProjection({
            rootDir: root,
            projectionPath: path.join(root, ".harness/cache/runtime-pre-session-failure-observer.sqlite"),
            eventStore: makeTaskEventReader({ repoId: "runtime-attached-tail", rootDir: root }),
          });
        try {
          preSessionProjection.catchUp();
          assert.equal(preSessionStarted, false, "pre-session failure must precede session-start acceptance");
          assert.equal(preSessionExitedIndex, -1, "an unlaunched runtime has no process stop event");
          assert.ok(preSessionReleasedIndex >= 0, "refused admission releases its exact unused lease claim");
          assert.equal(preSessionProjection.read(preSessionTaskId).snapshot.lease, null);
          const lifecycle = preSessionProjection.readDispatchLifecycle({
            by: "session",
            runtimeSessionId: String(preSessionRuntimeSessionId),
          });
          assert.equal(lifecycle.status, "ready");
          if (lifecycle.status === "ready") {
            assert.equal(lifecycle.rows.length, 0, "refused admission creates no lifecycle attempt");
            assert.equal(
              preSessionEvents.some(
                (event) =>
                  event.type === "runtime_session_outcome_observed" &&
                  event.payload.runtimeSessionId === preSessionRuntimeSessionId,
              ),
              false,
              "there is no fabricated terminal outcome",
            );
          }
        } finally {
          preSessionProjection.close();
        }
      } finally {
        await cell.close();
      }
    } finally {
      if (fixtureChild) await stopFixtureGroup(fixtureChild);
      removeTempRepository(root);
    }
  },
);

test(
  "terminal settlement leaves an execution lease generation it never dispatched under held",
  { timeout: 300_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-lease-generation-"));
    let fixtureChild: ReturnType<typeof spawn> | undefined,
      exit: ((code: number | null) => void) | null = null;
    try {
      initIngressRepo(root, 4311);
      const cell = await openRepoCell({
        repoId: workspaceId("runtime-lease-generation"),
        rootDir: canonicalRoot(root),
        ownerId: "lease-generation-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user"),
          daemonId: "lease-generation-test",
          endpoint: path.join(root, ".daemon-user", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Codex Lease Generation",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => ({
          definition,
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: process.env,
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (_prepared, persistence) => {
          const child = spawn(
            process.execPath,
            ["-e", "process.stdin.once('data', () => process.exit(0)); process.stdin.resume()"],
            {
              detached: true,
              stdio: ["pipe", "ignore", "ignore"],
            },
          );
          if (!child.pid) throw new Error("fixture worker child did not expose a pid");
          const pid = child.pid;
          child.unref();
          fixtureChild = child;
          let containmentRecorded = false;
          const markStopped = (): void => {
            if (containmentRecorded) return;
            containmentRecorded = true;
            recordStoppedFixtureContainment(persistence, pid);
          };
          child.once("exit", markStopped);
          const stop = (): void => {
            void stopFixtureGroup(child).then(markStopped);
          };
          return {
            pid,
            onOutput: () => undefined,
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              exit = () => {
                if (child.exitCode !== null || child.signalCode !== null) {
                  markStopped();
                  listener(0);
                  return;
                }
                child.once("exit", () => {
                  markStopped();
                  listener(0);
                });
                child.stdin.end("stop");
              };
            },
            terminate: stop,
            terminateTree: async () => {
              if (child.exitCode === null && child.signalCode === null) {
                const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
                child.stdin.end("stop");
                await exited;
              }
              markStopped();
            },
          };
        },
      });
      try {
        const taskId = "task-runtime-lease-generation",
          executionId = "execution-runtime-lease-generation",
          binding = withPolicyGroup(
            {
              actor: { principal: { personId: "person-lease-generation" }, executor: null },
              source: "local" as const,
            },
            "admin",
          ),
          start = async () => (await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome;
        const created = await cell.run({ kind: "task-create", taskId, title: "Lease generation" }, binding);
        assert.equal(created.outcome, "applied");
        await waitForFixturePublication(cell, created.opId, binding);
        await realizeTaskPlanFixture(
          root,
          String((created as Record<string, unknown>).packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Lease generation",
        );
        assert.equal(await start(), "applied");
        const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Dispatch under the first lease generation",
            taskId,
            dispatchKey: "lease-generation",
          },
          binding,
        );
        // The runtime relinquishes its lease while the principal starts replacement work.
        const runtimeHolder = {
          ...binding,
          actor: {
            principal: binding.actor.principal,
            executor: { kind: "agent" as const, id: `runtime-session:${receipt.runtimeSessionId}` },
          },
        };
        assert.equal((await cell.run({ kind: "task-release", taskId }, runtimeHolder)).outcome, "applied");
        assert.equal(await start(), "applied");
        appendRuntimeWorkerRecord(root, String(receipt.dispatchId), {
          kind: "provider_event",
          occurredAt: "2026-08-24T12:00:00.000Z",
          event: { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
        });
        appendRuntimeWorkerRecord(root, String(receipt.dispatchId), {
          kind: "process_exit",
          occurredAt: "2026-08-24T12:00:01.000Z",
          exitCode: 0,
          signal: null,
        });
        assert.ok(exit, "runtime exit listener must be attached before the provider exits");
        exit(0);
        const outcomeEvent = await eventuallyValue(
          () =>
            makeTaskEventReader({ repoId: "runtime-lease-generation", rootDir: root })
              .read()
              .events.find(
                (event) =>
                  event.type === "runtime_session_outcome_observed" &&
                  event.payload.runtimeSessionId === receipt.runtimeSessionId,
              ) ?? null,
        );
        const lease = (() => {
          const projection = makeTaskProjection({
            rootDir: root,
            projectionPath: path.join(root, ".harness/cache/runtime-lease-generation-observer.sqlite"),
            eventStore: makeTaskEventReader({ repoId: "runtime-lease-generation", rootDir: root }),
          });
          try {
            projection.catchUp();
            const read = projection.read(taskId);
            assert.ok(read.watermark >= outcomeEvent.workspaceRevision);
            return read.snapshot.lease;
          } finally {
            projection.close();
          }
        })();
        assert.equal(lease?.phase, "held", "a stale dispatch must not release the lease generation that replaced it");
        assert.equal(lease?.executionId, executionId);
      } finally {
        await cell.close();
      }
    } finally {
      if (fixtureChild) await stopFixtureGroup(fixtureChild);
      removeTempRepository(root);
    }
  },
);

test(
  "repo-cell restart re-adopts a live native runtime and settles an exit recorded while absent",
  { timeout: 300_000 },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-re-adopt-")),
      root = path.join(parent, "repo"),
      release = path.join(parent, "release"),
      pidFile = path.join(parent, "provider.pid"),
      repoId = "runtime-re-adopt",
      executablePath = writeProviderExecutable(
        path.join(parent, "re-adopt-provider.mjs"),
        `import fs from "node:fs";\nfs.readFileSync(0, "utf8");\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nconsole.log(JSON.stringify({ type: "thread.started", thread_id: "provider-re-adopt-session" }));\nconst timer = setInterval(() => { if (!fs.existsSync(${JSON.stringify(release)})) return; clearInterval(timer); console.log(JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", changes: [{ path: "result.txt", kind: "add" }], status: "completed" } })); console.log(JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "survived daemon restart" } })); console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })); }, 10);\n`,
      ),
      installation = installationFixture("codex", executablePath),
      definition = {
        instanceId: "codex-re-adopt",
        name: "Codex Re-adopt",
        kindId: "codex" as const,
        installationId: installation.installationId,
        providerId: "openai",
        models: ["codex-model"],
        defaultModel: "codex-model",
        enabled: true,
        permissionMode: "workspace-write" as const,
        codex: {},
        authMode: "subscription" as const,
        authState: "configured" as const,
        authReadiness: { status: "ready" as const, code: null, hint: null },
        isolationState: "enforced" as const,
        schemaVersion: 2 as const,
      },
      preparedDefinition: AgentDefinitionSnapshot = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: definition.instanceId,
        installationId: installation.installationId,
        kindId: "codex",
        providerId: "openai",
        model: "codex-model",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      };
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined,
      providerPid = 0,
      oldAuthority: ReturnType<typeof openPersistentWriterEpoch> | undefined,
      newAuthority: ReturnType<typeof openPersistentWriterEpoch> | undefined,
      cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      try {
        writeFileSync(release, "release");
      } catch (error) {
        consumeKnownError(error);
      }
      await cell?.close();
      cell = undefined;
      oldAuthority?.close();
      oldAuthority = undefined;
      newAuthority?.close();
      newAuthority = undefined;
      if (providerPid > 0)
        try {
          process.kill(providerPid, "SIGTERM");
        } catch (error) {
          consumeKnownError(error);
        }
      removeTempRepository(parent);
    };
    t.after(cleanup);
    try {
      initIngressRepo(root, 4309);
      const writerEpochStateRoot = path.join(parent, "writer-epochs");
      const oldAuthorityInstance = openPersistentWriterEpoch({
        stateRoot: writerEpochStateRoot,
        holderId: "daemon-old",
      });
      oldAuthority = oldAuthorityInstance;
      const oldLease = oldAuthorityInstance.acquire(repoId, readLedgerWriterEpoch(repoId, root)),
        oldFence: WriterEpochFenceDescriptor = {
          schema: "harness-writer-epoch-fence/v1",
          stateRoot: writerEpochStateRoot,
          repoId,
          holderId: oldLease.holderId,
          epoch: oldLease.epoch,
        },
        actor = { principal: { personId: "person-re-adopt" }, executor: null },
        oldBinding = withPolicyGroup(
          {
            actor,
            source: "local" as const,
            writerEpoch: oldLease.epoch,
            writerEpochFence: oldFence,
            withWriterEpochFence: <T>(operation: () => T) =>
              oldAuthority!.withAppendFence(repoId, oldLease.epoch, oldLease.holderId, operation),
          },
          "admin",
        ),
        open = (ownerId: string, defaultWriterEpochFence: WriterEpochFenceDescriptor) =>
          openRepoCell({
            repoId: workspaceId(repoId),
            rootDir: canonicalRoot(root),
            ownerId,
            defaultWriterEpochFence,
            identitySession: async () => oldBinding.identityAuthorization.session,
            runtimeDaemonRoute: {
              userRoot: path.join(parent, "daemon-user"),
              daemonId: "runtime-re-adopt-test",
              endpoint: path.join(parent, "daemon.sock"),
            },
            runtimeInstances: () => [definition],
            prepareRuntimeLaunch: async (_instanceId, request) => ({
              definition: preparedDefinition,
              installation,
              executablePath,
              args: ["exec", "--json", "--model", "codex-model", "-"],
              env: process.env,
              cwd: request.cwd,
              prompt: request.prompt,
            }),
          });
      assert.equal(oldLease.epoch, 1);
      cell = await open("re-adopt-before", oldFence);
      const receipt = await cell.spawnRuntime(
        {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Stay alive across restart",
          taskId: null,
          dispatchKey: "re-adopt",
        },
        oldBinding,
      );
      providerPid = await eventuallyValue(() => {
        try {
          const value = Number(readFileSync(pidFile, "utf8"));
          return Number.isInteger(value) && value > 0 ? value : null;
        } catch {
          return null;
        }
      });
      await eventually(() => dispatchText(root, String(receipt.dispatchId)).includes("provider-re-adopt-session"));
      const firstDispatchPath = path.join(
          root,
          ".harness",
          "runtime",
          "dispatches",
          `${String(receipt.dispatchId)}.jsonl`,
        ),
        firstDispatchLines = readFileSync(firstDispatchPath, "utf8").trimEnd().split(/\r?\n/u),
        firstHeader = JSON.parse(firstDispatchLines[0]!) as Record<string, unknown>;
      assert.equal(Object.hasOwn(firstHeader.binding as object, "writerEpoch"), false);
      assert.equal(Object.hasOwn(firstHeader.binding as object, "writerEpochFence"), false);
      firstDispatchLines[0] = JSON.stringify({
        ...firstHeader,
        binding: {
          ...(firstHeader.binding as Record<string, unknown>),
          writerEpoch: oldLease.epoch,
          writerEpochFence: oldFence,
        },
      });
      writeFileSync(firstDispatchPath, `${firstDispatchLines.join("\n")}\n`);
      const reAdoptHostPid = await eventuallyValue(() => {
        const started = dispatchText(root, String(receipt.dispatchId))
          .trim()
          .split(/\r?\n/u)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .find((record) => record.kind === "process_started");
        return Number.isInteger(started?.pid) && Number(started?.pid) > 0 ? Number(started?.pid) : null;
      });
      await cell.close();
      cell = undefined;
      assert.doesNotThrow(() => process.kill(providerPid, 0), "repo-cell close must not terminate its runtime worker");
      const newAuthorityInstance = openPersistentWriterEpoch({
        stateRoot: writerEpochStateRoot,
        holderId: "daemon-new",
      });
      newAuthority = newAuthorityInstance;
      const newLease = newAuthorityInstance.acquire(repoId, readLedgerWriterEpoch(repoId, root)),
        newFence: WriterEpochFenceDescriptor = {
          schema: "harness-writer-epoch-fence/v1",
          stateRoot: writerEpochStateRoot,
          repoId,
          holderId: newLease.holderId,
          epoch: newLease.epoch,
        },
        newBinding = withPolicyGroup(
          {
            actor,
            source: "local" as const,
            writerEpoch: newLease.epoch,
            writerEpochFence: newFence,
            withWriterEpochFence: <T>(operation: () => T) =>
              newAuthority!.withAppendFence(repoId, newLease.epoch, newLease.holderId, operation),
          },
          "admin",
        );
      assert.equal(newLease.epoch, 2);
      cell = await open("re-adopt-after", newFence);
      await assert.rejects(
        cell.run(
          { kind: "task-create", taskId: "task-stale-runtime-writer", title: "stale runtime writer" },
          oldBinding,
        ),
        (error: unknown) => (error as { readonly code?: string }).code === "writer_epoch_stale",
      );
      const liveProjection = makeTaskProjection({
        rootDir: root,
        projectionPath: path.join(parent, "runtime-re-adopt-live-before-exit.sqlite"),
        eventStore: makeTaskEventReader({ repoId, rootDir: root }),
      });
      liveProjection.catchUp();
      const adopted = liveProjection.readRuntimeSession(String(receipt.runtimeSessionId))!;
      liveProjection.close();
      assert.deepEqual({ liveness: adopted.liveness, outcome: adopted.outcome }, { liveness: "live", outcome: null });
      assert.doesNotThrow(() => process.kill(reAdoptHostPid, 0), "adopted runtime worker must still be alive");
      writeFileSync(release, "release");
      await eventually(() =>
        makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.some(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === receipt.runtimeSessionId,
          ),
      );
      const projection = makeTaskProjection({
        rootDir: root,
        projectionPath: path.join(parent, "runtime-re-adopt-live-observer.sqlite"),
        eventStore: makeTaskEventReader({ repoId, rootDir: root }),
      });
      projection.catchUp();
      const settled = projection.readRuntimeSession(String(receipt.runtimeSessionId))!;
      projection.close();
      const dispatch = readDispatchStream(root, String(receipt.dispatchId)),
        sessionEvents = makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.filter((event) => event.payload.runtimeSessionId === receipt.runtimeSessionId)
          .map((event) => ({ type: event.type, payload: event.payload }));
      assert.deepEqual(
        {
          liveness: settled.liveness,
          outcome: settled.outcome,
          exitCode: settled.exitCode,
        },
        { liveness: "exited", outcome: "succeeded", exitCode: 0 },
        `re-adopted dispatch: ${JSON.stringify({
          process: dispatch?.process,
          terminalOutcome: dispatch?.terminalOutcome?.payload,
          records: dispatch?.records.map(({ kind }) => kind),
          events: sessionEvents,
        })}`,
      );
      assert.match(String(settled.resultRef), /^artifact:runtime-result\/sha256\//u);
      await eventually(() => {
        try {
          process.kill(reAdoptHostPid, 0);
          return false;
        } catch {
          return true;
        }
      });
      assert.match(dispatchText(root, String(receipt.dispatchId)), /survived daemon restart/u);
      rmSync(release, { force: true });
      const absentReceipt = await cell.spawnRuntime(
        {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Exit while daemon is absent",
          taskId: null,
          dispatchKey: "re-adopt-absent-exit",
        },
        newBinding,
      );
      providerPid = await eventuallyValue(() => {
        try {
          const value = Number(readFileSync(pidFile, "utf8"));
          return Number.isInteger(value) && value > 0 && value !== providerPid ? value : null;
        } catch {
          return null;
        }
      });
      await eventually(() =>
        dispatchText(root, String(absentReceipt.dispatchId)).includes("provider-re-adopt-session"),
      );
      await cell.close();
      cell = undefined;
      writeFileSync(release, "release");
      await eventually(() => dispatchText(root, String(absentReceipt.dispatchId)).includes('"kind":"process_exit"'));
      cell = await open("re-adopt-dead", newFence);
      await eventually(() =>
        makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.some(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === absentReceipt.runtimeSessionId,
          ),
      );
      const reopenedProjection = makeTaskProjection({
        rootDir: root,
        projectionPath: path.join(parent, "runtime-re-adopt-dead-observer.sqlite"),
        eventStore: makeTaskEventReader({ repoId, rootDir: root }),
      });
      reopenedProjection.catchUp();
      const daemonlessSettlement = reopenedProjection.readRuntimeSession(String(absentReceipt.runtimeSessionId))!;
      reopenedProjection.close();
      assert.deepEqual(
        {
          liveness: daemonlessSettlement.liveness,
          outcome: daemonlessSettlement.outcome,
          exitCode: daemonlessSettlement.exitCode,
        },
        { liveness: "exited", outcome: "succeeded", exitCode: 0 },
      );
      assert.match(String(daemonlessSettlement.resultRef), /^artifact:runtime-result\/sha256\//u);
      const nextReceipt = await cell.spawnRuntime(
        {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Dispatch after runtime adoption",
          taskId: null,
          dispatchKey: "re-adopt-next-dispatch",
        },
        newBinding,
      );
      assert.equal(typeof nextReceipt.dispatchId, "string");
      await eventually(() =>
        makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.some(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === nextReceipt.runtimeSessionId,
          ),
      );

      const taskId = "task-runtime-lost",
        executionId = "execution-runtime-lost",
        binding = withPolicyGroup(
          {
            actor,
            source: "local" as const,
          },
          "admin",
        );
      const taskCreateReceipt = await cell.run({ kind: "task-create", taskId, title: "Runtime Lost" }, binding);
      assert.equal(taskCreateReceipt.outcome, "applied", JSON.stringify(taskCreateReceipt));
      await waitForFixturePublication(cell, taskCreateReceipt.opId, binding);
      await realizeTaskPlanFixture(
        root,
        String((taskCreateReceipt as Record<string, unknown>).packagePath),
        (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
        "Runtime Lost",
      );
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied");
      rmSync(release, { force: true });
      rmSync(pidFile, { force: true });
      const lostReceipt = await cell.spawnRuntime(
        {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Lose the worker host while the daemon is absent",
          taskId,
          dispatchKey: "re-adopt-lost",
        },
        binding,
      );
      providerPid = await eventuallyValue(() => {
        try {
          const value = Number(readFileSync(pidFile, "utf8"));
          return Number.isInteger(value) && value > 0 ? value : null;
        } catch {
          return null;
        }
      });
      const lostDispatchId = String(lostReceipt.dispatchId);
      await eventually(() => dispatchText(root, lostDispatchId).includes("provider-re-adopt-session"));
      const hostPid = await eventuallyValue(() => {
        const started = dispatchText(root, lostDispatchId)
          .trim()
          .split(/\r?\n/u)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .find((record) => record.kind === "process_started");
        return Number.isInteger(started?.pid) && Number(started?.pid) > 0 ? Number(started?.pid) : null;
      });
      await cell.close();
      cell = undefined;
      process.kill(hostPid, "SIGKILL");
      try {
        process.kill(providerPid, "SIGKILL");
      } catch (error) {
        consumeKnownError(error);
      }
      await eventuallyValue(() => {
        try {
          process.kill(hostPid, 0);
          return null;
        } catch {
          return true;
        }
      });
      cell = await open("re-adopt-lost", newFence);
      const lostOutcomeEvent = await eventuallyValue(
        () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === lostReceipt.runtimeSessionId,
            ) ?? null,
      );
      rmSync(path.join(root, ".harness", "runtime", "dispatches", "runtime-sessions.json"), { force: true });
      const lostDispatches = await cell.read("repo.task.dispatches", { taskId }),
        lostRow = lostDispatches.dispatches.find((row) => row.dispatchId === lostDispatchId),
        lostSession = (() => {
          const lostProjection = makeTaskProjection({
            rootDir: root,
            projectionPath: path.join(parent, "runtime-re-adopt-lost-observer.sqlite"),
            eventStore: makeTaskEventReader({ repoId, rootDir: root }),
          });
          try {
            lostProjection.catchUp();
            assert.ok(lostProjection.readCut().watermark >= lostOutcomeEvent.workspaceRevision);
            return lostProjection.readRuntimeSession(String(lostReceipt.runtimeSessionId))!;
          } finally {
            lostProjection.close();
          }
        })();
      assert.ok(lostRow, "lost dispatch row missing after daemon restart");
      // Public dispatch status comes from the canonical lifecycle outcome.
      assert.deepEqual(
        {
          status: lostRow.status,
          outcome: lostRow.outcome,
          exitCode: lostRow.exitCode,
          resultRef: lostRow.resultRef,
          liveness: lostSession.liveness,
        },
        {
          status: "unknown",
          outcome: "unknown",
          exitCode: null,
          resultRef: lostSession.resultRef,
          liveness: "exited",
        },
      );
    } finally {
      await cleanup();
    }
  },
);

test(
  "a native worker-host lost without process_exit settles and wakes the runtime wait",
  {
    skip: process.platform === "win32" ? "requires POSIX SIGKILL kill point semantics" : false,
  },
  async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-re-adopt-")),
      root = path.join(parent, "repo"),
      release = path.join(parent, "release"),
      pidFile = path.join(parent, "provider.pid"),
      repoId = "runtime-re-adopt",
      executablePath = writeProviderExecutable(
        path.join(parent, "re-adopt-provider.mjs"),
        `import fs from "node:fs";\nconst prompt = fs.readFileSync(0, "utf8");\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nconsole.log(JSON.stringify({ type: "thread.started", thread_id: "provider-re-adopt-session" }));\nif (prompt.includes("result-before-loss")) console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })); const timer = setInterval(() => { if (!fs.existsSync(${JSON.stringify(release)})) return; clearInterval(timer); console.log(JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", changes: [{ path: "result.txt", kind: "add" }], status: "completed" } })); console.log(JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "survived daemon restart" } })); console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })); }, 10);\n`,
      ),
      installation = installationFixture("codex", executablePath),
      definition = {
        instanceId: "codex-re-adopt",
        name: "Codex Re-adopt",
        kindId: "codex" as const,
        installationId: installation.installationId,
        providerId: "openai",
        models: ["codex-model"],
        defaultModel: "codex-model",
        enabled: true,
        permissionMode: "workspace-write" as const,
        codex: {},
        authMode: "subscription" as const,
        authState: "configured" as const,
        authReadiness: { status: "ready" as const, code: null, hint: null },
        isolationState: "enforced" as const,
        schemaVersion: 2 as const,
      },
      preparedDefinition: AgentDefinitionSnapshot = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: definition.instanceId,
        installationId: installation.installationId,
        kindId: "codex",
        providerId: "openai",
        model: "codex-model",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      };
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined,
      providerPid = 0,
      oldAuthority: ReturnType<typeof openPersistentWriterEpoch> | undefined;
    try {
      initIngressRepo(root, 4309);
      const writerEpochStateRoot = path.join(parent, "writer-epochs");
      const oldAuthorityInstance = openPersistentWriterEpoch({
        stateRoot: writerEpochStateRoot,
        holderId: "daemon-old",
      });
      oldAuthority = oldAuthorityInstance;
      const oldLease = oldAuthorityInstance.acquire(repoId, readLedgerWriterEpoch(repoId, root)),
        oldFence: WriterEpochFenceDescriptor = {
          schema: "harness-writer-epoch-fence/v1",
          stateRoot: writerEpochStateRoot,
          repoId,
          holderId: oldLease.holderId,
          epoch: oldLease.epoch,
        },
        actor = { principal: { personId: "person-re-adopt" }, executor: null },
        oldBinding = withPolicyGroup(
          {
            actor,
            source: "local" as const,
            writerEpoch: oldLease.epoch,
            writerEpochFence: oldFence,
            withWriterEpochFence: <T>(operation: () => T) =>
              oldAuthority!.withAppendFence(repoId, oldLease.epoch, oldLease.holderId, operation),
          },
          "admin",
        ),
        open = (ownerId: string, defaultWriterEpochFence: WriterEpochFenceDescriptor) =>
          openRepoCell({
            repoId: workspaceId(repoId),
            rootDir: canonicalRoot(root),
            ownerId,
            defaultWriterEpochFence,
            identitySession: async () => oldBinding.identityAuthorization.session,
            runtimeDaemonRoute: {
              userRoot: path.join(parent, "daemon-user"),
              daemonId: "runtime-re-adopt-test",
              endpoint: path.join(parent, "daemon.sock"),
            },
            runtimeInstances: () => [definition],
            prepareRuntimeLaunch: async (_instanceId, request) => ({
              definition: preparedDefinition,
              installation,
              executablePath,
              args: ["exec", "--json", "--model", "codex-model", "-"],
              env: process.env,
              cwd: request.cwd,
              prompt: request.prompt,
            }),
          });
      assert.equal(oldLease.epoch, 1);
      cell = await open("re-adopt-before", oldFence);

      for (const [afterResult, adopted] of [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ]) {
        const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: afterResult ? "result-before-loss" : "loss-before-result",
            taskId: null,
            dispatchKey: `host-loss-${afterResult}-${adopted}`,
          },
          oldBinding,
        );
        const dispatchId = String(receipt.dispatchId);
        await eventually(() => dispatchText(root, dispatchId).includes("provider-re-adopt-session"));
        providerPid = Number(readFileSync(pidFile, "utf8"));
        if (afterResult) await eventually(() => dispatchText(root, dispatchId).includes("turn.completed"));
        const hostPid = readDispatchStream(root, dispatchId)!.process!.pid;
        assert.equal(readDispatchStream(root, dispatchId)!.process!.exited, false);
        if (adopted) {
          await cell.close();
          cell = await open(`loss-observer-${afterResult}`, oldFence);
        }
        let waitReturned = false;
        const wait = cell.awaitRuntimeOutcome(String(receipt.runtimeSessionId)).then(() => {
          waitReturned = true;
        });
        process.kill(hostPid, "SIGKILL");
        await eventually(() => waitReturned);
        await wait;
        const session = (() => {
          const projection = makeTaskProjection({
            rootDir: root,
            projectionPath: path.join(parent, `runtime-host-loss-${afterResult}-${adopted}-observer.sqlite`),
            eventStore: makeTaskEventReader({ repoId, rootDir: root }),
          });
          try {
            projection.catchUp();
            return projection.readRuntimeSession(String(receipt.runtimeSessionId))!;
          } finally {
            projection.close();
          }
        })();
        assert.deepEqual(
          { liveness: session.liveness, outcome: session.outcome, exitCode: session.exitCode },
          { liveness: "exited", outcome: "unknown", exitCode: null },
        );
        try {
          process.kill(providerPid, "SIGKILL");
        } catch (error) {
          consumeKnownError(error);
        }
        providerPid = 0;
      }
    } finally {
      await cell?.close();
      oldAuthority?.close();
      if (providerPid > 0)
        try {
          process.kill(providerPid, "SIGKILL");
        } catch (error) {
          consumeKnownError(error);
        }
      removeTempRepository(parent);
    }
  },
);

test("runtime exit notification records a bounded timeout", { timeout: 300_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-exit-notification-")),
    executablePath = writeProviderExecutable(
      path.join(root, "hold-notification.mjs"),
      "setInterval(() => undefined, 1_000)\n",
    ),
    records: Array<Record<string, unknown>> = [];
  try {
    launchExitNotification({
      command: executablePath,
      cwd: root,
      stream: {
        appendExitNotification: (value, occurredAt) => records.push({ ...value, occurredAt }),
      },
      payload: {
        schema: "runtime-session-exited/v1",
        runtimeSessionId: "runtime-timeout",
        outcome: "succeeded",
        exitCode: 0,
        nextAction: "ha runtime status runtime-timeout --wait",
      },
      now: () => "2026-08-23T00:00:00.000Z",
      timeoutMs: 50,
    });
    const finished = await eventuallyValue(() => records.find((record) => record.phase === "finished") ?? null);
    assert.deepEqual(
      records.map(({ phase, started, exitCode, timedOut }) => ({
        phase,
        started,
        exitCode,
        timedOut,
      })),
      [
        { phase: "started", started: true, exitCode: null, timedOut: false },
        { phase: "finished", started: true, exitCode: null, timedOut: true },
      ],
    );
    assert.equal(finished.occurredAt, "2026-08-23T00:00:00.000Z");
  } finally {
    removeTempRepository(root);
  }
});

test(
  "a real dispatch that stops for an owner ruling settles awaiting_ruling and shows the ask in the agenda",
  { timeout: 300_000 },
  async () => {
    // The production shape measured on task_936005e1: the worker writes its ruling artifact into the
    // task package, no doc sync publishes it, and the provider exits non-zero. These assertions drive
    // the real settlement, the single archive publication, and the real dispatch/agenda reads.
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-ruling-dispatch-")),
      root = path.join(parent, "repo"),
      uid = process.getuid?.() ?? 0,
      question = "low 档含 GUI 改动时，是否仍必须通过 GUI 行为验收？",
      options = ["保留 GUI 验收（推荐）", "low 档不要求 GUI 验收"],
      rulingBody =
        `---\nruling: awaiting\nquestion: ${question}\noptions:\n` +
        `${options.map((option) => `  - ${option}`).join("\n")}\n---\n\n${question}\n`,
      executablePath = writeProviderExecutable(
        path.join(parent, "ruling-provider.mjs"),
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          'let prompt = "";',
          "for await (const chunk of process.stdin) prompt += chunk;",
          // The dispatch id is rendered into every mission; the prompt names the package the worker
          // must write into, exactly as the mission's ruling channel does.
          "const dispatchId = prompt.match(/(dispatch_[a-f0-9]{24})/u)?.[1];",
          "const packagePath = prompt.match(/^package: (\\S+)$/mu)?.[1];",
          `if (dispatchId && packagePath) { const target = path.join(process.cwd(), "harness", packagePath, "artifacts", "rulings", dispatchId + ".md"); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, ${JSON.stringify(rulingBody)}); }`,
          'process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "provider-ruling" }) + "\\n");',
          `process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: ${JSON.stringify(question)} } }) + "\\n");`,
          'process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");',
          "process.exitCode = 2;",
        ].join("\n"),
      ),
      installation = installationFixture("codex", executablePath);
    try {
      mkdirSync(root);
      initIngressRepo(root, uid);
      const cell = await openRepoCell({
        repoId: workspaceId("runtime-ruling-dispatch"),
        rootDir: canonicalRoot(root),
        ownerId: "ruling-dispatch-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user"),
          daemonId: "ruling-dispatch-test",
          endpoint: path.join(root, ".daemon-user", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Codex Ruling",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => ({
          definition,
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: process.env,
          cwd: request.cwd,
          prompt: request.prompt,
        }),
      });
      try {
        const taskId = "task-runtime-ruling-dispatch",
          binding = withPolicyGroup(
            { actor: { principal: { personId: "person-attached-tail" }, executor: null }, source: "local" as const },
            "admin",
          );
        const created = await cell.run({ kind: "task-create", taskId, title: "Ruling dispatch" }, binding);
        assert.equal(created.outcome, "applied");
        await waitForFixturePublication(cell, created.opId, binding);
        const packagePath = String((created as Record<string, unknown>).packagePath);
        await realizeTaskPlanFixture(
          root,
          packagePath,
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Ruling dispatch",
        );
        assert.equal((await cell.run({ kind: "task-start", taskId }, binding)).outcome, "applied");
        const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: `Ask for a ruling and stop.\npackage: ${packagePath}\nruling artifact: artifacts/rulings/__HARNESS_DISPATCH_ID__.md`,
            taskId,
            dispatchKey: "ruling-dispatch",
          },
          binding,
        );
        const settled = await eventuallyValue(async () => {
          const read = await cell.read("repo.agentRuntime.sessions.read", {
            runtimeSessionId: String(receipt.runtimeSessionId),
          });
          return read.session.activity.outcome === null ? null : read;
        });
        assert.equal(settled.session.activity.outcome, "stopped", JSON.stringify(settled));
        const dispatches = await cell.read("repo.task.dispatches", { taskId }, binding),
          row = dispatches.dispatches.find(({ dispatchId }) => dispatchId === String(receipt.dispatchId));
        assert.equal(row?.classification, "awaiting_ruling", JSON.stringify(dispatches));
        assert.equal(dispatches.dispatches.length, 1, "an owner ruling must not trigger incident redispatch");
        assert.deepEqual(row?.ruling, {
          question,
          options,
          path: `${packagePath}/artifacts/rulings/${String(receipt.dispatchId)}.md`,
        });
        assert.match(settled.result?.text ?? "", new RegExp(`Awaiting owner ruling: ${question}`, "u"));
        for (const option of options) assert.match(settled.result?.text ?? "", new RegExp(option, "u"));
        const agenda = await cell.read("repo.agenda.read", { limit: 50 }),
          rulingRow = (agenda.awaitingRuling ?? []).find(({ dispatchId }) => dispatchId === String(receipt.dispatchId));
        assert.equal(rulingRow?.attention, "question");
        assert.equal(rulingRow?.question, question, JSON.stringify(agenda.awaitingRuling));
        assert.deepEqual(rulingRow?.options, options);
        assert.equal(rulingRow?.executionId, row?.executionId);
        assert.equal(rulingRow?.rulingPath, `${packagePath}/artifacts/rulings/${String(receipt.dispatchId)}.md`);
        assert.equal(
          agenda.attentionItems.some(
            ({ kind, ref }) => kind === "ruling" && ref === `dispatch/${String(receipt.dispatchId)}`,
          ),
          true,
          JSON.stringify(agenda.attentionItems),
        );
        assert.match(agenda.summary, /待你处理 \(1\)/u);
        assert.match(agenda.summary, new RegExp(question, "u"));
        const settledProjection = makeTaskProjection({
          rootDir: root,
          projectionPath: path.join(root, ".harness/cache/runtime-ruling-observer.sqlite"),
          eventStore: makeTaskEventReader({ repoId: "runtime-ruling-dispatch", rootDir: root }),
        });
        try {
          settledProjection.catchUp();
          const settledTask = settledProjection.read(taskId).snapshot;
          assert.equal(settledTask.task?.status, "blocked", "owner ruling must park the task visibly");
          assert.equal(settledTask.lease, null, "owner ruling must release the runtime lease before blocking");
        } finally {
          settledProjection.close();
        }
        const resumed = await cell.run(
          { kind: "task-transition", taskId, status: "active", reason: "Owner completed the ruling." },
          binding,
        );
        assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
        const continued = await cell.run({ kind: "task-start", taskId, executionId: row?.executionId }, binding);
        assert.equal(continued.outcome, "applied", JSON.stringify(continued));
        assert.equal(
          (await cell.run({ kind: "task-release", taskId }, binding)).outcome,
          "applied",
          "CEO must be able to release the resumed execution",
        );
        const published = readFileSync(
          path.join(root, "harness", packagePath, "artifacts", "rulings", `${String(receipt.dispatchId)}.md`),
          "utf8",
        );
        assert.equal(published, rulingBody, "the published artifact is the exact ask the worker wrote");
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(parent);
    }
  },
);

function initIngressRepo(root: string, uid: number): void {
  mkdirSync(path.join(root, "harness"), { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.name", "Spawn Test");
  git(root, "config", "user.email", "spawn@example.invalid");
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: runtime-spawn-ingress\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  writeFileSync(
    path.join(root, "harness/people.yaml"),
    `${JSON.stringify({ schema: "harness-people/v1", people: [{ personId: "owner", displayName: "Owner", roles: ["owner"], credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(uid) }] }], roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write"] }] }, null, 2)}\n`,
  );
  git(root, "add", "harness");
  git(root, "commit", "-qm", "fixture");
}

async function eventually(check: () => boolean | Promise<boolean>, signal?: AbortSignal): Promise<void> {
  await eventuallyValue(async () => ((await check()) ? true : null), signal);
}
async function eventuallyValue<T>(read: () => T | null | Promise<T | null>, signal?: AbortSignal): Promise<T> {
  for (;;) {
    signal?.throwIfAborted();
    const value = await read();
    if (value !== null) return value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

// Consolidated verbatim from packages/daemon/test/runtime-worker-detachment.integration.test.ts
describe("runtime-worker-detachment", () => {
  test(
    "a launcher can exit while its detached runtime host continues",
    {
      skip: process.platform === "win32" ? "requires POSIX detached process-group semantics" : false,
      timeout: 60_000,
    },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-detached-runtime-"));
      const dispatchId = "dispatch_111111111111111111111111";
      const streamRoot = path.join(parent, ".harness", "runtime", "dispatches");
      mkdirSync(streamRoot, { recursive: true });
      writeFileSync(path.join(streamRoot, `${dispatchId}.jsonl`), "{}\n");
      const script = path.join(parent, "launcher.mjs");
      const moduleUrl = pathToFileURL(path.resolve("packages/daemon/src/daemon-host/runtime-spawn-process.ts")).href;
      writeFileSync(
        script,
        `import { launchNative } from ${JSON.stringify(moduleUrl)};\nimport { watch, existsSync } from "node:fs";\nconst ready = ${JSON.stringify(path.join(parent, "provider-ready"))};\nconst runtime = launchNative({ executablePath: process.execPath, args: ["-e", 'process.stdin.resume(); process.stdin.once("end", () => require("fs").writeFileSync(process.argv[1], "ready")); setInterval(() => {}, 1000)', ready], env: process.env, cwd: ${JSON.stringify(parent)}, prompt: "hold" }, { rootDir: ${JSON.stringify(parent)}, dispatchId: ${JSON.stringify(dispatchId)} });\nawait new Promise(resolve => { const watcher = watch(${JSON.stringify(parent)}, () => { if (existsSync(ready)) { watcher.close(); resolve(); } }); if (existsSync(ready)) { watcher.close(); resolve(); } });\nprocess.stdout.write(String(runtime.pid) + "\\n");\n`,
      );
      const launcher = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
      let workerPid = 0;
      try {
        const [chunk] = await once(launcher.stdout!, "data");
        workerPid = Number(String(chunk).trim());
        assert.ok(workerPid > 0);
        const closed = once(launcher, "exit");
        const [code] = await closed;
        assert.equal(code, 0);
        assert.doesNotThrow(() => process.kill(workerPid, 0));
      } finally {
        launcher.kill("SIGKILL");
        if (workerPid) terminateWorker(workerPid);
        removeTempRepository(parent);
      }
    },
  );

  function terminateWorker(pid: number): void {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
});

// Consolidated verbatim from packages/daemon/test/runtime-spawn-windows-cmd.integration.test.ts
describe("runtime-spawn-windows-cmd", () => {
  // The only environment that can adjudicate cmd.exe's two parsing layers (cmd /c plus the
  // batch %* re-parse inside an npm-style shim) is real Windows; the encoder's contract is
  // pinned cross-platform in kernel/test/store/cmd-command-line.test.ts.
  const windowsOnly =
    process.platform === "win32" ? false : "requires cmd.exe batch argument semantics through a .cmd shim";

  test(
    "a hostile prompt rides through a .cmd shim verbatim without executing commands",
    { skip: windowsOnly },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-%PATH%-"));
      try {
        const received = path.join(parent, "argv.json"),
          marker = path.join(parent, "injected.txt"),
          shim = writeProviderExecutable(
            path.join(parent, "hostile-stub.mjs"),
            `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.STUB_ARGV, JSON.stringify(process.argv.slice(2)));\n`,
          ),
          // If cmd ever executed part of this argument, `echo` would create the marker file.
          hostile = `say " & echo pwned > ${marker} & " and %PATH% and ^`,
          invocation = cmdShellInvocation(shim, ["--prompt", hostile], process.env);
        assert.equal(invocation.windowsVerbatimArguments, true);
        await new Promise<void>((resolve, reject) => {
          const child = spawn(invocation.command, invocation.args, {
            cwd: parent,
            env: { ...process.env, STUB_ARGV: received },
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
            windowsVerbatimArguments: true,
          });
          child.stderr?.setEncoding("utf8");
          child.stderr?.on("data", (chunk: string) => process.stderr.write(chunk));
          child.once("error", reject);
          child.once("close", () => resolve());
        });
        const argv = JSON.parse(readFileSync(received, "utf8")) as string[];
        assert.deepEqual(argv, ["--prompt", hostile]);
        assert.equal(existsSync(marker), false, "no part of the prompt may execute as a cmd command");
      } finally {
        removeTempRepository(parent);
      }
    },
  );
});
