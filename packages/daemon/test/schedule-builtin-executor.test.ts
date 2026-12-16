// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, describe, mock } from "node:test";
import workerThreads, { Worker, type WorkerOptions } from "node:worker_threads";
import {
  type AgentDefinitionSnapshot,
  DEFAULT_BACKUP_EXECUTION_LIMIT_MS as backupExecutionLimitMs,
  nextScheduleOccurrence,
  type ScheduleV1,
} from "@harness-anything/kernel";
import { createScheduleV1 } from "@harness-anything/kernel/internal/domain/schedule.ts";
import {
  makeTaskEventReader,
  openPersistentWriterEpoch,
  readLedgerWriterEpoch,
  readOfflineLedgerEvents,
  readVerifiedLedgerBackup,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { acquireWorkspaceLock } from "../src/daemon-host/repo-cell-lock.ts";
import { openRepoWriterCell } from "../src/daemon-host/repo-cell-open.ts";
import { operationId } from "../src/daemon-host/repo-cell-proof.ts";
import type { RepoTaskAction } from "../src/daemon-host/repo-cell-types.ts";
import { closeScheduleBackupWorkers, finishLedgerBackup } from "../src/daemon-host/schedule-backup-worker.ts";
import {
  builtinLedgerBackupScheduleId,
  builtinNightlyReckoningScheduleId,
  defaultLedgerBackupRetention,
  executeBuiltinScheduleOccurrence,
  scheduledLedgerBackupRoot,
  seedBuiltinSchedules,
} from "../src/daemon-host/schedule-builtin-executor.ts";
import { recordStoppedFixtureContainment } from "./fixtures/runtime-process.ts";
import { openGoldenBootstrappedRepoCell as openRepoCell } from "./fixtures/task-golden-cell.ts";
import {
  grantTestPolicyGroups,
  policyTestCenter,
  provisionPolicyTestRepository,
  signInPolicyTestUser,
  withPolicyGroup,
} from "./keycloak-policy.fixtures.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo, seedSettingsEvent } from "./repo-settings.fixture.ts";
import { definition, eventually, initHarnessRepo } from "./schedule-actions.fixtures.ts";
import { createSchedulerAttachedWakeupCases, createSchedulesGuiReadCases } from "./schedule-builtin-executor.cases.ts";

// --- Original host: schedule-builtin-executor.test.ts ---
describe("schedule-builtin-executor", () => {
  type WriteReceipt = { readonly outcome: string; readonly opId: string; readonly revision: number };

  const actor = withPolicyGroup(
    { actor: { principal: { personId: "builtin-schedule-operator" }, executor: null }, source: "local" as const },
    "contributor",
  );
  const dayMs = 86_400_000;

  /** A retention fixture backup: an executor-named directory with a readable manifest. */
  function fixtureBackup(root: string, name: string, createdAt: string): string {
    const dir = path.join(root, scheduledLedgerBackupRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({ schema: "ledger-backup/v1", createdAt, registration: null, files: [] }),
    );
    return dir;
  }

  async function runsOf(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    scheduleId: string,
  ): Promise<
    readonly {
      outcome: string;
      detail: string | null;
    }[]
  > {
    const receipt = (await cell.run({ kind: "schedule-runs", scheduleId, limit: 10 }, actor)) as {
      evidence?: string;
    };
    if (typeof receipt.evidence !== "string")
      throw new Error(`schedule-runs receipt carried no evidence: ${JSON.stringify(receipt)}`);
    return (JSON.parse(receipt.evidence) as { runs: readonly { outcome: string; detail: string | null }[] }).runs;
  }

  test("the seeded ledger-backup builtin executes in-process and settles with drilled, retained backups", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-builtin-"));
    let launchCount = 0;
    try {
      initHarnessRepo(root, "builtin-backup");
      const cell = await openRepoCell({
        repoId: workspaceId("builtin-backup"),
        rootDir: canonicalRoot(root),
        ownerId: "builtin-backup-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon"),
          daemonId: "builtin-backup-test",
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
        ],
        prepareRuntimeLaunch: async (_instanceId, request) => {
          launchCount += 1;
          return {
            definition,
            installation: {
              installationId: definition.installationId,
              kindId: definition.kindId,
              executablePath: "/opt/test/codex",
              version: "1.0.0",
              observedAt: "2026-09-19T00:00:00.000Z",
            },
            executablePath: "/opt/test/codex",
            args: [],
            env: {},
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
        prepareDaemonGitEnvironment: async () => null,
        runtimeLaunch: () => ({
          pid: 4601,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        }),
      });
      try {
        // Seeding is idempotent: two attaches converge on exactly one copy of each system schedule.
        await seedBuiltinSchedules({ cell, binding: actor });
        await seedBuiltinSchedules({ cell, binding: actor });
        const seeded = (await cell.run(
          { kind: "schedule-show", scheduleId: builtinLedgerBackupScheduleId },
          actor,
        )) as {
          schedule: { state: string; spec: { target: { kind: string; builtinId: string } } };
        };
        assert.equal(seeded.schedule.state, "armed");
        assert.equal(seeded.schedule.spec.target.kind, "builtin");
        assert.equal(seeded.schedule.spec.target.builtinId, "ledger-backup");
        const listed = (await cell.run({ kind: "schedule-list" }, actor)) as { schedules: readonly unknown[] };
        assert.equal(listed.schedules.length, 2);
        const reckoning = (await cell.run(
          { kind: "schedule-show", scheduleId: builtinNightlyReckoningScheduleId },
          actor,
        )) as { schedule: { state: string; systemPresetId: string; spec: { target: { kind: string } } } };
        assert.equal(reckoning.schedule.state, "paused");
        assert.equal(reckoning.schedule.systemPresetId, "nightly-reckoning");
        assert.equal(reckoning.schedule.spec.target.kind, "agent-unconfigured");

        // Retention fixtures: the 7-day-old backup is always deletable because a sibling one second
        // newer shares its month and takes that month's keepMonthly slot (on the 7th, 6 days ago is
        // already the next month, so the trio alone would leave it its month's only backup); the
        // fresh in-window one always survives.
        const now = Date.now();
        fixtureBackup(
          root,
          "ledger-backup-occurrence_00a00a0a0a0a0a0a0a0a0a08",
          new Date(now - 7 * dayMs + 1000).toISOString(),
        );
        fixtureBackup(root, "ledger-backup-occurrence_00a00a0a0a0a0a0a0a0a0a01", new Date(now - dayMs).toISOString());
        fixtureBackup(
          root,
          "ledger-backup-occurrence_00a00a0a0a0a0a0a0a0a0a05",
          new Date(now - 5 * dayMs).toISOString(),
        );
        fixtureBackup(
          root,
          "ledger-backup-occurrence_00a00a0a0a0a0a0a0a0a0a06",
          new Date(now - 6 * dayMs).toISOString(),
        );
        const oldest = fixtureBackup(
          root,
          "ledger-backup-occurrence_00a00a0a0a0a0a0a0a0a0a07",
          new Date(now - 7 * dayMs).toISOString(),
        );
        // A directory the executor never named, and an executor-named one without a readable
        // manifest: neither may be deleted.
        const foreign = fixtureBackup(root, "nightly-agent-backup", new Date(now - 300 * dayMs).toISOString());
        const unidentified = fixtureBackup(
          root,
          "ledger-backup-manual_00b00b0b0b0b0b0b0b0b0b02",
          new Date(now - 300 * dayMs).toISOString(),
        );
        rmSync(path.join(unidentified, "manifest.json"));

        const receipt = (await cell.run(
          { kind: "schedule-run-now", scheduleId: builtinLedgerBackupScheduleId, idempotencyKey: "builtin-run-1" },
          actor,
        )) as { outcome: string; code?: string };
        assert.equal(receipt.outcome, "applied");
        // The builtin path never spawns a runtime and never prepares an occurrence worktree.
        assert.equal(launchCount, 0);
        assert.equal(existsSync(path.join(root, ".worktrees")), false);

        const [run] = await runsOf(cell, builtinLedgerBackupScheduleId);
        assert.equal(run.outcome, "succeeded");
        const detail = JSON.parse(run.detail ?? "{}") as {
          builtin: string;
          backupDir: string;
          bytes: number;
          backupMs: number;
          captureMs: number;
          drillMs: number;
          cleanupMs: number;
          removed: number;
          retained: number;
          skipped: number;
        };
        assert.equal(detail.builtin, "ledger-backup", `settle detail was: ${run.detail}`);
        assert.equal(detail.bytes > 0, true, `settle detail was: ${run.detail}`);
        assert.ok(
          detail.backupMs >= detail.captureMs && detail.captureMs >= 0 && detail.drillMs >= 0 && detail.cleanupMs >= 0,
          `settle detail was: ${run.detail}`,
        );
        assert.equal(detail.removed >= 1, true);
        assert.equal(detail.skipped, 1);
        const backupDir = path.join(root, detail.backupDir);
        assert.equal(/^ledger-backup-manual_[0-9a-f]{24}$/u.test(path.basename(backupDir)), true);
        assert.deepEqual(readVerifiedLedgerBackup(backupDir).schema, "ledger-backup/v1");
        // Retention deleted exactly the planned old backup; everything protected survived.
        assert.equal(existsSync(oldest), false);
        assert.equal(
          existsSync(path.join(root, scheduledLedgerBackupRoot, "ledger-backup-occurrence_00a00a0a0a0a0a0a0a0a0a01")),
          true,
        );
        assert.equal(existsSync(foreign), true);
        assert.equal(existsSync(unidentified), true);

        // A built-in Schedule cannot be deleted, but its cadence and retention can change.
        const deleted = (await cell.run(
          { kind: "schedule-delete", scheduleId: builtinLedgerBackupScheduleId, idempotencyKey: "builtin-delete-1" },
          actor,
        )) as { outcome: string; code?: string };
        assert.deepEqual(
          { outcome: deleted.outcome, code: deleted.code },
          {
            outcome: "op_rejected",
            code: "schedule_builtin_protected",
          },
        );
        const updated = (await cell.run(
          {
            kind: "schedule-update",
            scheduleId: builtinLedgerBackupScheduleId,
            cronExpression: "30 4 * * *",
            timezone: "UTC",
            keepDays: 5,
            idempotencyKey: "builtin-update-1",
          },
          actor,
        )) as { outcome: string };
        assert.equal(updated.outcome, "applied");
        const after = (await cell.run({ kind: "schedule-show", scheduleId: builtinLedgerBackupScheduleId }, actor)) as {
          schedule: { spec: { target: { params: { keepDays: number } } } };
        };
        assert.equal(after.schedule.spec.target.params.keepDays, 5);
        const retargeted = (await cell.run(
          {
            kind: "schedule-update",
            scheduleId: builtinLedgerBackupScheduleId,
            agentId: "probe-agent",
            idempotencyKey: "builtin-update-2",
          },
          actor,
        )) as { outcome: string; code?: string };
        assert.deepEqual(
          { outcome: retargeted.outcome, code: retargeted.code },
          {
            outcome: "op_rejected",
            code: "schedule_builtin_definition_fixed",
          },
        );

        // An authenticated edge can never claim a built-in occurrence.
        const edge = (await cell.run(
          { kind: "schedule-run-now", scheduleId: builtinLedgerBackupScheduleId, idempotencyKey: "builtin-edge-1" },
          {
            ...actor,
            source: { kind: "node", nodeId: "edge-node" },
          },
        )) as { outcome: string; code?: string };
        assert.deepEqual(
          { outcome: edge.outcome, code: edge.code },
          {
            outcome: "op_rejected",
            code: "schedule_builtin_local_only",
          },
        );

        // An unregistered builtin settles failed, naming the executor — it does not hang the claim.
        assert.equal(
          (
            (await cell.run(
              {
                kind: "schedule-create",
                scheduleId: "builtin-unknown",
                name: "Unknown builtin",
                mode: "detect",
                everyMs: 3_600_000,
                builtinId: "not-registered",
                mission: "Never registered.",
                idempotencyKey: "builtin-unknown-1",
              },
              actor,
            )) as { outcome: string }
          ).outcome,
          "applied",
        );
        const failed = (await cell.run(
          { kind: "schedule-run-now", scheduleId: "builtin-unknown", idempotencyKey: "builtin-unknown-run-1" },
          actor,
        )) as { outcome: string; code?: string };
        assert.equal(failed.outcome, "applied");
        assert.equal(failed.code, "schedule_builtin_failed");
        const [failedRun] = await runsOf(cell, "builtin-unknown");
        assert.equal(failedRun.outcome, "failed");
        assert.match(failedRun.detail ?? "", /not registered/u);
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  });

  test("a partially written backup of the same occurrence is retaken, a verified one reused", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-builtin-resume-"));
    try {
      initHarnessRepo(root, "builtin-resume");
      const cell = await openRepoCell({
        repoId: workspaceId("builtin-resume"),
        rootDir: canonicalRoot(root),
        ownerId: "builtin-resume-test",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon"),
          daemonId: "builtin-resume-test",
          endpoint: path.join(root, ".daemon", "daemon.sock"),
        },
        runtimeInstances: () => [],
        prepareDaemonGitEnvironment: async () => null,
      });
      try {
        // Crash recovery rides the executor directly: a replayed claim re-enters with the same
        // occurrence, whose occurrence-keyed backup directory may already exist on disk.
        const occurredAt = "2026-09-19T03:17:00.000Z";
        const base = createScheduleV1({
          scheduleId: builtinLedgerBackupScheduleId,
          name: "Ledger backup",
          mode: "detect",
          spec: {
            trigger: { kind: "cron", expression: "17 3 * * *", timezone: "UTC" },
            target: { kind: "builtin", builtinId: "ledger-backup", params: { keepDays: 3, keepMonthly: true } },
            mission: "System ledger backup.",
          },
          actor: actor.actor,
          occurredAt,
        });
        const claimed: ScheduleV1 = {
          ...base,
          status: {
            ...base.status,
            activeRun: {
              occurrenceId: "manual_00c00c0c0c0c0c0c0c0c0c0c",
              kind: "manual",
              scheduledFor: occurredAt,
              claimedAt: occurredAt,
              nodeId: "local",
              claimFence: "claim_resumed",
              attemptIndex: 0,
            },
          },
        };
        const settledActions: RepoTaskAction[] = [];
        const settleThrough = async (action: RepoTaskAction): Promise<WriteReceipt> => {
          settledActions.push(action);
          return { outcome: "applied", opId: `op-${settledActions.length}`, revision: settledActions.length };
        };
        let captures = 0;
        const executorCell = {
          observeCi: async () => {
            throw new Error("Backup fixture does not execute CI");
          },
          rootDir: canonicalRoot(root),
          now: () => new Date().toISOString(),
          runSnapshot: async <T>(work: () => T | PromiseLike<T>) => {
            captures++;
            return work();
          },
        };
        // A previous attempt died mid-copy: the partial directory is owned by this very
        // occurrence and must be removed and retaken, not drilled against.
        const partial = path.join(
          root,
          scheduledLedgerBackupRoot,
          `ledger-backup-${claimed.status.activeRun!.occurrenceId}`,
        );
        mkdirSync(partial, { recursive: true });
        writeFileSync(path.join(partial, "ledger.sqlite"), "half a copy");
        const retaken = await executeBuiltinScheduleOccurrence({
          cell: executorCell,
          schedule: claimed,
          idempotencyKey: "builtin-resume",
          binding: actor,
          runInternal: settleThrough,
        });
        assert.equal(retaken.code, undefined);
        const retakenDetail = JSON.parse(String(settledActions.at(-1)?.detail)) as {
          reusedSnapshot?: boolean;
          bytes: number;
        };
        assert.equal(retakenDetail.reusedSnapshot, undefined);
        assert.equal(retakenDetail.bytes > 0, true);
        // The settled occurrence re-executes (a replayed claim after a crash before settle):
        // the verified snapshot is reused and the drill still runs against it.
        const reused = await executeBuiltinScheduleOccurrence({
          cell: executorCell,
          schedule: claimed,
          idempotencyKey: "builtin-resume",
          binding: actor,
          runInternal: settleThrough,
        });
        assert.equal(reused.code, undefined);
        const reusedDetail = JSON.parse(String(settledActions.at(-1)?.detail)) as { reusedSnapshot?: boolean };
        assert.equal(reusedDetail.reusedSnapshot, true);
        assert.equal(captures, 2, "both retaken and reused snapshots must pass admission");
        assert.equal(settledActions.length, 2);
        for (const action of settledActions) assert.equal(action.kind, "schedule-settle");
        const stale = await executeBuiltinScheduleOccurrence({
          cell: {
            ...executorCell,
            runSnapshot: async () => {
              throw new Error("Backup claim is no longer current.");
            },
          },
          schedule: claimed,
          idempotencyKey: "builtin-stale",
          binding: actor,
          runInternal: settleThrough,
        });
        assert.equal(stale.code, "schedule_builtin_failed");
        assert.equal(settledActions.at(-1)?.outcome, "failed");
        assert.match(String(settledActions.at(-1)?.detail), /Backup claim is no longer current/u);
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  });

  test(
    "a registered local repo seeds one builtin schedule across attaches and runs it from the daemon host",
    { timeout: 30_000 },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-builtin-seed-")),
        repo = path.join(root, "repo"),
        userRoot = path.join(root, "user"),
        repoId = "builtin-seed",
        localAuth = {
          transportKind: "unix-socket" as const,
          unixSocketOwnerBoundary: {
            ownerUid: process.getuid?.() ?? 0,
            source: "unix-socket-filesystem-owner-boundary" as const,
          },
        };
      try {
        initHarnessRepo(repo, "builtin-seed");
        signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
        registerDaemonRepo({
          canonicalRoot: repo,
          repoId,
          mode: "local",
          userRoot,
          createConvenienceLinks: false,
        });
        let host = await openDaemonHost({ daemonId: "builtin-seed-test", userRoot });
        try {
          await host.attachmentsSettled();
          await seedBuiltinSchedules({
            cell: { run: (action) => host.run(repoId, action, localAuth) },
            binding: actor,
          });
          const first = (await host.run(repoId, { kind: "schedule-list" }, localAuth)) as {
            schedules: readonly { scheduleId: string }[];
          };
          assert.deepEqual(
            first.schedules.map(({ scheduleId }) => scheduleId),
            [builtinLedgerBackupScheduleId, builtinNightlyReckoningScheduleId],
          );
          const run = (await host.run(
            repoId,
            { kind: "schedule-run-now", scheduleId: builtinLedgerBackupScheduleId, idempotencyKey: "seed-run-1" },
            localAuth,
          )) as { outcome: string; code?: string };
          assert.equal(run.outcome, "applied", JSON.stringify(run));
          assert.equal(run.code, undefined);
          const backups = readdirSync(path.join(repo, scheduledLedgerBackupRoot));
          assert.equal(backups.length, 1);
          assert.match(backups[0] ?? "", /^ledger-backup-manual_[0-9a-f]{24}$/u);
          await host.close();
          // A second attach converges on the same two seeded schedules — no duplicates.
          host = await openDaemonHost({ daemonId: "builtin-seed-test", userRoot });
          await host.attachmentsSettled();
          const second = (await host.run(repoId, { kind: "schedule-list" }, localAuth)) as {
            schedules: readonly { scheduleId: string }[];
          };
          assert.deepEqual(
            second.schedules.map(({ scheduleId }) => scheduleId),
            [builtinLedgerBackupScheduleId, builtinNightlyReckoningScheduleId],
          );
        } finally {
          await host.close();
        }
      } finally {
        removeTempRepository(root);
      }
    },
  );

  // RBAC v2: background attachment cannot manufacture a principal or grants.
  test("an unsigned attach does not seed schedules as an implicit system principal", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-system-principal-")),
      repo = path.join(root, "repo"),
      userRoot = path.join(root, "user"),
      repoId = "builtin-system";
    let host: Awaited<ReturnType<typeof openDaemonHost>> | undefined;
    try {
      initHarnessRepo(repo, repoId);
      registerDaemonRepo({ canonicalRoot: repo, repoId, mode: "local", userRoot, createConvenienceLinks: false });
      for (let attach = 0; attach < 2; attach++) {
        host = await openDaemonHost({ daemonId: "builtin-system-test", userRoot });
        await host.attachmentsSettled();
        const reader = makeTaskEventReader({ repoId, rootDir: repo });
        try {
          const seeds = reader
            .read()
            .events.filter((event) => event.schema === "schedule-event/v1" && event.type === "schedule_created");
          assert.deepEqual(seeds, []);
        } finally {
          await reader.drain();
        }
        await host.close();
        host = undefined;
      }
    } finally {
      await host?.close();
      removeTempRepository(root);
    }
  });

  test(
    "an unsigned attach tolerates an orphaned builtin run without granting repository access",
    { timeout: 30_000 },
    async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-orphan-builtin-")),
        repo = path.join(root, "repo"),
        userRoot = path.join(root, "user"),
        repoId = "orphan-builtin";
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined,
        host: Awaited<ReturnType<typeof openDaemonHost>> | undefined;
      try {
        initHarnessRepo(repo, repoId);
        cell = await openRepoCell({
          repoId: workspaceId(repoId),
          rootDir: canonicalRoot(repo),
          ownerId: "orphan-builtin-seed",
          runtimeInstances: () => [],
        });
        await seedBuiltinSchedules({ cell, binding: actor });
        const seeded = (await cell.run(
          { kind: "schedule-show", scheduleId: builtinLedgerBackupScheduleId },
          actor,
        )) as {
          readonly schedule: ScheduleV1;
        };
        const claim = await cell.run(
          {
            kind: "schedule-claim",
            scheduleId: builtinLedgerBackupScheduleId,
            scheduledFor: nextScheduleOccurrence(
              seeded.schedule.spec.trigger,
              seeded.schedule.status.automaticEvaluatedThrough,
            ),
            idempotencyKey: "orphan-builtin-claim",
          },
          actor,
        );
        assert.equal(claim.outcome, "applied", JSON.stringify(claim));
        await cell.close();
        cell = undefined;

        registerDaemonRepo({ canonicalRoot: repo, repoId, mode: "local", userRoot, createConvenienceLinks: false });
        host = await openDaemonHost({ daemonId: "orphan-builtin-test", userRoot });
        await host.attachmentsSettled();
        assert.equal(host.status().repos.find((entry) => entry.repoId === repoId)?.state, "attached");

        const nonOwner = await host.run(
          repoId,
          { kind: "schedule-list" },
          {
            transportKind: "unix-socket",
            unixSocketOwnerBoundary: {
              ownerUid: (process.getuid?.() ?? 0) + 1_000,
              source: "unix-socket-filesystem-owner-boundary",
            },
          },
        );
        assert.equal(nonOwner.code, "authentication_required", JSON.stringify(nonOwner));

        // Positive control: once an authorized local operator signs in, the daemon settles the
        // orphaned builtin activeRun cleanly via hostBinding instead of failing with authorization_denied.
        await host.close();
        host = undefined;
        signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
        host = await openDaemonHost({ daemonId: "orphan-builtin-test", userRoot });
        await host.attachmentsSettled();
        const ownerAuth = {
          transportKind: "unix-socket" as const,
          unixSocketOwnerBoundary: {
            ownerUid: process.getuid?.() ?? 0,
            source: "unix-socket-filesystem-owner-boundary" as const,
          },
        };
        const shown = (await host.run(
          repoId,
          { kind: "schedule-show", scheduleId: builtinLedgerBackupScheduleId },
          ownerAuth,
        )) as { readonly schedule?: ScheduleV1 };
        const settledSchedule = shown.schedule;
        assert.equal(settledSchedule?.status.activeRun, null, "signed-in daemon must clear orphaned builtin activeRun");
        assert.equal(settledSchedule?.status.lastRun?.outcome, "unknown");
      } finally {
        await cell?.close();
        await host?.close();
        removeTempRepository(root);
      }
    },
  );

  test(
    "a backup worker that reports its result but never exits still settles, and is terminated",
    { timeout: 30_000 },
    async (t) => {
      // The incident shape: the worker finished every phase and posted its result, but a lingering
      // handle kept the thread from ever exiting, so settlement that waited on `exit` never came.
      const spawned: Worker[] = [];
      let terminates = 0;
      class LingeringBackupWorker extends Worker {
        constructor(_url: string | URL, options: WorkerOptions) {
          super(new URL("./schedule-backup-linger-worker.mjs", import.meta.url), options);
          spawned.push(this);
        }
        terminate(): Promise<number> {
          terminates += 1;
          return super.terminate();
        }
      }
      t.signal.addEventListener(
        "abort",
        () => {
          for (const worker of spawned) void worker.terminate();
        },
        { once: true },
      );
      const root = mkdtempSync(path.join(tmpdir(), "ha-schedule-backup-linger-"));
      try {
        const settled = await finishLedgerBackup(
          {
            rootDir: root,
            backupDir: path.join(root, scheduledLedgerBackupRoot, "ledger-backup-linger"),
            backupRoot: path.join(root, scheduledLedgerBackupRoot),
            now: new Date().toISOString(),
            policy: defaultLedgerBackupRetention,
          },
          async (work) => work(),
          LingeringBackupWorker,
        );
        assert.equal(settled.reusedSnapshot, true);
        assert.equal(terminates, 1, "the lingering worker must be terminated once its result settled");
      } finally {
        for (const worker of spawned) await worker.terminate();
        removeTempRepository(root);
      }
    },
  );

  describe("schedule-backup-queue", () => {
    const binding = withPolicyGroup(
      { actor: { principal: { personId: "backup-test" }, executor: null }, source: "local" as const },
      "contributor",
    );

    async function openFixture(root: string) {
      const repoId = workspaceId("backup-queue");
      provisionPolicyTestRepository(repoId);
      initHarnessRepo(root, repoId);
      const stateRoot = path.join(root, ".epoch"),
        authority = openPersistentWriterEpoch({ stateRoot, holderId: "backup-test" }),
        lease = authority.acquire(repoId, readLedgerWriterEpoch(repoId, root)),
        fence = {
          schema: "harness-writer-epoch-fence/v1" as const,
          stateRoot,
          repoId,
          holderId: lease.holderId,
          epoch: lease.epoch,
        };
      authority.close();
      await seedSettingsEvent({ repoId, rootDir: root, writerEpochFence: fence })?.drain();
      return openRepoWriterCell(
        {
          repoId,
          rootDir: canonicalRoot(root),
          ownerId: "backup-test",
          defaultWriterEpochFence: fence,
          runtimeDaemonRoute: {
            userRoot: path.join(root, ".daemon"),
            daemonId: "test",
            endpoint: path.join(root, ".daemon/test.sock"),
          },
          runtimeInstances: () => [],
          prepareDaemonGitEnvironment: async () => null,
        },
        await acquireWorkspaceLock(canonicalRoot(root)),
      );
    }

    for (const mode of ["manifest", "drill", "failure", "cleanup", "deadline", "capture-deadline"]) {
      const corrupt = mode === "failure";
      describe(`backup verification held (${mode})`, () => {
        let root: string,
          cell: Awaited<ReturnType<typeof openFixture>>,
          backup: ReturnType<Awaited<ReturnType<typeof openFixture>>["run"]> | undefined,
          older: string;
        const entered = Promise.withResolvers<void>(),
          action = {
            kind: "schedule-run-now",
            scheduleId: builtinLedgerBackupScheduleId,
            idempotencyKey: "queue-run",
          };
        let release: (() => void) | undefined,
          launches = 0;
        const spawned: Worker[] = [],
          deadlines: Array<() => void> = [],
          nativeSetTimeout = globalThis.setTimeout;
        let restoreMocks = () => {};
        after(
          async () => {
            release?.();
            try {
              await backup;
            } finally {
              try {
                await cell?.close();
              } finally {
                await closeScheduleBackupWorkers();
                restoreMocks();
                if (root) removeTempRepository(root);
              }
            }
          },
          { timeout: 30_000 },
        );
        // Cold fixture/worker startup is separate from the 15-second invariant budget.
        before(
          async () => {
            root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-backup-queue-")));
            cell = await openFixture(root);
            const timerMock = mock.method(
              globalThis,
              "setTimeout",
              (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
                if (delay === backupExecutionLimitMs) deadlines.push(() => callback(...args));
                return nativeSetTimeout(callback, delay, ...args);
              },
            );
            const control = new Int32Array(new SharedArrayBuffer(4)),
              NativeWorker = Worker;
            const workerMock = mock.method(
              workerThreads,
              "Worker",
              function (url: URL, options: workerThreads.WorkerOptions) {
                if ((options?.workerData as { kind?: string } | undefined)?.kind !== "ledger-backup-verification") {
                  return new NativeWorker(url, options);
                }
                const worker = new NativeWorker(
                  launches === 0 ? new URL("./schedule-backup-cleanup-barrier.fixture.ts", import.meta.url) : url,
                  {
                    ...options,
                    workerData: {
                      ...options.workerData,
                      moduleUrl: url.href,
                      control,
                      phase:
                        mode === "capture-deadline"
                          ? "capture"
                          : mode === "failure" || mode === "deadline"
                            ? "drill"
                            : mode,
                      root,
                      holdAt: path.join(
                        root,
                        scheduledLedgerBackupRoot,
                        "ledger-backup-manual_000000000000000000000001",
                      ),
                    },
                  },
                );
                const emit = worker.emit;
                worker.emit = (event: string | symbol, ...args: unknown[]): boolean => {
                  if (event === "message" && args[0] && typeof args[0] === "object" && "backupHeld" in args[0]) {
                    entered.resolve();
                    return true;
                  }
                  return emit.call(worker, event, ...args);
                };
                launches++;
                spawned.push(worker);
                release = () => {
                  Atomics.store(control, 0, 2);
                  Atomics.notify(control, 0);
                };
                return worker;
              },
            );
            restoreMocks = () => {
              timerMock.mock.restore();
              workerMock.mock.restore();
              syncBuiltinESMExports();
            };
            syncBuiltinESMExports();
            await seedBuiltinSchedules({ cell, binding });
            older = path.join(root, scheduledLedgerBackupRoot, "ledger-backup-manual_000000000000000000000001");
            mkdirSync(older, { recursive: true });
            writeFileSync(
              path.join(older, "manifest.json"),
              JSON.stringify({
                schema: "ledger-backup/v1",
                createdAt: "2020-01-01T00:00:00.000Z",
                registration: null,
                files: [],
              }),
            );
            await cell.run(
              {
                kind: "schedule-update",
                scheduleId: builtinLedgerBackupScheduleId,
                keepMonthly: false,
                idempotencyKey: "retention-policy",
              },
              binding,
            );
            backup = cell.run(action, binding);
            await Promise.race([
              entered.promise,
              backup.then((receipt) => {
                throw new Error(`Backup ended before barrier: ${JSON.stringify(receipt)}`);
              }),
            ]);
          },
          { timeout: 60_000 },
        );
        test(
          "normal writes and duplicate claims complete while backup verification is held",
          { timeout: 15_000 },
          async (t) => {
            if (mode === "deadline" || mode === "capture-deadline") {
              assert.equal(deadlines.length, 1);
              assert.notEqual(spawned[0]!.threadId, -1);
              deadlines[0]!();
              const result = await backup!;
              release = undefined;
              assert.equal(result.outcome, "applied");
              assert.equal(result.code, "schedule_builtin_failed");
              assert.equal(spawned[0]!.threadId, -1, "physical worker exited before settlement returns");
              const shown = (await cell.run(
                { kind: "schedule-show", scheduleId: builtinLedgerBackupScheduleId },
                binding,
              )) as unknown as { schedule: ScheduleV1 };
              assert.equal(shown.schedule.status.activeRun, null);
              assert.equal(shown.schedule.status.lastRun!.outcome, "failed");
              assert.match(shown.schedule.status.lastRun!.detail!, /backup worker exceeded 1800000ms/);
              const successor = await cell.run({ ...action, idempotencyKey: "after-expired-worker" }, binding);
              assert.equal(successor.outcome, "applied");
              assert.equal(successor.code, undefined);
              assert.equal(launches, 2);
              const next = (await cell.run(
                { kind: "schedule-show", scheduleId: builtinLedgerBackupScheduleId },
                binding,
              )) as unknown as { schedule: ScheduleV1 };
              assert.equal(next.schedule.status.activeRun, null);
              assert.equal(next.schedule.status.lastRun!.outcome, "succeeded");
              t.diagnostic(
                JSON.stringify({
                  phase: mode,
                  terminatedThread: spawned[0]!.threadId,
                  outcome: shown.schedule.status.lastRun!.outcome,
                  nextOutcome: next.schedule.status.lastRun!.outcome,
                }),
              );
              return;
            }
            const name = readdirSync(path.join(root, scheduledLedgerBackupRoot)).find(
                (entry) => entry !== path.basename(older),
              ),
              backupDir = path.join(root, scheduledLedgerBackupRoot, name!),
              cut =
                mode === "manifest"
                  ? {
                      accepted: {
                        revision: readOfflineLedgerEvents({ rootInput: path.join(backupDir, "payload") }).length,
                      },
                      files: [],
                    }
                  : readVerifiedLedgerBackup(backupDir);
            if (mode === "manifest") assert.equal(existsSync(path.join(backupDir, "manifest.json")), false);
            const schedulePath = path.join(
                backupDir,
                "payload/harness/schedules",
                `${builtinLedgerBackupScheduleId}.json`,
              ),
              frozenSchedule = JSON.parse(readFileSync(schedulePath, "utf8")) as {
                spec: { target: { params: { keepDays: number } } };
              };
            const frozenEvents = readOfflineLedgerEvents({ rootInput: path.join(backupDir, "payload") }) as readonly {
                type: string;
                payload: { schedule: ScheduleV1 };
              }[],
              frozenClaim = frozenEvents.findLast((event) => event.type === "schedule_occurrence_claimed");
            assert.ok(frozenClaim);
            assert.equal(
              path.basename(backupDir),
              `ledger-backup-${frozenClaim.payload.schedule.status.activeRun!.occurrenceId}`,
            );
            assert.deepEqual(
              frozenSchedule.spec.target.params,
              frozenClaim.payload.schedule.spec.target.kind === "builtin"
                ? frozenClaim.payload.schedule.spec.target.params
                : undefined,
            );
            assert.equal(frozenSchedule.spec.target.params.keepDays, 3);
            assert.equal(cell.status().queueDepth, 0);
            const write = await cell.run(
              {
                kind: "schedule-update",
                scheduleId: builtinLedgerBackupScheduleId,
                keepDays: 7,
                idempotencyKey: "during-drill",
              },
              binding,
            );
            assert.equal(write.outcome, "applied");
            assert.ok((write.revision ?? 0) > cut.accepted.revision);
            assert.deepEqual(JSON.parse(readFileSync(schedulePath, "utf8")), frozenSchedule);
            if (mode !== "manifest")
              assert.equal(readVerifiedLedgerBackup(backupDir).accepted.revision, cut.accepted.revision);
            const read = await cell.run({ kind: "schedule-show", scheduleId: builtinLedgerBackupScheduleId }, binding);
            assert.equal(read.outcome, "applied");
            const replay = cell.run(action, binding);
            const duplicate = await cell.run({ ...action, idempotencyKey: "other-claim" }, binding);
            assert.equal(duplicate.outcome, "op_rejected");
            assert.equal(launches, 1);
            if (corrupt) {
              const file = cut.files.find((entry) => entry.method === "copy");
              assert.ok(file);
              writeFileSync(path.join(backupDir, "payload", file.path), "broken snapshot");
            }
            release!();
            release = undefined;
            const result = await backup!;
            assert.equal(result.outcome, "applied");
            assert.equal(result.code, corrupt ? "schedule_builtin_failed" : undefined);
            await closeScheduleBackupWorkers();
            assert.equal(spawned[0]!.threadId, -1, "pooled backup worker exits cleanly on pool close");
            assert.equal((await replay).opId, result.opId);
            assert.equal(existsSync(older), corrupt);
            if (!corrupt) {
              const shadows = path.join(root, ".harness/restore-drills"),
                restored = readOfflineLedgerEvents({ rootInput: path.join(shadows, readdirSync(shadows)[0]!) });
              assert.equal(restored.length, cut.accepted.revision);
              assert.equal(readVerifiedLedgerBackup(backupDir).accepted.revision, cut.accepted.revision);
              assert.equal(JSON.stringify(restored).includes("during-drill"), false);
            }
            const shown = (await cell.run(
              { kind: "schedule-show", scheduleId: builtinLedgerBackupScheduleId },
              binding,
            )) as unknown as { schedule: { status: { activeRun: unknown; lastRun: { outcome: string } } } };
            assert.equal(shown.schedule.status.activeRun, null);
            assert.equal(shown.schedule.status.lastRun.outcome, corrupt ? "failed" : "succeeded");
          },
        );
      });
    }

    // Cleanup may release a worker while it is still importing its executor module.
    test("a barrier preserves release received before hold", { timeout: 15_000 }, async (t) => {
      const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-backup-early-release-"))),
        control = new Int32Array(new SharedArrayBuffer(4)),
        source = path.join(root, "source"),
        destination = path.join(root, "payload", "copy");
      mkdirSync(path.dirname(destination));
      writeFileSync(source, "released");
      Atomics.store(control, 0, 2);
      const worker = new Worker(new URL("./schedule-backup-cleanup-barrier.fixture.ts", import.meta.url), {
        workerData: {
          control,
          phase: "capture",
          source,
          destination,
          moduleUrl: `data:text/javascript,${encodeURIComponent(
            'import { cpSync } from "node:fs"; import { workerData } from "node:worker_threads"; cpSync(workerData.source, workerData.destination);',
          )}`,
        },
      });
      t.after(async () => {
        await worker.terminate();
        removeTempRepository(root);
      });
      assert.deepEqual(await once(worker, "exit"), [0]);
      assert.equal(Atomics.load(control, 0), 2);
      assert.equal(readFileSync(destination, "utf8"), "released");
    });
  });

  describe("schedule-latched-terminal-settlement", () => {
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
            assert.equal(
              claimIndex < dispatchIndex && dispatchIndex < terminalIndex && terminalIndex < settleIndex,
              true,
            );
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
            assert.equal(
              settlement?.type === "schedule_run_settled" && settlement.payload.schedule.status.activeRun,
              null,
            );
            assert.equal(
              settlement?.type === "schedule_run_settled" &&
                settlement.payload.schedule.status.lastRun?.runtimeSessionId,
              runtimeSessionId,
            );

            await runOccurrence(
              cell,
              scheduleId,
              "run-success-verdict",
              "done\nHARNESS-OUTCOME: succeeded",
              "succeeded",
              {
                output: () => output,
                exit: () => exit,
              },
            );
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
              return (
                schedule.status.activeRun === null && schedule.status.lastRun?.runtimeSessionId === runtimeSessionId
              );
            }, "latched runtime terminal settlement to reach the Schedule projection");
            assert.equal(cell.status().state, "unavailable");

            const events = makeTaskEventReader({ repoId, rootDir: root }).read().events,
              claimIndex = events.findIndex((event) => event.type === "schedule_occurrence_claimed"),
              dispatchIndex = events.findIndex((event) => event.type === "runtime_dispatch_requested"),
              terminalIndex = events.findIndex((event) => event.type === "runtime_session_outcome_observed"),
              settleIndex = events.findIndex((event) => event.type === "schedule_run_settled"),
              settlement = events[settleIndex];
            assert.equal(
              claimIndex < dispatchIndex && dispatchIndex < terminalIndex && terminalIndex < settleIndex,
              true,
            );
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
  });
});

// --- Consolidated from scheduler-attached-wakeup.integration.test.ts ---
describe("scheduler-attached-wakeup", () => {
  const cases = createSchedulerAttachedWakeupCases();
  test("A: registry attached recovery wakes a skipped due builtin without refreshing duplicate status", cases.case0);
  test("remote-edge session expiry pauses with a login instruction and resumes after refresh", cases.case1);
  for (const rejectMissed of [false, true]) {
    test(`B: continuously attached builtin wakes after mixed missed settlement (peer rejected=${rejectMissed})`, (t) =>
      cases.caseLoop2(rejectMissed, t));
  }
  test(
    "performOpenRegistered closes discarded cells safely and preserves the original error if close throws",
    cases.case3,
  );
  test("RepoCell runtime outcome delivered during close does not settle against the closed cell", cases.case4);
});

// --- Consolidated from schedules-gui-read.integration.test.ts ---
describe("schedules-gui-read", () => {
  const cases = createSchedulesGuiReadCases();
  test(
    "local mode: the schedules GUI read joins definition, run projection, and execution rights",
    { timeout: 30_000 },
    cases.case0,
  );
  test(
    "remote-center: the read serves definitions and projection only, with catalog-routed blockers",
    { timeout: 30_000 },
    cases.case1,
  );
});
