// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  withPolicyGroup,
  grantTestPolicyGroups,
  policyTestCenter,
  provisionPolicyTestRepository,
} from "./keycloak-policy.fixtures.ts";
import { eventually } from "./schedule-actions.fixtures.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";
import { operationId } from "../src/daemon-host/repo-cell-proof.ts";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const settlementActor = withPolicyGroup(
  {
    actor: { principal: { personId: "schedule-settlement-operator" }, executor: null },
    source: "local" as const,
  },
  "contributor",
);
const settlementRuntimeDefinition: AgentDefinitionSnapshot = {
  schema: "agent-definition-snapshot/v1",
  configVersion: 1,
  instanceId: "codex-schedule-settlement",
  installationId: "installation-schedule-settlement",
  kindId: "codex",
  providerId: "openai",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  endpointKind: "official",
  baseUrlHash: null,
  authMode: "subscription",
};

test(
  "runtime attempt-terminal asynchronously settles the claimed Schedule occurrence",
  { timeout: 300_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-runtime-settlement-")),
      repoId = workspaceId("schedule-runtime-settlement"),
      scheduleId = "settlement-probe";
    let output: ((chunk: string) => void) | null = null,
      exit: ((code: number | null) => void) | null = null;
    const prompts: string[] = [];
    try {
      grantTestPolicyGroups([settlementActor.actor.principal.personId], "admin");
      git(root, "init", "-q");
      git(root, "config", "user.name", "Schedule Settlement Test");
      git(root, "config", "user.email", "schedule-settlement@example.invalid");
      git(root, "commit", "--allow-empty", "-qm", "base");
      const writerStateRoot = path.join(root, ".daemon", "fleet"),
        holderId = "schedule-settlement-test",
        writerEpoch = openPersistentWriterEpoch({ stateRoot: writerStateRoot, holderId }),
        lease = writerEpoch.acquire(repoId);
      writerEpoch.close();
      provisionPolicyTestRepository(repoId);
      const cell = await openRepoCell({
        authorizationCenter: policyTestCenter,
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: holderId,
        defaultWriterEpochFence: {
          schema: "harness-writer-epoch-fence/v1",
          stateRoot: writerStateRoot,
          repoId,
          epoch: lease.epoch,
          holderId,
        },
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon"),
          daemonId: "schedule-settlement-test",
          endpoint: path.join(root, ".daemon", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: settlementRuntimeDefinition.instanceId,
            name: "Schedule Settlement Codex",
            kindId: settlementRuntimeDefinition.kindId,
            installationId: settlementRuntimeDefinition.installationId,
            providerId: settlementRuntimeDefinition.providerId,
            models: [settlementRuntimeDefinition.model],
            defaultModel: settlementRuntimeDefinition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {},
            authMode: settlementRuntimeDefinition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => {
          prompts.push(request.prompt);
          return {
            definition: settlementRuntimeDefinition,
            installation: {
              installationId: settlementRuntimeDefinition.installationId,
              kindId: settlementRuntimeDefinition.kindId,
              executablePath: "/opt/test/codex",
              version: "1.0.0",
              observedAt: "2026-08-27T00:00:00.000Z",
            },
            executablePath: "/opt/test/codex",
            args: [],
            env: {},
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
        runtimeLaunch: (_prepared, persistence) => {
          recordStoppedFixtureContainment(persistence, 4343);
          return {
            pid: 4343,
            onOutput: (listener) => {
              output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              exit = listener;
            },
            terminate: () => undefined,
          };
        },
      });
      try {
        assert.equal(
          (
            await cell.run(
              {
                kind: "agent-install",
                declaration: {
                  schema: "agent-declaration/v1",
                  id: "settlement-agent",
                  name: "Settlement Agent",
                  instructions: "Complete the Schedule settlement probe.",
                  runtimes: [{ type: "codex" }],
                },
              },
              settlementActor,
            )
          ).outcome,
          "applied",
        );
        assert.equal(
          (
            await cell.run(
              {
                kind: "schedule-create",
                scheduleId,
                name: "Settlement probe",
                mode: "detect",
                everyMs: 300_000,
                agentId: "settlement-agent",
                mission: "Finish successfully so the occurrence can settle.",
                idempotencyKey: "create-settlement-probe",
              },
              settlementActor,
            )
          ).outcome,
          "applied",
        );
        const started = await cell.run(
          { kind: "schedule-run-now", scheduleId, idempotencyKey: "run-settlement-probe" },
          settlementActor,
        );
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        const inFlight = await listedSettlementSchedule(cell, scheduleId),
          dispatchId = inFlight.status.activeRun?.dispatchId,
          runtimeSessionId = inFlight.status.activeRun?.runtimeSessionId;
        assert.equal(typeof dispatchId, "string");
        assert.equal(typeof runtimeSessionId, "string");
        assert.equal(inFlight.status.lastRun, null);

        output?.(
          `${JSON.stringify({ type: "thread.started", thread_id: "schedule-settlement" })}\n` +
            `${JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", status: "completed" } })}\n` +
            `${JSON.stringify({
              type: "item.completed",
              item: {
                id: "message",
                type: "agent_message",
                text: "not completed\n\nHARNESS-OUTCOME: failed",
              },
            })}\n` +
            `${JSON.stringify({ type: "turn.completed" })}\n`,
        );
        exit?.(0);

        await eventually(async () => {
          const schedule = await listedSettlementSchedule(cell, scheduleId);
          return schedule.status.activeRun === null && schedule.status.lastRun?.outcome === "failed";
        }, "failed runtime attempt to settle the Schedule occurrence");
        assert.equal(prompts[0]?.endsWith("HARNESS-OUTCOME: failed"), true);
        const events = makeTaskEventReader({ repoId, rootDir: root }).read().events,
          claimIndex = events.findIndex((event) => event.type === "schedule_occurrence_claimed"),
          dispatchIndex = events.findIndex((event) => event.type === "runtime_dispatch_requested"),
          terminalIndex = events.findIndex((event) => event.type === "runtime_session_outcome_observed"),
          settleIndex = events.findIndex((event) => event.type === "schedule_run_settled"),
          settlement = events[settleIndex];
        assert.equal(claimIndex < dispatchIndex && dispatchIndex < terminalIndex && terminalIndex < settleIndex, true);
        assert.equal(
          settlement?.opId,
          operationId(
            {
              kind: "schedule-settle",
              scheduleId,
              idempotencyKey: `${runtimeSessionId}:attempt-terminal`,
            },
            settlementActor,
            repoId,
            0,
          ),
        );
        assert.equal(settlement?.type === "schedule_run_settled" && settlement.payload.schedule.status.activeRun, null);
        assert.equal(
          settlement?.type === "schedule_run_settled" && settlement.payload.schedule.status.lastRun?.runtimeSessionId,
          runtimeSessionId,
        );

        await runOccurrence(cell, scheduleId, "run-success-verdict", "done\nHARNESS-OUTCOME: succeeded", "succeeded", {
          output: () => output,
          exit: () => exit,
        });
        await runOccurrence(cell, scheduleId, "run-missing-verdict", "done", "unknown", {
          output: () => output,
          exit: () => exit,
        });
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  },
);

async function runOccurrence(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  scheduleId: string,
  idempotencyKey: string,
  finalText: string,
  expectedOutcome: string,
  callbacks: {
    readonly output: () => ((chunk: string) => void) | null;
    readonly exit: () => ((code: number | null) => void) | null;
  },
): Promise<void> {
  const started = await cell.run({ kind: "schedule-run-now", scheduleId, idempotencyKey }, settlementActor);
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  callbacks.output()?.(
    `${JSON.stringify({ type: "thread.started", thread_id: idempotencyKey })}\n` +
      `${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: finalText } })}\n` +
      `${JSON.stringify({ type: "turn.completed" })}\n`,
  );
  callbacks.exit()?.(0);
  await eventually(async () => {
    const schedule = await listedSettlementSchedule(cell, scheduleId);
    return schedule.status.activeRun === null && schedule.status.lastRun?.outcome === expectedOutcome;
  }, "restarted scheduled run to settle");
}

async function listedSettlementSchedule(cell: Awaited<ReturnType<typeof openRepoCell>>, scheduleId: string) {
  const listed = (await cell.run({ kind: "schedule-list" }, settlementActor)) as unknown as {
    readonly schedules: readonly {
      readonly scheduleId: string;
      readonly status: {
        readonly activeRun: { readonly dispatchId?: string; readonly runtimeSessionId?: string } | null;
        readonly lastRun: { readonly outcome: string; readonly runtimeSessionId?: string } | null;
      };
    }[];
  };
  return listed.schedules.find((schedule) => schedule.scheduleId === scheduleId)!;
}

const actor = withPolicyGroup(
  {
    actor: { principal: { personId: "latched-settlement-operator" }, executor: null },
    source: "local" as const,
  },
  "contributor",
);
const definition: AgentDefinitionSnapshot = {
  schema: "agent-definition-snapshot/v1",
  configVersion: 1,
  instanceId: "codex-latched-settlement",
  installationId: "installation-latched-settlement",
  kindId: "codex",
  providerId: "openai",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  endpointKind: "official",
  baseUrlHash: null,
  authMode: "subscription",
};

test(
  "runtime attempt-terminal settles the Schedule occurrence while the RepoCell is latched",
  { timeout: 300_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-latched-settlement-")),
      repoId = workspaceId("schedule-latched-settlement"),
      scheduleId = "latched-settlement-probe";
    let releaseSettlementProjection!: () => void;
    const settlementProjectionGate = new Promise<void>((resolve) => {
      releaseSettlementProjection = resolve;
    });
    let output: ((chunk: string) => void) | null = null,
      exit: ((code: number | null) => void) | null = null;
    try {
      grantTestPolicyGroups([actor.actor.principal.personId], "admin");
      git(root, "init", "-q");
      git(root, "config", "user.name", "Latched Settlement Test");
      git(root, "config", "user.email", "latched-settlement@example.invalid");
      git(root, "commit", "--allow-empty", "-qm", "base");
      const writerStateRoot = path.join(root, ".daemon", "fleet"),
        holderId = "latched-settlement-test",
        writerEpoch = openPersistentWriterEpoch({ stateRoot: writerStateRoot, holderId }),
        lease = writerEpoch.acquire(repoId);
      writerEpoch.close();
      provisionPolicyTestRepository(repoId);
      const cell = await openRepoCell({
        // Hold the writer after SQLite acceptance, before applying the completed L2 cut.
        // Ledger visibility alone must not satisfy the terminal read assertion below.
        killpoint: async (point) => {
          if (
            point === "after_store_commit" &&
            makeTaskEventReader({ repoId, rootDir: root })
              .read()
              .events.some((event) => event.type === "schedule_run_settled")
          )
            await settlementProjectionGate;
        },
        authorizationCenter: policyTestCenter,
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: holderId,
        defaultWriterEpochFence: {
          schema: "harness-writer-epoch-fence/v1",
          stateRoot: writerStateRoot,
          repoId,
          epoch: lease.epoch,
          holderId,
        },
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon"),
          daemonId: "latched-settlement-test",
          endpoint: path.join(root, ".daemon", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Latched Settlement Codex",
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
          installation: {
            installationId: definition.installationId,
            kindId: definition.kindId,
            executablePath: "/opt/test/codex",
            version: "1.0.0",
            observedAt: "2026-08-27T00:00:00.000Z",
          },
          executablePath: "/opt/test/codex",
          args: [],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (_prepared, persistence) => {
          recordStoppedFixtureContainment(persistence, 4343);
          return {
            pid: 4343,
            onOutput: (listener) => {
              output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              exit = listener;
            },
            terminate: () => undefined,
          };
        },
      });
      try {
        assert.equal(
          (
            await cell.run(
              {
                kind: "agent-install",
                declaration: {
                  schema: "agent-declaration/v1",
                  id: "latched-settlement-agent",
                  name: "Latched Settlement Agent",
                  instructions: "Complete the latched Schedule settlement probe.",
                  runtimes: [{ type: "codex" }],
                },
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        assert.equal(
          (
            await cell.run(
              {
                kind: "schedule-create",
                scheduleId,
                name: "Latched settlement probe",
                mode: "detect",
                everyMs: 300_000,
                agentId: "latched-settlement-agent",
                mission: "Finish successfully so the latched occurrence can settle.",
                idempotencyKey: "create-latched-settlement-probe",
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        const started = await cell.run(
          { kind: "schedule-run-now", scheduleId, idempotencyKey: "run-latched-settlement-probe" },
          actor,
        );
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        const inFlight = await listedSchedule(cell, scheduleId),
          runtimeSessionId = inFlight.status.activeRun?.runtimeSessionId;
        assert.equal(typeof runtimeSessionId, "string");
        assert.equal(inFlight.status.lastRun, null);

        // A data-shape fatal rejection latches the cell (state becomes "unavailable") without
        // touching the durable ledger, so recovery from disk will re-attach cleanly later.
        const latching = await cell.run(
          { kind: "schedule-update", scheduleId, everyMs: 1, idempotencyKey: "latch-latched-settlement-probe" },
          actor,
        );
        assert.equal(latching.outcome, "op_rejected");
        assert.equal(latching.code, "invalid_store");
        assert.equal(cell.status().state, "unavailable");

        output?.(
          `${JSON.stringify({ type: "thread.started", thread_id: "latched-settlement" })}\n` +
            `${JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", status: "completed" } })}\n` +
            `${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "done\nHARNESS-OUTCOME: succeeded" } })}\n` +
            `${JSON.stringify({ type: "turn.completed" })}\n`,
        );
        exit?.(0);

        // Query-only run() reads cannot start recovery: the whole terminal chain
        // (exit publication, outcome observation, Schedule settlement) must land on the
        // durable ledger and completed projection while the cell is still latched.
        await eventually(async () => {
          const events = makeTaskEventReader({ repoId, rootDir: root }).read().events;
          if (
            !events.some((event) => event.type === "runtime_session_exited") ||
            !events.some((event) => event.type === "runtime_session_outcome_observed") ||
            !events.some((event) => event.type === "schedule_run_settled")
          )
            return false;
          releaseSettlementProjection();
          // SQLite acceptance precedes L2 application. Observe the completed read cut,
          // rather than racing the writer after seeing only its durable event.
          const schedule = await listedSchedule(cell, scheduleId);
          return schedule.status.activeRun === null && schedule.status.lastRun?.runtimeSessionId === runtimeSessionId;
        }, "latched runtime terminal settlement to reach the Schedule projection");
        assert.equal(cell.status().state, "unavailable");

        const events = makeTaskEventReader({ repoId, rootDir: root }).read().events,
          claimIndex = events.findIndex((event) => event.type === "schedule_occurrence_claimed"),
          dispatchIndex = events.findIndex((event) => event.type === "runtime_dispatch_requested"),
          terminalIndex = events.findIndex((event) => event.type === "runtime_session_outcome_observed"),
          settleIndex = events.findIndex((event) => event.type === "schedule_run_settled"),
          settlement = events[settleIndex];
        assert.equal(claimIndex < dispatchIndex && dispatchIndex < terminalIndex && terminalIndex < settleIndex, true);
        assert.equal(
          settlement?.opId,
          operationId(
            {
              kind: "schedule-settle",
              scheduleId,
              idempotencyKey: `${runtimeSessionId}:attempt-terminal`,
            },
            actor,
            repoId,
            0,
          ),
        );

        // Query-only reads can see settlement without restarting the latched writer.
        assert.equal((await cell.run({ kind: "schedule-list" }, actor)).outcome, "applied");
        assert.equal(cell.status().state, "unavailable");
        const observed = await listedSchedule(cell, scheduleId);
        assert.equal(observed.status.activeRun, null);
        assert.equal(observed.status.lastRun?.outcome, "succeeded");
        assert.equal(observed.status.lastRun?.runtimeSessionId, runtimeSessionId);
        const history = await cell.run({ kind: "schedule-runs", scheduleId }, actor);
        assert.equal(history.outcome, "applied");
        assert.equal(
          (JSON.parse(String(history.evidence)) as { runs: { reportText: string | null }[] }).runs[0]?.reportText,
          "done\nHARNESS-OUTCOME: succeeded",
        );
        // The next write re-attaches from the clean ledger; reading did not repair it.
        const recovered = await cell.run(
          { kind: "schedule-update", scheduleId, everyMs: 300_000, idempotencyKey: "recover-latched-settlement" },
          actor,
        );
        assert.equal(recovered.outcome, "applied", JSON.stringify(recovered));
        assert.equal(cell.status().state, "attached");
      } finally {
        releaseSettlementProjection();
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  },
);

async function listedSchedule(cell: Awaited<ReturnType<typeof openRepoCell>>, scheduleId: string) {
  const listed = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
    readonly schedules: readonly {
      readonly scheduleId: string;
      readonly status: {
        readonly activeRun: { readonly dispatchId?: string; readonly runtimeSessionId?: string } | null;
        readonly lastRun: { readonly outcome: string; readonly runtimeSessionId?: string } | null;
      };
    }[];
  };
  return listed.schedules.find((schedule) => schedule.scheduleId === scheduleId)!;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
