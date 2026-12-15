// Consolidated test case bodies for schedule-fleet-agent-claim.integration.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { openGoldenBootstrappedRepoCell as openRepoCell } from "./fixtures/task-golden-cell.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";
import { definition, git } from "./schedule-actions.fixtures.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createScheduleActionsCases() {
  let case0!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  const actor = withPolicyGroup(
    { actor: { principal: { personId: "schedule-operator" }, executor: null }, source: "local" as const },
    "contributor",
  );

  case0 = async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-actions-"));
    let output: ((chunk: string) => void) | null = null,
      exit: ((code: number | null) => void) | null = null,
      launchCount = 0,
      preparedPermissionMode: string | undefined,
      preparedFast: boolean | undefined,
      workerGitEnvironmentRequests = 0,
      launched: { readonly env: NodeJS.ProcessEnv; readonly prompt: string } | null = null;
    const secondLaunch = Promise.withResolvers<void>();
    try {
      git(root, "init", "-q");
      git(root, "config", "user.name", "Schedule Test");
      git(root, "config", "user.email", "schedule@example.invalid");
      git(root, "commit", "--allow-empty", "-qm", "base");
      const cell = await openRepoCell({
        repoId: workspaceId("schedule-actions"),
        rootDir: canonicalRoot(root),
        ownerId: "schedule-test",
        identitySession: async () => actor.identityAuthorization!.session!,
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon"),
          daemonId: "schedule-test",
          endpoint: path.join(root, ".daemon", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Schedule Codex",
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
          {
            schemaVersion: 2,
            instanceId: "codex-schedule-secondary",
            name: "Schedule Codex Secondary",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: "openai-secondary",
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "workspace-write",
            codex: {
              reasoningEffort: "high",
              fast: true,
              baseUrl: null,
              baseUrlConfigured: false,
              wire_api: null,
              requires_openai_auth: null,
              http_headers: null,
            },
            authMode: "api-key",
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (instanceId, request) => {
          preparedPermissionMode = request.permissionMode;
          preparedFast = request.fast;
          const preparedDefinition =
            instanceId === definition.instanceId
              ? definition
              : { ...definition, instanceId, providerId: "openai-secondary" };
          return {
            definition: preparedDefinition,
            installation: {
              installationId: definition.installationId,
              kindId: definition.kindId,
              executablePath: "/opt/test/codex",
              version: "1.0.0",
              observedAt: "2026-08-26T00:00:00.000Z",
            },
            executablePath: "/opt/test/codex",
            args: [],
            env: {},
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
        prepareDaemonGitEnvironment: async () => {
          workerGitEnvironmentRequests += 1;
          return { GITHUB_TOKEN: "must-not-reach-detect-runtime" };
        },
        runtimeLaunch: (prepared, persistence) => {
          launchCount += 1;
          if (launchCount === 2) secondLaunch.resolve();
          launched = { env: prepared.env, prompt: prepared.prompt };
          recordStoppedFixtureContainment(persistence, 4242);
          return {
            pid: 4242,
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
                  id: "probe-agent",
                  name: "Probe Agent",
                  instructions: "Run the exact probe mission.",
                  runtimes: [{ type: "codex" }],
                },
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        const created = await cell.run(
          {
            kind: "schedule-create",
            scheduleId: "e2e-probe",
            name: "E2E probe",
            mode: "detect",
            everyMs: 300_000,
            agentId: "probe-agent",
            mission: "Inspect the repository and report success.",
            fast: true,
            idempotencyKey: "seed-e2e-probe",
          },
          actor,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        assert.deepEqual(created.effects, ["schedule-event/schedule_created"]);
        assert.deepEqual(created.updatedProjection, {
          kind: "schedule",
          ref: "schedule/e2e-probe",
          revision: created.revision,
        });
        const replayedCreate = await cell.run(
          {
            kind: "schedule-create",
            scheduleId: "e2e-probe",
            name: "E2E probe",
            mode: "detect",
            everyMs: 300_000,
            agentId: "probe-agent",
            mission: "Inspect the repository and report success.",
            fast: true,
            idempotencyKey: "seed-e2e-probe",
          },
          actor,
        );
        assert.equal(replayedCreate.opId, created.opId);
        const started = await cell.run(
          { kind: "schedule-run-now", scheduleId: "e2e-probe", idempotencyKey: "manual-e2e-probe-1" },
          actor,
        );
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        assert.equal(launchCount, 1);
        assert.equal(preparedPermissionMode, "bypass");
        assert.equal(preparedFast, true);
        assert.equal(workerGitEnvironmentRequests, 0);
        assert.equal((launched as { env: NodeJS.ProcessEnv } | null)?.env.HARNESS_TASK_BOUND, undefined);
        assert.equal((launched as { env: NodeJS.ProcessEnv } | null)?.env.HARNESS_SCHEDULE_ID, "e2e-probe");
        assert.equal((launched as { env: NodeJS.ProcessEnv } | null)?.env.HARNESS_SCHEDULE_MODE, "detect");
        assert.equal((launched as { env: NodeJS.ProcessEnv } | null)?.env.GITHUB_TOKEN, undefined);
        assert.match(
          (launched as { prompt: string } | null)?.prompt ?? "",
          /Schedule claim fence:[\s\S]*detect occurrence: observe and report only[\s\S]*Assigned Mission/u,
        );
        const activeDelete = await cell.run(
          { kind: "schedule-delete", scheduleId: "e2e-probe", idempotencyKey: "delete-while-active" },
          actor,
        );
        assert.deepEqual(
          { outcome: activeDelete.outcome, code: activeDelete.code },
          { outcome: "op_rejected", code: "schedule_single_flight_active" },
        );
        const replayedRun = await cell.run(
          { kind: "schedule-run-now", scheduleId: "e2e-probe", idempotencyKey: "manual-e2e-probe-1" },
          actor,
        );
        assert.equal(replayedRun.outcome, "applied");
        assert.equal(launchCount, 1);
        const conflicted = await cell.run(
          { kind: "schedule-run-now", scheduleId: "e2e-probe", idempotencyKey: "manual-e2e-probe-2" },
          actor,
        );
        assert.deepEqual(
          { outcome: conflicted.outcome, code: conflicted.code },
          {
            outcome: "op_rejected",
            code: "schedule_single_flight_active",
          },
        );
        const wrongFence = await cell.run(
          {
            kind: "schedule-settle",
            scheduleId: "e2e-probe",
            claimFence: "claim_wrong_fence",
            outcome: "failed",
            endedAt: "2026-08-27T00:01:00.000Z",
            idempotencyKey: "manual-e2e-probe-wrong-fence",
          },
          actor,
        );
        assert.deepEqual(
          { outcome: wrongFence.outcome, code: wrongFence.code, unmetCriteria: wrongFence.unmetCriteria },
          {
            outcome: "op_rejected",
            code: "schedule_claim_stale",
            unmetCriteria: [
              {
                ref: "schedule/active-claim-fence",
                failureCode: "schedule_claim_stale",
                explain: "The active occurrence still owns the supplied claim fence.",
              },
            ],
          },
        );
        output?.(
          `${JSON.stringify({ type: "thread.started", thread_id: "provider-schedule-first" })}\n` +
            `${JSON.stringify({ type: "turn.failed", error: { http_status: 429, message: "rate limited" } })}\n`,
        );
        exit?.(1);
        await secondLaunch.promise;
        assert.equal(launchCount, 2);
        const continuing = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
          readonly schedules: readonly {
            readonly status: { readonly activeRun: unknown; readonly lastRun: unknown };
          }[];
        };
        assert.notEqual(continuing.schedules[0]?.status.activeRun, null);
        assert.equal(continuing.schedules[0]?.status.lastRun, null);
        output?.(
          `${JSON.stringify({ type: "thread.started", thread_id: "provider-schedule" })}\n` +
            `${JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", status: "completed" } })}\n` +
            `${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "done\nHARNESS-OUTCOME: succeeded" } })}\n` +
            `${JSON.stringify({ type: "turn.completed" })}\n`,
        );
        exit?.(0);
        await waitForArrival(
          async () =>
            (await (async () => {
              const listed = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
                readonly schedules: readonly {
                  readonly status: {
                    readonly activeRun: unknown;
                    readonly lastRun: { readonly outcome: string } | null;
                  };
                }[];
              };
              return (
                listed.schedules[0]?.status.activeRun === null &&
                listed.schedules[0]?.status.lastRun?.outcome === "succeeded"
              );
            })())
              ? true
              : null,
          watchDirectoryArrival(root),
        );
        assert.equal(launchCount, 2);

        const completed = (await cell.run({ kind: "schedule-show", scheduleId: "e2e-probe" }, actor)) as unknown as {
          readonly schedule: { readonly status: { readonly lastRun: { readonly runtimeSessionId: string } } };
        };
        const { session: finalSession } = await cell.read("repo.agentRuntime.sessions.read", {
          runtimeSessionId: completed.schedule.status.lastRun.runtimeSessionId,
        });
        assert.equal(finalSession?.instanceId, "codex-schedule-secondary");
        assert.equal(finalSession.definitionSnapshot?.model, definition.model);
        const beforeMissed = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
            readonly schedules: readonly {
              readonly scheduleId: string;
              readonly definitionRevision: number;
            }[];
          },
          observedRevision = beforeMissed.schedules.find(
            ({ scheduleId }) => scheduleId === "e2e-probe",
          )!.definitionRevision,
          missedAt = "2026-08-27T00:05:00.000Z";
        assert.equal(
          (
            await cell.run(
              {
                kind: "schedule-missed",
                scheduleId: "e2e-probe",
                from: missedAt,
                to: missedAt,
                count: 1,
                reason: "scheduler_unavailable",
                observedDefinitionRevision: observedRevision,
                idempotencyKey: "e2e-probe-missed-1",
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        const afterMissed = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
          readonly schedules: readonly {
            readonly scheduleId: string;
            readonly status: { readonly automaticEvaluatedThrough: string; readonly missedCount: number };
          }[];
        };
        const missedStatus = afterMissed.schedules.find(({ scheduleId }) => scheduleId === "e2e-probe")?.status;
        assert.deepEqual(
          {
            automaticEvaluatedThrough: missedStatus?.automaticEvaluatedThrough,
            missedCount: missedStatus?.missedCount,
          },
          { automaticEvaluatedThrough: missedAt, missedCount: 1 },
        );
        const staleClaim = await cell.run(
          {
            kind: "schedule-run-now",
            scheduleId: "e2e-probe",
            scheduledFor: "2026-08-27T00:10:00.000Z",
            observedDefinitionRevision: observedRevision,
            idempotencyKey: "e2e-probe-stale-definition",
          },
          actor,
        );
        assert.deepEqual(
          { outcome: staleClaim.outcome, code: staleClaim.code },
          { outcome: "op_rejected", code: "schedule_definition_stale" },
        );
        const runHistoryReceipt = (await cell.run(
            { kind: "schedule-runs", scheduleId: "e2e-probe", limit: 10 },
            actor,
          )) as unknown as { readonly evidence: string },
          { schema: runHistorySchema, ...runHistory } = JSON.parse(runHistoryReceipt.evidence) as {
            readonly schema: string;
            readonly runs: readonly { readonly outcome: string; readonly reportRef: string | null }[];
          };
        assert.equal(runHistorySchema, "schedule-runs/v1");
        assert.deepEqual(runHistory.runs.map(({ outcome }) => outcome).sort(), ["missed", "succeeded"]);
        assert.match(
          runHistory.runs.find(({ outcome }) => outcome === "succeeded")?.reportRef ?? "",
          /^artifact:runtime-result\/sha256\/[0-9a-f]{64}$/u,
        );

        writeFileSync(
          path.join(root, "schedule-update.json"),
          JSON.stringify({
            scheduleId: "e2e-probe",
            name: "Updated E2E probe",
            everyMs: 600_000,
            mission: "Inspect the updated repository and report success.",
            reasoningEffort: "high",
            idempotencyKey: "update-e2e-probe",
          }),
        );
        const updated = await cell.run({ kind: "schedule-update", fromFile: "schedule-update.json" }, actor);
        assert.equal(updated.outcome, "applied", JSON.stringify(updated));
        const shown = (await cell.run(
          { kind: "schedule-show", jsonInput: JSON.stringify({ scheduleId: "e2e-probe" }) },
          actor,
        )) as unknown as {
          readonly schedule: {
            readonly name: string;
            readonly spec: { readonly trigger: { readonly everyMs: number }; readonly mission: string };
            readonly status: { readonly missedCount: number; readonly lastRun: unknown };
          };
        };
        assert.equal(shown.schedule.name, "Updated E2E probe");
        assert.equal(shown.schedule.spec.trigger.everyMs, 600_000);
        assert.equal(shown.schedule.spec.mission, "Inspect the updated repository and report success.");
        assert.equal(shown.schedule.status.missedCount, 1);
        assert.notEqual(shown.schedule.status.lastRun, null);
        const authoredSchedulePath = path.join(resolveHarnessLayout(root).authoredRoot, "schedules/e2e-probe.json");
        assert.equal(existsSync(authoredSchedulePath), true);
        writeFileSync(
          path.join(root, "schedule-delete.json"),
          JSON.stringify({
            scheduleId: "e2e-probe",
            reason: "Retired after integration verification",
            idempotencyKey: "delete-e2e-probe",
          }),
        );
        const deleted = await cell.run({ kind: "schedule-delete", fromFile: "schedule-delete.json" }, actor);
        assert.equal(deleted.outcome, "applied", JSON.stringify(deleted));
        await waitForFixturePublication(cell, deleted.opId, actor);
        assert.equal(existsSync(authoredSchedulePath), false);
        const afterDelete = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
          readonly schedules: readonly { readonly scheduleId: string }[];
        };
        assert.equal(
          afterDelete.schedules.some(({ scheduleId }) => scheduleId === "e2e-probe"),
          false,
        );
        const retainedEvents = makeTaskEventReader({ repoId: "schedule-actions", rootDir: root })
          .read()
          .events.filter((event) => event.schema === "schedule-event/v1" && event.entity.id === "e2e-probe");
        assert.equal(
          retainedEvents.some(({ type }) => type === "schedule_updated"),
          true,
        );
        assert.equal(
          retainedEvents.some(({ type }) => type === "schedule_run_settled"),
          true,
        );
        assert.equal(retainedEvents.at(-1)?.type, "schedule_deleted");
        const recreatedReceipt = await cell.run(
          {
            kind: "schedule-create",
            scheduleId: "e2e-probe",
            name: "Recreated E2E probe",
            mode: "detect",
            everyMs: 900_000,
            agentId: "probe-agent",
            mission: "Run the recreated probe.",
            idempotencyKey: "recreate-e2e-probe",
          },
          actor,
        );
        assert.equal(recreatedReceipt.outcome, "applied", JSON.stringify(recreatedReceipt));
        await waitForFixturePublication(cell, recreatedReceipt.opId, actor);
        const recreated = (await cell.run({ kind: "schedule-show", scheduleId: "e2e-probe" }, actor)) as unknown as {
          readonly schedule: { readonly name: string; readonly status: { readonly lastRun: unknown } };
        };
        assert.equal(recreated.schedule.name, "Recreated E2E probe");
        assert.equal(recreated.schedule.status.lastRun, null);
        assert.equal(existsSync(authoredSchedulePath), true);

        assert.equal(
          (
            await cell.run(
              {
                kind: "schedule-create",
                scheduleId: "restart-heartbeat",
                name: "Restart heartbeat",
                mode: "detect",
                everyMs: 300_000,
                agentId: "probe-agent",
                mission: "Resume the claimed heartbeat.",
                idempotencyKey: "seed-restart-heartbeat",
              },
              actor,
            )
          ).outcome,
          "applied",
        );
        const scheduledFor = "2026-08-27T00:05:00.000Z",
          claimedBeforeDispatch = await cell.run(
            {
              kind: "schedule-claim",
              scheduleId: "restart-heartbeat",
              scheduledFor,
              idempotencyKey: "restart-heartbeat-fire",
            },
            actor,
          );
        assert.equal(claimedBeforeDispatch.outcome, "applied", JSON.stringify(claimedBeforeDispatch));
        assert.equal(launchCount, 2);
        const resumedClaim = await cell.run(
          {
            kind: "schedule-run-now",
            scheduleId: "restart-heartbeat",
            scheduledFor,
            idempotencyKey: "restart-heartbeat-fire",
          },
          actor,
        );
        assert.equal(resumedClaim.outcome, "applied");
        assert.equal(launchCount, 3);
        const resumedList = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
          readonly schedules: readonly {
            readonly scheduleId: string;
            readonly status: {
              readonly automaticEvaluatedThrough: string;
              readonly activeRun: { readonly kind: string; readonly scheduledFor: string } | null;
            };
          }[];
        };
        const restarted = resumedList.schedules.find(({ scheduleId }) => scheduleId === "restart-heartbeat");
        assert.deepEqual(
          {
            automaticEvaluatedThrough: restarted?.status.automaticEvaluatedThrough,
            kind: restarted?.status.activeRun?.kind,
            scheduledFor: restarted?.status.activeRun?.scheduledFor,
          },
          { automaticEvaluatedThrough: scheduledFor, kind: "scheduled", scheduledFor },
        );
        output?.(
          `${JSON.stringify({ type: "thread.started", thread_id: "provider-schedule-restart" })}\n` +
            `${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "done\nHARNESS-OUTCOME: succeeded" } })}\n` +
            `${JSON.stringify({ type: "turn.completed" })}\n`,
        );
        exit?.(0);
        await waitForArrival(
          async () =>
            (await (async () => {
              const listed = (await cell.run({ kind: "schedule-list" }, actor)) as unknown as {
                readonly schedules: readonly {
                  readonly scheduleId: string;
                  readonly status: { readonly activeRun: unknown };
                }[];
              };
              return (
                listed.schedules.find(({ scheduleId }) => scheduleId === "restart-heartbeat")?.status.activeRun === null
              );
            })())
              ? true
              : null,
          watchDirectoryArrival(root),
        );
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  };

  case2 = async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-perm-ceiling-"));
    const preparedRequests: Array<{
      readonly instanceId: string;
      readonly permissionMode: string | undefined;
      readonly prompt: string;
    }> = [];
    const exits = new Map<number, (code: number | null) => void>();
    let nextPid = 4400;
    let launchCount = 0;
    try {
      git(root, "init", "-q");
      git(root, "config", "user.name", "Schedule Permission Test");
      git(root, "config", "user.email", "schedule-perm@example.invalid");
      git(root, "commit", "--allow-empty", "-qm", "base");
      const cell = await openRepoCell({
        repoId: workspaceId("schedule-perm-ceiling"),
        rootDir: canonicalRoot(root),
        ownerId: "schedule-perm-test",
        identitySession: async () => actor.identityAuthorization!.session!,
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon"),
          daemonId: "schedule-perm-test",
          endpoint: path.join(root, ".daemon", "daemon.sock"),
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Schedule Codex Bypass",
            kindId: definition.kindId,
            installationId: definition.installationId,
            providerId: definition.providerId,
            models: [definition.model],
            defaultModel: definition.model,
            enabled: true,
            permissionMode: "bypass",
            codex: {},
            authMode: definition.authMode,
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
          {
            schemaVersion: 2,
            instanceId: "zcode-schedule",
            name: "Schedule ZCode",
            kindId: "zcode",
            installationId: "installation-zcode",
            providerId: "zai",
            models: ["glm-5"],
            defaultModel: "glm-5",
            enabled: true,
            permissionMode: "bypass",
            zcode: {},
            authMode: "subscription",
            authState: "configured",
            authReadiness: { status: "ready", code: null, hint: null },
            isolationState: "enforced",
          },
        ],
        prepareRuntimeLaunch: async (instanceId, request) => {
          preparedRequests.push({ instanceId, permissionMode: request.permissionMode, prompt: request.prompt });
          const isZcode = instanceId === "zcode-schedule";
          return {
            definition: isZcode
              ? {
                  ...definition,
                  instanceId,
                  kindId: "zcode",
                  installationId: "installation-zcode",
                  providerId: "zai",
                  model: "glm-5",
                }
              : definition,
            installation: {
              installationId: isZcode ? "installation-zcode" : definition.installationId,
              kindId: isZcode ? "zcode" : definition.kindId,
              executablePath: isZcode ? "/opt/test/zcode" : "/opt/test/codex",
              version: "1.0.0",
              observedAt: "2026-08-26T00:00:00.000Z",
            },
            executablePath: isZcode ? "/opt/test/zcode" : "/opt/test/codex",
            args: [],
            env: {},
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
        runtimeLaunch: (_prepared, persistence) => {
          launchCount += 1;
          const pid = nextPid++;
          recordStoppedFixtureContainment(persistence, pid);
          return {
            pid,
            onOutput: () => undefined,
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              exits.set(pid, listener);
            },
            terminate: () => undefined,
          };
        },
      });
      try {
        for (const [id, permissionMode, _instanceId, runtimeType] of [
          ["readonly-codex", "read-only", definition.instanceId, "codex"],
          ["workspace-codex", "workspace-write", definition.instanceId, "codex"],
          ["readonly-zcode", "read-only", "zcode-schedule", "zcode"],
        ] as const) {
          const installed = await cell.run(
            {
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id,
                name: id,
                instructions: "Respect declared permissionMode ceiling.",
                runtimes: [{ type: runtimeType }],
                permissionMode,
              },
            },
            actor,
          );
          assert.equal(installed.outcome, "applied", JSON.stringify(installed));
        }

        for (const [index, entry] of [
          { scheduleId: "ro-detect", mode: "detect", agentId: "readonly-codex", expected: "read-only" },
          { scheduleId: "ro-remediate", mode: "remediate", agentId: "readonly-codex", expected: "read-only" },
          { scheduleId: "ws-remediate", mode: "remediate", agentId: "workspace-codex", expected: "workspace-write" },
        ].entries()) {
          const created = await cell.run(
            {
              kind: "schedule-create",
              scheduleId: entry.scheduleId,
              name: entry.scheduleId,
              mode: entry.mode,
              everyMs: 300_000,
              agentId: entry.agentId,
              mission: `Run ${entry.scheduleId}.`,
              idempotencyKey: `create-${entry.scheduleId}`,
            },
            actor,
          );
          assert.equal(created.outcome, "applied", JSON.stringify(created));
          const started = await cell.run(
            { kind: "schedule-run-now", scheduleId: entry.scheduleId, idempotencyKey: `run-${entry.scheduleId}` },
            actor,
          );
          assert.equal(started.outcome, "applied", JSON.stringify(started));
          const prepared = preparedRequests[index]!;
          assert.equal(prepared.permissionMode, entry.expected, `${entry.scheduleId} preparedPermissionMode`);
          const activeRun = (
            started as unknown as {
              readonly schedule: { readonly status: { readonly activeRun: { readonly runtimeSessionId: string } } };
            }
          ).schedule.status.activeRun;
          const { session } = await cell.read("repo.agentRuntime.sessions.read", {
            runtimeSessionId: activeRun.runtimeSessionId,
          });
          assert.equal(session?.effectivePermissionMode, entry.expected);
          assert.equal(session?.permissionModeSource, "agent");
          if (entry.expected === "read-only") assert.match(prepared.prompt, /# Read-only Dispatch Contract/u);
        }
        assert.equal(launchCount, 3);

        const zcodeCreated = await cell.run(
          {
            kind: "schedule-create",
            scheduleId: "ro-zcode-detect",
            name: "ZCode Read-only Detect",
            mode: "detect",
            everyMs: 300_000,
            agentId: "readonly-zcode",
            mission: "Fail closed instead of silently widening to bypass.",
            idempotencyKey: "create-ro-zcode-detect",
          },
          actor,
        );
        assert.equal(zcodeCreated.outcome, "applied", JSON.stringify(zcodeCreated));
        const zcodeRun = (await cell.run(
          { kind: "schedule-run-now", scheduleId: "ro-zcode-detect", idempotencyKey: "run-ro-zcode-detect" },
          actor,
        )) as unknown as {
          readonly outcome: string;
          readonly code?: string;
          readonly schedule: {
            readonly status: {
              readonly activeRun: unknown;
              readonly lastRun: { readonly outcome: string; readonly detail?: string } | null;
            };
          };
        };
        assert.equal(launchCount, 3, "zcode must fail closed before launching a process");
        assert.equal(zcodeRun.code, "zcode_unattended_permission_mode_unsupported");
        assert.equal(zcodeRun.schedule.status.activeRun, null);
        assert.equal(zcodeRun.schedule.status.lastRun?.outcome, "failed");
        assert.match(zcodeRun.schedule.status.lastRun?.detail ?? "", /zcode_unattended_permission_mode_unsupported/u);
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  };
  return { case0, case2 };
}
