// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { withPolicyGroup, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import path from "node:path";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellBinding, WriteReceipt } from "../src/daemon-host/repo-cell-types.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
  registerFixtureRuntimeInstance,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
} from "./repo-settings.fixture.ts";
import { createRealizedTaskPlanFixture, realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { DatabaseSync } from "node:sqlite";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";

describe("lease-dead-zone-recovery.integration.test.ts", () => {
  type Cell = Awaited<ReturnType<typeof openRepoCell>>;

  const holderBinding: RepoCellBinding = withPolicyGroup(
    {
      actor: { principal: { personId: "person-holder" }, executor: null },
      source: "local",
    },
    "admin",
  );
  const peerBinding: RepoCellBinding = withPolicyGroup(
    {
      actor: { principal: { personId: "person-peer" }, executor: null },
      source: "local",
    },
    "admin",
  );

  test("an expired current-round lease is recoverable by any repo-write actor through ha task start", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lease-dead-zone-"));
    let clock = new Date("2026-09-12T00:00:00.000Z");
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("lease-dead-zone"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "lease-dead-zone",
        now: () => clock.toISOString(),
      });
      const created = await createRealizedTaskPlanFixture(
        rootDir,
        () =>
          cell!.run(
            { kind: "task-create", taskId: "task_dead_zone", title: "Lease dead zone recovery", presetId: "docs-task" },
            holderBinding,
          ),
        (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, holderBinding),
        "Lease dead zone recovery",
      );
      const packagePath = String(created.packagePath);
      const started = (await cell.run(
        { kind: "task-start", taskId: "task_dead_zone", executionId: "exe_dead_zone", ttlMs: 60_000 },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(started.outcome, "applied", JSON.stringify(started));

      // The holder is gone and no settlement released the lease: past TTL the stored lease reads
      // orphaned, and before the fix both `ha task start` forms rejected with invalid_transition
      // while the round's execution stayed active (T1-random-baseline).
      clock = new Date("2026-09-12T02:00:00.000Z");
      for (const [binding, holder] of [
        [holderBinding, /held by you/u],
        [peerBinding, /held by another actor/u],
      ] as const) {
        const shown = await cell.run({ kind: "task-show", taskId: "task_dead_zone" }, binding),
          evidence = JSON.parse(String(shown.evidence)) as {
            lease: { phase: string };
            completionNext: { action: string; reason: string };
          };
        t.diagnostic(JSON.stringify(evidence.completionNext));
        assert.equal(evidence.lease.phase, "orphaned");
        assert.match(evidence.completionNext.reason, /orphaned/u);
        assert.match(evidence.completionNext.reason, holder);
        assert.doesNotMatch(evidence.completionNext.reason, /lease was released/u);
        assert.equal(evidence.completionNext.action, "ha task start task_dead_zone");
      }
      const rejoined = (await cell.run({ kind: "task-start", taskId: "task_dead_zone" }, peerBinding)) as WriteReceipt;
      assert.equal(rejoined.outcome, "applied", JSON.stringify(rejoined));
      assert.equal(rejoined.executionId, "exe_dead_zone", "the plain form rejoins the round's active execution");

      // The recovery must leave the write chain usable: the new holder can submit.
      const artifacts = path.join(rootDir, "harness", packagePath, "artifacts");
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(path.join(artifacts, "report.md"), "# Evidence\n\nTakeover receipt under test.\n");
      const worktreeArtifacts = path.join(rootDir, ".worktrees", "task_dead_zone", "harness", packagePath, "artifacts");
      mkdirSync(worktreeArtifacts, { recursive: true });
      writeFileSync(path.join(worktreeArtifacts, "report.md"), "# Evidence\n\nTakeover receipt under test.\n");
      const artifactReceipt = (await cell.run(
        { kind: "doc-submit", taskId: "task_dead_zone" },
        peerBinding,
      )) as WriteReceipt;
      assert.equal(artifactReceipt.outcome, "applied", JSON.stringify(artifactReceipt));
      const closeoutBody =
          "## Summary\nRecovered after lease expiry. " +
          `artifact:${packagePath}/artifacts/report.md@${String(artifactReceipt.revision)}\n` +
          "## Verification\n- Targeted test passed.\n" +
          "## Residual Risk\n- None.\n" +
          "## Same Mechanism Elsewhere\n- None.\n",
        closeoutPath = path.join(rootDir, "harness", packagePath, "closeout.md"),
        worktreeCloseoutPath = path.join(
          rootDir,
          ".worktrees",
          "task_dead_zone",
          "harness",
          packagePath,
          "closeout.md",
        );
      for (const file of [closeoutPath, worktreeCloseoutPath]) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, closeoutBody);
      }
      assert.equal(
        (await cell.run({ kind: "doc-submit", paths: [`${packagePath}/closeout.md`] }, peerBinding)).outcome,
        "applied",
      );
      const submitted = (await cell.run(
        { kind: "task-submit", taskId: "task_dead_zone", executionId: "exe_dead_zone" },
        peerBinding,
      )) as WriteReceipt;
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("the task owner can force-release an abandoned lease, rejoin its execution, and submit the closeout", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lease-force-takeover-"));
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("lease-force-takeover"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "lease-force-takeover",
      });
      const taskId = "task_force_takeover",
        executionId = "exe_force_takeover",
        packagePath = await createReadyTask(cell, rootDir, taskId, "Force takeover after dispatch death");
      const workerBinding = withPolicyGroup(
        {
          actor: {
            principal: holderBinding.actor.principal,
            executor: { kind: "agent" as const, id: "runtime-session:worker-429" },
          },
          source: "local" as const,
        },
        "admin",
      );
      const started = (await cell.run(
        { kind: "task-start", taskId, executionId, ttlMs: 3_600_000 },
        workerBinding,
      )) as WriteReceipt;
      assert.equal(started.outcome, "applied", JSON.stringify(started));

      // The agent session ended after a provider 429; no heartbeat or release reached the ledger.
      const closeoutBody =
          "## Summary\nThe delivery was ready before the worker session ended.\n" +
          "## Verification\nThe task owner recovered the existing execution.\n" +
          "## Residual Risk\nNo provider retry was attempted.\n" +
          "## Same Mechanism Elsewhere\nRuntime-session leases use the same task-start fencing sequence.\n",
        closeoutPaths = [
          path.join(rootDir, "harness", packagePath, "closeout.md"),
          path.join(rootDir, ".worktrees", taskId, "harness", packagePath, "closeout.md"),
        ];
      for (const file of closeoutPaths) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, closeoutBody);
      }
      const foreignTakeover = (await cell.run(
        {
          kind: "task-release",
          taskId,
          forceTakeover: true,
          reason: "Attempt a takeover from a different principal.",
        },
        peerBinding,
      )) as WriteReceipt;
      assert.equal(foreignTakeover.outcome, "op_rejected", JSON.stringify(foreignTakeover));
      assert.equal(foreignTakeover.code, "lease_conflict");

      const ownerWithoutReason = (await cell.run(
        { kind: "task-release", taskId, forceTakeover: true },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(ownerWithoutReason.outcome, "op_rejected", JSON.stringify(ownerWithoutReason));
      assert.equal(ownerWithoutReason.code, "invalid_command");

      const released = (await cell.run(
        {
          kind: "task-release",
          taskId,
          forceTakeover: true,
          reason: "Worker session ended after provider HTTP 429; preserve and submit the existing closeout.",
        },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(released.outcome, "applied", JSON.stringify(released));
      const releaseEvent = makeTaskEventReader({
        repoId: workspaceId("lease-force-takeover"),
        rootDir: canonicalRoot(rootDir),
      }).readEvent(released.opId);
      assert.equal(releaseEvent?.type, "lease_released");
      if (releaseEvent?.type === "lease_released")
        assert.equal(
          releaseEvent.payload.mutation.reason,
          "Owner forced lease release: Worker session ended after provider HTTP 429; preserve and submit the existing closeout.",
        );

      const rejoined = (await cell.run({ kind: "task-start", taskId, executionId }, holderBinding)) as WriteReceipt;
      assert.equal(rejoined.outcome, "applied", JSON.stringify(rejoined));
      assert.equal(rejoined.executionId, executionId, "takeover must preserve the unsubmitted execution");
      const staleWrite = (await cell.run(
        { kind: "task-progress-append", taskId, text: "stale worker write" },
        workerBinding,
      )) as WriteReceipt;
      assert.equal(staleWrite.outcome, "op_rejected", JSON.stringify(staleWrite));

      const synced = (await cell.run(
        { kind: "doc-submit", paths: [`${packagePath}/closeout.md`] },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(synced.outcome, "applied", JSON.stringify(synced));
      const submitted = (await cell.run({ kind: "task-submit", taskId, executionId }, holderBinding)) as WriteReceipt;
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("naming a foreign execution id explains the round's active execution to rejoin", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lease-dead-zone-foreign-"));
    let clock = new Date("2026-09-12T00:00:00.000Z");
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("lease-dead-zone-foreign"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "lease-dead-zone-foreign",
        now: () => clock.toISOString(),
      });
      await createReadyTask(cell, rootDir, "task_foreign_id", "Foreign execution id guidance");
      const started = (await cell.run(
        { kind: "task-start", taskId: "task_foreign_id", executionId: "exe_foreign", ttlMs: 60_000 },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      clock = new Date("2026-09-12T02:00:00.000Z");

      const rejected = (await cell.run(
        { kind: "task-start", taskId: "task_foreign_id", executionId: "exe_not_in_round" },
        peerBinding,
      )) as WriteReceipt;
      assert.equal(rejected.outcome, "op_rejected");
      assert.equal(rejected.code, "invalid_transition");
      assert.equal(
        rejected.diagnostic?.expectation,
        `Current round already has active execution exe_foreign; run ha task start task_foreign_id ` +
          `without --execution-id, or with --execution-id exe_foreign, to rejoin it`,
        JSON.stringify(rejected.diagnostic),
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("ReturnToPlanned frees the round so ha task start allocates a fresh execution", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lease-dead-zone-return-"));
    const clock = new Date("2026-09-12T00:00:00.000Z");
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("lease-dead-zone-return"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "lease-dead-zone-return",
        now: () => clock.toISOString(),
      });
      await createReadyTask(cell, rootDir, "task_return_round", "ReturnToPlanned round release");
      const started = (await cell.run(
        { kind: "task-start", taskId: "task_return_round", executionId: "exe_return_round" },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const released = (await cell.run(
        { kind: "task-release", taskId: "task_return_round", reason: "Resetting the round" },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(released.outcome, "applied", JSON.stringify(released));
      const returned = (await cell.run(
        { kind: "task-transition", taskId: "task_return_round", status: "planned", reason: "Resetting the round" },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(returned.outcome, "applied", JSON.stringify(returned));

      // Before the fix the released-but-active execution kept claiming the round: the plain form
      // silently rejoined it and a fresh id was the only thing `ha task start` could not do.
      const fresh = (await cell.run({ kind: "task-start", taskId: "task_return_round" }, peerBinding)) as WriteReceipt;
      assert.equal(fresh.outcome, "applied", JSON.stringify(fresh));
      assert.notEqual(fresh.executionId, "exe_return_round", "a fresh execution is allocated for the new round");
      assert.equal(String(fresh.executionId).startsWith("exe_"), true);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("an archived dead-zone task reopens and rejoins its execution through ha task start --execution-id", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lease-dead-zone-archive-"));
    let clock = new Date("2026-09-12T00:00:00.000Z");
    let cell: Cell | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("lease-dead-zone-archive"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "lease-dead-zone-archive",
        now: () => clock.toISOString(),
      });
      await createReadyTask(cell, rootDir, "task_archive_dz", "Archived dead-zone recovery");
      const started = (await cell.run(
        { kind: "task-start", taskId: "task_archive_dz", executionId: "exe_archive_dz", ttlMs: 60_000 },
        holderBinding,
      )) as WriteReceipt;
      assert.equal(started.outcome, "applied", JSON.stringify(started));

      // The holder is gone and past TTL the stored lease reads orphaned. Before the fix the
      // active_lease guard rejected task-archive itself, so the T1-random-baseline recovery
      // chain (archive, then reopen, then start --execution-id) died at step one for any
      // actor who could not release the orphaned lease.
      clock = new Date("2026-09-12T02:00:00.000Z");
      const archived = (await cell.run(
        { kind: "task-archive", taskId: "task_archive_dz", reason: "Holder gone; parking the dead round" },
        peerBinding,
      )) as WriteReceipt;
      assert.equal(archived.outcome, "applied", JSON.stringify(archived));
      const reopened = (await cell.run(
        { kind: "task-reopen", taskId: "task_archive_dz", reason: "Recovering the parked execution" },
        peerBinding,
      )) as WriteReceipt;
      assert.equal(reopened.outcome, "applied", JSON.stringify(reopened));
      const rejoined = (await cell.run(
        { kind: "task-start", taskId: "task_archive_dz", executionId: "exe_archive_dz" },
        peerBinding,
      )) as WriteReceipt;
      assert.equal(rejoined.outcome, "applied", JSON.stringify(rejoined));
      assert.equal(rejoined.executionId, "exe_archive_dz", "reopen leaves the round recoverable");
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  async function createReadyTask(cell: Cell, rootDir: string, taskId: string, title: string): Promise<string> {
    const created = await createRealizedTaskPlanFixture(
      rootDir,
      async () => {
        const created = await cell.run({ kind: "task-create", taskId, title }, holderBinding);
        await waitForFixturePublication(cell, created.opId, holderBinding);
        return created;
      },
      (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, holderBinding),
      title,
    );
    return String(created.packagePath);
  }

  function initRepo(rootDir: string): void {
    git(rootDir, "init", "-q");
    git(rootDir, "config", "user.name", "Lease Dead Zone Test");
    git(rootDir, "config", "user.email", "lease-dead-zone@example.invalid");
    git(rootDir, "commit", "--allow-empty", "-qm", "base");
  }

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
});

// Consolidated verbatim from packages/daemon/test/lease-reservation.integration.test.ts
describe("lease-reservation.integration.test.ts", () => {
  const definition: AgentDefinitionSnapshot = {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId: "codex-lease-worker",
    installationId: "installation-codex-lease-worker",
    kindId: "codex",
    providerId: "openai",
    model: "gpt-5.6-sol",
    reasoningEffort: "high",
    endpointKind: "custom",
    baseUrlHash: "sha256:289d412cd8961bf0",
    authMode: "subscription",
  };
  test("task-bound spawn exit keeps its released execution visible after a v12 cache restart", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-lease-reservation-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "lease-reservation",
      taskId = "task-lease-reservation",
      executionId = "exec-lease-reservation",
      uid = process.getuid?.() ?? 0,
      installation: RuntimeInstallationWitness = {
        installationId: definition.installationId,
        kindId: definition.kindId,
        executablePath: writeProviderExecutable(path.join(parent, "codex-stub.mjs"), "process.exit(0);\n"),
        version: "1.0.0",
        observedAt: "2026-08-25T00:00:00.000Z",
      },
      auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: {
          ownerUid: uid,
          source: "unix-socket-filesystem-owner-boundary",
        },
      } as const;
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    initRepo(root, uid);
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });

    const open = async (daemonId: string) => {
      const host = await openDaemonHost({
        daemonId,
        userRoot,
        runtimeDiscover: () => [installation],
        runtimeLaunch: (_request, persistence) => {
          const pid = syntheticStoppedPid();
          return {
            pid,
            onOutput: (listener) => {
              queueMicrotask(() =>
                listener(
                  [
                    { type: "thread.started", thread_id: "provider-lease-reservation" },
                    { type: "item.completed", item: { id: "done", type: "agent_message", text: "done" } },
                    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
                  ]
                    .map((event) => JSON.stringify(event))
                    .join("\n") + "\n",
                ),
              );
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              queueMicrotask(() => {
                recordStoppedFixtureContainment(persistence, pid);
                listener(0);
              });
            },
            terminate: () => undefined,
          };
        },
      });
      await host.attachmentsSettled();
      return host;
    };

    let host = await open("lease-reservation-before");
    try {
      await registerFixtureRuntimeInstance(host, repoId, auth, {
        instanceId: definition.instanceId,
        name: "Codex Lease Worker",
        kindId: definition.kindId,
        installationId: definition.installationId,
        providerId: definition.providerId,
        models: [definition.model],
        codex: { reasoningEffort: definition.reasoningEffort },
        authMode: definition.authMode,
      });
      const created = await host.run(repoId, { kind: "task-create", taskId, title: "Lease reservation" }, auth);
      assert.equal(created.outcome, "applied");
      const publication = await host.run(
        repoId,
        {
          kind: "receipt-show",
          opId: String(created.opId),
          waitFor: ["git_verified", "worktree_visible"],
          timeoutMs: 5000,
        },
        auth,
      );
      assert.equal(publication.wait?.state, "satisfied", JSON.stringify(publication));
      await realizeTaskPlanFixture(root, String((created as Record<string, unknown>).packagePath), (planPath) =>
        host.run(repoId, { kind: "doc-submit", paths: [planPath] }, auth),
      );
      assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
      const spawned = await host.spawnRuntime(
        repoId,
        {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Finish the task-bound runtime session.",
          taskId,
          dispatchKey: "lease-reservation-spawn",
        },
        auth,
      );
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
      // The daemon-side parked wait is the settlement event; the event-store read below cannot race
      // the outcome append it waits for.
      await host.awaitRuntimeSessions(repoId, { runtimeSessionIds: [spawned.runtimeSessionId] }, auth);
      assert.ok(
        makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.some(
            (event) =>
              event.type === "runtime_session_outcome_observed" &&
              event.payload.runtimeSessionId === spawned.runtimeSessionId,
          ),
        "the settled runtime outcome must be recorded",
      );
    } finally {
      await host.close();
    }

    const cache = defaultLifecycleTaskProjectionPath(root),
      stale = new DatabaseSync(cache);
    stale.exec("UPDATE projection_meta SET schema_version = 12 WHERE singleton = 1");
    stale.prepare("DELETE FROM entity_projection WHERE entity_kind = 'execution' AND task_id = ?").run(taskId);
    stale.close();

    host = await open("lease-reservation-after");
    try {
      const released = await host.run(repoId, { kind: "task-release", taskId }, auth);
      assert.equal(released.outcome, "op_rejected", JSON.stringify(released));
      assert.equal(released.code, "lease_not_found", JSON.stringify(released));
      const events = makeTaskEventReader({ repoId, rootDir: root }).read().events,
        sequence = events.map((event) => event.type),
        started = sequence.indexOf("execution_started"),
        bound = sequence.indexOf("runtime_session_task_bound"),
        // Dispatch handoff adds an earlier dispatcher release; settlement is the release after bind.
        release = sequence.indexOf("lease_released", bound + 1),
        outcome = sequence.indexOf("runtime_session_outcome_observed");
      assert.ok(started >= 0 && started < bound, sequence.join(" -> "));
      assert.ok(bound < release && release < outcome, sequence.join(" -> "));

      const rebuilt = new DatabaseSync(cache, { readOnly: true, timeout: 5000 }),
        version = rebuilt.prepare("SELECT schema_version FROM projection_meta WHERE singleton = 1").get() as {
          readonly schema_version: number;
        },
        execution = rebuilt
          .prepare("SELECT entity_id FROM entity_projection WHERE entity_kind = 'execution' AND task_id = ?")
          .get(taskId) as { readonly entity_id: string } | undefined;
      rebuilt.close();
      assert.ok(version.schema_version > 12, `schema ${version.schema_version} did not migrate past v12`);
      assert.equal(execution?.entity_id, executionId);
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  function initRepo(root: string, uid: number): void {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    git(root, "init", "-q");
    git(root, "config", "user.name", "Lease Test");
    git(root, "config", "user.email", "lease@example.invalid");
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: lease-reservation\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );
    writeFileSync(
      path.join(root, "harness/people.yaml"),
      `${JSON.stringify(
        {
          schema: "harness-people/v1",
          people: [
            {
              personId: "owner",
              displayName: "Owner",
              roles: ["owner"],
              credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(uid) }],
            },
          ],
          roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write"] }],
        },
        null,
        2,
      )}\n`,
    );
    git(root, "add", "harness");
    git(root, "commit", "-qm", "fixture");
  }

  function git(root: string, ...args: string[]): void {
    execFileSync("git", ["-C", root, ...args]);
  }
});

// Consolidated verbatim from packages/daemon/test/lease-session-handoff.integration.test.ts
describe("lease-session-handoff.integration.test.ts", () => {
  const binding = (session: string, personId = "person-owner") =>
    withPolicyGroup(
      {
        actor: { principal: { personId }, executor: { kind: "agent" as const, id: session } },
        source: "local" as const,
      },
      "admin",
    );

  test("same person explicitly releases another session's lease once, audits the handoff and rejoins", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-lease-session-handoff-")),
      repoId = "lease-session-handoff",
      taskId = "task-session-handoff",
      holder = binding("claude-session:previous"),
      replacement = binding("codex-session:replacement"),
      concurrent = binding("claude-session:concurrent"),
      reason = "Owner handed coordination from Claude to Codex.";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
      git("init", "--quiet");
      git("config", "user.name", "Lease Session Fixture");
      git("config", "user.email", "lease-session@example.invalid");
      git("commit", "--allow-empty", "--quiet", "-m", "base");
      cell = await openRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(rootDir),
        ownerId: repoId,
      });
      const created = await cell.run({ kind: "task-create", taskId, title: "Session handoff" }, holder);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, holder);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, holder),
      );
      const started = await cell.run({ kind: "task-start", taskId }, holder);
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await waitForFixturePublication(cell, started.opId, holder);
      const show = await cell.run({ kind: "task-show", taskId }, holder),
        before = JSON.parse(String(show.evidence)),
        reader = makeTaskEventReader({ repoId, rootDir }),
        releaseCount = () =>
          reader.read().events.filter((event) => event.schema === "task-event/v1" && event.type === "lease_released")
            .length;
      assert.equal((await cell.run({ kind: "task-release", taskId }, replacement)).code, "lease_conflict");
      assert.equal(
        (await cell.run({ kind: "task-release", taskId, reason: "   " }, replacement)).code,
        "lease_conflict",
      );
      assert.equal(
        (await cell.run({ kind: "task-release", taskId, reason }, binding("other-session", "person-other"))).code,
        "lease_conflict",
      );
      assert.equal(releaseCount(), 0, "refusals must not publish a release");
      const results = await Promise.all([
        cell.run({ kind: "task-release", taskId, reason }, replacement),
        cell.run({ kind: "task-release", taskId, reason }, concurrent),
      ]);
      assert.equal(results.filter((receipt) => receipt.outcome === "applied").length, 1, JSON.stringify(results));
      assert.equal(results.filter((receipt) => receipt.outcome === "op_rejected").length, 1, JSON.stringify(results));
      const winner = results.find((receipt) => receipt.outcome === "applied")!;
      await waitForFixturePublication(cell, winner.opId, holder);
      assert.equal(releaseCount(), 1);
      const event = reader
        .read()
        .events.find((event) => event.schema === "task-event/v1" && event.type === "lease_released");
      assert.ok(event?.schema === "task-event/v1" && event.type === "lease_released");
      assert.ok([replacement.actor.executor.id, concurrent.actor.executor.id].includes(event.actor.executor!.id));
      assert.equal(event.actor.principal.personId, holder.actor.principal.personId);
      assert.deepEqual(event.payload.releasedLease.actor, holder.actor);
      assert.equal(event.payload.releasedLease.version, before.lease.version);
      assert.equal(event.payload.mutation.reason, reason);
      assert.ok(Number.isFinite(Date.parse(event.occurredAt)));
      const projection = makeTaskProjection({
        rootDir,
        eventStore: reader,
        projectionPath: path.join(rootDir, ".harness", "cache", "replay-check.sqlite"),
      });
      try {
        projection.rebuild();
        assert.equal(projection.read(taskId).snapshot.lease, null, "release survives canonical replay");
      } finally {
        projection.close();
      }
      const rejoined = await cell.run({ kind: "task-start", taskId }, replacement);
      assert.equal(rejoined.outcome, "applied", JSON.stringify(rejoined));
      await waitForFixturePublication(cell, rejoined.opId, replacement);
      const after = JSON.parse(String((await cell.run({ kind: "task-show", taskId }, replacement)).evidence));
      assert.deepEqual(after.lease.actor, replacement.actor);
      assert.equal(after.lease.executionId, before.lease.executionId, "handoff retains the current round");
      assert.ok(after.lease.version > before.lease.version);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});
