// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes, readSettingsFacet } from "@harness-anything/kernel";
import { runtimeSteering } from "@harness-anything/kernel/internal/domain/runtime-instance-scheduling.ts";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createRealizedTaskPlanFixture, realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instances.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { resolveContainedPath } from "../src/daemon-host/contained-path.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import {
  canonicalRoot,
  commandDescriptorForAction,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import type { RepoCell } from "../src/daemon-host/repo-cell.ts";
import { resolveRuntimeCwd } from "../src/daemon-host/runtime-spawn-mission.ts";
import { launchNative } from "../src/daemon-host/runtime-spawn-process.ts";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { openTerminalHost } from "../src/daemon-host/terminal-host.ts";
import type { TmuxController } from "../src/daemon-host/terminal-tmux.ts";
import { cli, initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { grantTestPolicyGroups, revokeTestPolicyActions, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import {
  commitDelivery,
  git,
  initRepo,
  reviewRuntimeInstance,
  runtimeEvent,
  submissionOutcome,
  writeCloseout,
  writeSettingsFixture,
} from "./review-independence.fixtures.ts";

// --- Original host: executor-declaration-candidates.integration.test.ts ---
describe("executor-declaration-candidates", () => {
  type SpawnedProcess = {
    exit: ((code: number | null) => void) | null;
    threadStarted: Promise<void>;
  };

  function openRuntimeStubCell(rootDir: string, repoId: string, processes: SpawnedProcess[]): Promise<RepoCell> {
    let providerSequence = 0;
    return openRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(rootDir),
      ownerId: "daemon-test",
      runtimeDaemonRoute: { userRoot: rootDir, daemonId: "daemon-test", endpoint: path.join(rootDir, "daemon.sock") },
      runtimeInstances: () => [reviewRuntimeInstance],
      prepareRuntimeLaunch: (_instanceId, request) => {
        const providerSessionId = request.providerSessionId ?? `provider-${++providerSequence}`;
        return {
          definition: {
            schema: "agent-definition-snapshot/v1",
            configVersion: 1,
            instanceId: "review-runtime",
            installationId: "review-runtime-installation",
            kindId: "codex",
            providerId: "openai",
            model: "review-model",
            reasoningEffort: "medium",
            endpointKind: "official",
            baseUrlHash: null,
            authMode: "subscription",
          },
          installation: {
            installationId: "review-runtime-installation",
            kindId: "codex",
            executablePath: "/test/review-runtime",
            version: "1.0.0",
            observedAt: "2026-08-22T00:00:00.000Z",
          },
          executablePath: "/test/review-runtime",
          args: [providerSessionId],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        };
      },
      runtimeLaunch: (prepared, persistence) => {
        const providerSessionId = prepared.args[0]!,
          threadStarted = Promise.withResolvers<void>(),
          spawned: SpawnedProcess = { exit: null, threadStarted: threadStarted.promise },
          pid = syntheticStoppedPid(processes.length);
        processes.push(spawned);
        recordStoppedFixtureContainment(persistence, pid);
        return {
          pid,
          onOutput: (listener) => {
            queueMicrotask(() => {
              listener(`${JSON.stringify({ type: "thread.started", thread_id: providerSessionId })}\n`);
              threadStarted.resolve();
            });
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            spawned.exit = listener;
          },
          terminate: () => spawned.exit?.(0),
        };
      },
    });
  }

  // The reported defect: an owner-amended recovery execution with executor=null offered only the
  // closeout-reviewer sessions dispatched onto that execution as declare-executor candidates, while
  // the iteration-0 authoring dispatch fell out of the candidate set. Following the hint would have
  // registered the reviewer as the executor — the very attribution executor declaration exists to
  // judge for reviewer independence.
  test("declare-executor traces the authoring dispatch across executions and never offers a reviewer", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-executor-candidates-")),
      processes: SpawnedProcess[] = [],
      repoId = "executor-candidates";
    let cell: RepoCell | undefined;
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir);
      const workerRoot = path.join(rootDir, ".worktrees", "implementer");
      git(rootDir, "worktree", "add", "--quiet", "--detach", workerRoot);
      cell = await openRuntimeStubCell(rootDir, repoId, processes);
      const fixtureSettings = await cell.read("repo.settings.read");
      assert.equal(fixtureSettings.settings.runtime?.allowedInstances, undefined, JSON.stringify(fixtureSettings));
      const person = { personId: "person-owner" },
        owner = withPolicyGroup(
          withPolicyGroup({ actor: { principal: person, executor: null }, source: "local" as const }, "maintainer"),
          "contributor",
        ),
        spawnOperator = withPolicyGroup(
          {
            actor: { principal: person, executor: { kind: "agent" as const, id: "spawn-operator" } },
            source: "local" as const,
          },
          "admin",
        ),
        taskId = "task-executor-candidates";
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Executor candidates", presetId: "docs-task" },
        owner,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, owner);
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
      );

      // Iteration 0: the authoring dispatch creates and holds the execution.
      const author = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-relative", path: ".worktrees/implementer" },
          prompt: "Implement the task.",
          taskId,
          dispatchKey: "author-runtime",
        },
        spawnOperator,
      );
      await runtimeEvent(
        cell,
        processes[0]!.threadStarted,
        rootDir,
        repoId,
        (event) =>
          event.type === "runtime_session_task_bound" && event.payload.runtimeSessionId === author.runtimeSessionId,
      );
      const projection = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId, rootDir }),
      });
      const authoringExecutionId = projection.read(taskId).snapshot.lease?.executionId;
      projection.close();
      assert.ok(authoringExecutionId, "the authoring dispatch must create and hold an execution");
      const authorActor = withPolicyGroup(
        {
          actor: {
            principal: person,
            executor: { kind: "agent" as const, id: `runtime-session:${author.runtimeSessionId}` },
          },
          source: "local" as const,
        },
        "admin",
      );
      writeFileSync(path.join(workerRoot, "README.md"), "# Authoring delivery\n");
      git(workerRoot, "add", "README.md");
      git(workerRoot, "commit", "--quiet", "-m", "authoring delivery");
      writeCloseout(rootDir, packagePath);
      assert.equal(
        submissionOutcome(
          await cell.run({ kind: "task-submit", taskId, executionId: authoringExecutionId }, authorActor),
        ),
        "applied",
      );
      // Positive control: the execution's own implementation dispatch is attributed at submit.
      const authored = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId, rootDir }),
      });
      try {
        assert.deepEqual(
          authored.read(taskId).snapshot.executions.find((execution) => execution.executionId === authoringExecutionId)
            ?.actor.executor,
          { kind: "agent", id: `runtime-session:${author.runtimeSessionId}` },
        );
      } finally {
        authored.close();
      }

      // The cut's reviewer dispatch binds to the authoring execution; it must never carry attribution.
      const cutReviewer = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-root" },
          taskId,
          role: "reviewer",
          dispatchKey: "cut-reviewer-1",
        },
        spawnOperator,
      );
      await runtimeEvent(
        cell,
        processes[1]!.threadStarted,
        rootDir,
        repoId,
        (event) =>
          event.type === "runtime_session_task_bound" &&
          event.payload.runtimeSessionId === cutReviewer.runtimeSessionId &&
          event.payload.executionId === authoringExecutionId,
      );
      const reviewReportDir = path.join(rootDir, "harness", packagePath, "artifacts", "reports");
      mkdirSync(reviewReportDir, { recursive: true });
      writeFileSync(path.join(reviewReportDir, "cha.md"), "# Review cha\n\nPhysical review findings.\n");
      writeFileSync(
        path.join(rootDir, "changes-requested.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "Rework the cut.",
          evidenceChecked: ["tests"],
          findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
          resolutions: [],
        }),
      );
      const cutReviewerActor = withPolicyGroup(
        withPolicyGroup(
          {
            actor: {
              principal: { personId: "person-cut-reviewer" },
              executor: { kind: "agent" as const, id: `runtime-session:${cutReviewer.runtimeSessionId}` },
            },
            source: "local" as const,
          },
          "maintainer",
        ),
        "contributor",
      );
      // The verdict itself reopens the round; denying the reviewing principal's runtime-spawn keeps
      // the automatic worker continuation from launching in this stub cell, so the recovery round
      // below starts like any other (a reviewer never needs to spawn).
      revokeTestPolicyActions("person-cut-reviewer", "executor-candidates", ["runtime-spawn"]);
      assert.equal(
        (
          await cell.run(
            {
              kind: "task-review-execution",
              taskId,
              executionId: authoringExecutionId,
              reviewId: "cha",
              fromFile: "changes-requested.json",
            },
            cutReviewerActor,
          )
        ).outcome,
        "applied",
      );
      grantTestPolicyGroups(["person-cut-reviewer"], "maintainer");
      // Issue #4922 history: the earlier execution's only implementation runtime is cancelled.
      assert.equal(
        String((await cell.cancelRuntime({ runtimeSessionId: author.runtimeSessionId }, spawnOperator)).detail),
        "cancelled",
      );
      await cell.awaitRuntimeOutcome(author.runtimeSessionId);

      // Recovery round: a bare owner execution with executor=null whose only dispatch is a reviewer.
      const recoveryExecutionId = "exec-recovery";
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: recoveryExecutionId }, owner)).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            {
              kind: "task-respond-review",
              taskId,
              executionId: recoveryExecutionId,
              jsonInput: JSON.stringify({
                responses: [
                  {
                    reviewId: "cha",
                    findingId: "fixture-finding",
                    disposition: "adopt",
                    rationale: "The recovery execution addresses the blocking fixture finding.",
                  },
                ],
              }),
            },
            owner,
          )
        ).outcome,
        "applied",
      );
      writeFileSync(path.join(workerRoot, "README.md"), "# Recovery delivery\n");
      git(workerRoot, "commit", "--quiet", "-am", "recovery delivery");
      const recoveryCommit = git(workerRoot, "rev-parse", "HEAD");
      writeCloseout(rootDir, packagePath);
      const recoverySubmit = (await cell.run(
        { kind: "task-submit", taskId, executionId: recoveryExecutionId, commitSha: recoveryCommit },
        owner,
      )) as Record<string, unknown>;
      assert.equal(submissionOutcome(recoverySubmit), "applied", JSON.stringify(recoverySubmit));
      const recovered = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId, rootDir }),
      });
      try {
        // Issue #4922: the recovery execution has no implementation dispatch of its own, so submit must
        // not borrow the earlier execution's runtime; the executor stays unset for an explicit declaration.
        assert.equal(
          recovered.read(taskId).snapshot.executions.find((execution) => execution.executionId === recoveryExecutionId)
            ?.actor.executor,
          null,
        );
      } finally {
        recovered.close();
      }
      assert.equal(
        makeTaskEventReader({ repoId, rootDir })
          .read()
          .events.some(
            (event) =>
              event.type === "execution_executor_declared" &&
              event.payload.execution.executionId === recoveryExecutionId,
          ),
        false,
        "submit must not auto-declare an executor from another execution's dispatch",
      );

      const recoveryReviewer = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-root" },
          taskId,
          role: "reviewer",
          dispatchKey: "cut-reviewer-2",
        },
        spawnOperator,
      );
      await runtimeEvent(
        cell,
        processes[2]!.threadStarted,
        rootDir,
        repoId,
        (event) =>
          event.type === "runtime_session_task_bound" &&
          event.payload.runtimeSessionId === recoveryReviewer.runtimeSessionId &&
          event.payload.executionId === recoveryExecutionId,
      );

      // The operator's explicit declaration may still replay the earlier authoring dispatch, never a reviewer.
      const declared = (await cell.run(
        {
          kind: "task-declare-executor",
          taskId,
          executionId: recoveryExecutionId,
          reason: "Restore the author omitted by the bare recovery round.",
        },
        owner,
      )) as Record<string, unknown>;
      assert.equal(declared.outcome, "applied", JSON.stringify(declared));
      const declaration = makeTaskEventReader({ repoId, rootDir }).readEvent(String(declared.opId));
      assert.equal(declaration?.type, "execution_executor_declared");
      if (declaration?.type === "execution_executor_declared") {
        assert.equal(declaration.payload.execution.executionId, recoveryExecutionId);
        assert.deepEqual(declaration.payload.execution.actor.executor, {
          kind: "agent",
          id: `runtime-session:${author.runtimeSessionId}`,
        });
        assert.equal(declaration.payload.dispatchTaskId, taskId);
      }
      const declaredProjection = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId, rootDir }),
      });
      try {
        assert.deepEqual(
          declaredProjection
            .read(taskId)
            .snapshot.executions.find((execution) => execution.executionId === recoveryExecutionId)?.actor.executor,
          { kind: "agent", id: `runtime-session:${author.runtimeSessionId}` },
        );
      } finally {
        declaredProjection.close();
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  // Negative control: with no authoring dispatch anywhere on the lineage, a reviewer session is not
  // a fallback executor — the declaration must refuse instead of registering the reviewer.
  test("declare-executor refuses when the lineage only ever hosted reviewer dispatches", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-executor-reviewer-only-")),
      processes: SpawnedProcess[] = [],
      repoId = "executor-reviewer-only";
    let cell: RepoCell | undefined;
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir);
      cell = await openRuntimeStubCell(rootDir, repoId, processes);
      const fixtureSettings = await cell.read("repo.settings.read");
      assert.equal(fixtureSettings.settings.runtime?.allowedInstances, undefined, JSON.stringify(fixtureSettings));
      const person = { personId: "person-owner" },
        owner = withPolicyGroup(
          withPolicyGroup({ actor: { principal: person, executor: null }, source: "local" as const }, "maintainer"),
          "contributor",
        ),
        spawnOperator = withPolicyGroup(
          {
            actor: { principal: person, executor: { kind: "agent" as const, id: "spawn-operator" } },
            source: "local" as const,
          },
          "admin",
        ),
        taskId = "task-reviewer-only",
        executionId = "exec-reviewer-only";
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Reviewer only", presetId: "docs-task" },
        owner,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, owner);
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
      );
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, owner)).outcome, "applied");
      await commitDelivery(cell, rootDir);
      writeCloseout(rootDir, packagePath);
      assert.equal(
        submissionOutcome(
          await cell.run(
            { kind: "task-submit", taskId, executionId, commitSha: git(rootDir, "rev-parse", "HEAD") },
            owner,
          ),
        ),
        "applied",
      );

      const reviewer = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-root" },
          taskId,
          role: "reviewer",
          dispatchKey: "reviewer-only-cut",
        },
        spawnOperator,
      );
      await runtimeEvent(
        cell,
        processes[0]!.threadStarted,
        rootDir,
        repoId,
        (event) =>
          event.type === "runtime_session_task_bound" &&
          event.payload.runtimeSessionId === reviewer.runtimeSessionId &&
          event.payload.executionId === executionId,
      );

      const refused = (await cell.run(
        {
          kind: "task-declare-executor",
          taskId,
          executionId,
          reason: "The reviewer session is the only dispatch on this lineage.",
        },
        owner,
      )) as Record<string, unknown>;
      assert.equal(refused.code, "invalid_proof", JSON.stringify(refused));
      assert.match(JSON.stringify(refused), /no authoring dispatch to replay/u);
      // A reviewer's bare session id is the same identity as its runtime-session: executor id; the
      // refusal must not be bypassable by choosing the spelling that skips the executor prefix.
      for (const alias of [
        reviewer.runtimeSessionId,
        `runtime-session:${reviewer.runtimeSessionId}`,
        `agent:runtime-session:${reviewer.runtimeSessionId}`,
      ]) {
        const aliasRefused = (await cell.run(
          {
            kind: "task-declare-executor",
            taskId,
            executionId,
            agent: alias,
            reason: "A reviewer spelling must not become the author.",
          },
          owner,
        )) as Record<string, unknown>;
        assert.equal(aliasRefused.code, "invalid_proof", `${alias}: ${JSON.stringify(aliasRefused)}`);
        assert.match(JSON.stringify(aliasRefused), /reviewer identity/u, alias);
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  // The reported defect: the owner authored the work outside the ledger (no runtime dispatch at all)
  // and submitted it with --as-owner. `ha task show` advertised `ha task declare-executor`, but that
  // command's proof requires a dispatch record, so the advertised next step could never run. The one
  // executable step for an executorless, un-reviewed cut is the independent review itself; once it is
  // recorded the missing executor no longer blocks.
  test("a dispatchless owner submission declares its external agent and doctor follows the same state", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-executor-dispatchless-")),
      repoId = "executor-dispatchless",
      taskId = "task-executor-dispatchless",
      executionId = "exec-dispatchless",
      reviewId = "dispatchless-review",
      externalAgent = "codex-gpt-6.1-sol";
    let cell: RepoCell | undefined;
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir, "strict");
      cell = await openRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(rootDir),
        ownerId: "daemon-test",
      });
      const person = { personId: "person-owner" },
        owner = withPolicyGroup(
          withPolicyGroup({ actor: { principal: person, executor: null }, source: "local" as const }, "maintainer"),
          "contributor",
        ),
        reviewer = withPolicyGroup(
          withPolicyGroup(
            {
              actor: {
                principal: { personId: "person-independent-reviewer" },
                executor: { kind: "agent" as const, id: "independent-review-agent" },
              },
              source: "local" as const,
            },
            "maintainer",
          ),
          "contributor",
        );
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Dispatchless owner delivery", presetId: "standard-task" },
        owner,
      );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, owner);
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
      );
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, owner)).outcome, "applied");
      await commitDelivery(cell, rootDir);
      writeCloseout(rootDir, packagePath);
      assert.equal(submissionOutcome(await cell.run({ kind: "task-submit", taskId, executionId }, owner)), "applied");

      const shown = (await cell.run({ kind: "task-show", taskId }, owner)) as Record<string, unknown>,
        evidence = JSON.parse(String(shown.evidence)) as {
          readonly executions: readonly {
            readonly executionId: string;
            readonly actor: { readonly executor: unknown };
          }[];
          readonly completionNext: { readonly action: string } | null;
          readonly completionBlocker: { readonly code: string } | null;
        };
      assert.equal(
        evidence.executions.find((execution) => execution.executionId === executionId)?.actor.executor,
        null,
        "the fixture must reproduce the reported dispatchless (executor=null) execution",
      );
      assert.equal(evidence.completionBlocker?.code, "executor_missing", JSON.stringify(evidence.completionBlocker));
      assert.equal(
        evidence.completionNext?.action,
        `ha task declare-executor ${taskId} --execution-id ${executionId} --agent <agent-id> ` +
          "--reason <auditable-recovery-reason>",
        "an executorless cut with no dispatch must point at the owner declaration it can actually run",
      );

      // The owner's explicit agent id and reason are the attribution record for out-of-ledger work.
      const declared = await cell.run(
        {
          kind: "task-declare-executor",
          taskId,
          executionId,
          agent: externalAgent,
          reason: "The owner ran this work outside the ledger with this agent.",
        },
        owner,
      );
      assert.equal(declared.outcome, "applied", JSON.stringify(declared));

      const attributed = (await cell.run({ kind: "task-show", taskId }, owner)) as Record<string, unknown>,
        attributedEvidence = JSON.parse(String(attributed.evidence)) as {
          readonly executions: readonly {
            readonly executionId: string;
            readonly actor: { readonly executor: unknown };
          }[];
          readonly completionBlocker: { readonly code: string } | null;
        };
      assert.deepEqual(
        attributedEvidence.executions.find((execution) => execution.executionId === executionId)?.actor.executor,
        { kind: "agent", id: externalAgent },
        "the declaration must persist the claimed agent on the execution",
      );
      assert.notEqual(attributedEvidence.completionBlocker?.code, "executor_missing");
      assert.equal(await doctorCheck(cell, owner, "executor-undeclared").then((check) => check.status), "ok");

      writeFileSync(
        path.join(rootDir, "dispatchless-review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "The independent reviewer inspected the dispatchless owner delivery.",
          evidenceChecked: ["focused regression test"],
          findings: [],
          resolutions: [],
        }),
      );
      const reviewReportDir = path.join(rootDir, "harness", packagePath, "artifacts", "reports");
      mkdirSync(reviewReportDir, { recursive: true });
      writeFileSync(
        path.join(reviewReportDir, `${reviewId}.md`),
        "# Review dispatchless-review\n\nThe independent reviewer inspected the owner delivery.\n",
      );
      const reviewed = await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId,
          fromFile: "dispatchless-review.json",
        },
        reviewer,
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));

      const after = (await cell.run({ kind: "task-show", taskId }, owner)) as Record<string, unknown>,
        afterEvidence = JSON.parse(String(after.evidence)) as {
          readonly completionBlocker: { readonly code: string } | null;
        };
      assert.notEqual(
        afterEvidence.completionBlocker?.code,
        "executor_missing",
        "recording the independent review settles the independence judgment the missing executor stood for",
      );
      assert.equal(
        (await doctorCheck(cell, owner, "executor-undeclared")).status,
        "ok",
        "doctor must not keep demanding attribution after the review already judged the cut",
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  async function doctorCheck(
    cell: RepoCell,
    actor: Parameters<RepoCell["run"]>[1],
    checkId: string,
  ): Promise<{ readonly status: string; readonly count: number }> {
    const receipt = (await cell.run({ kind: "doctor-health" }, actor)) as Record<string, unknown>,
      checks = receipt.checks as readonly { readonly id: string; readonly status: string; readonly count: number }[],
      check = checks.find((candidate) => candidate.id === checkId);
    assert.ok(check, `doctor check ${checkId} missing: ${JSON.stringify(receipt.checks)}`);
    return check;
  }

  // A parent's authoring dispatch is not proof that the parent authored the child: the child may have
  // been produced outside the ledger. An agent delegate must be able to record the child's real
  // external author without impersonating it, and the parent dispatch must not auto-attribute at submit.
  test("an agent delegate records a child's external author despite an unrelated parent dispatch", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-executor-parent-lineage-")),
      repoId = "executor-parent-lineage",
      parentTaskId = "task-parent-lineage",
      childTaskId = "task-child-lineage",
      childExecutionId = "exec-child-lineage",
      processes: SpawnedProcess[] = [];
    let cell: RepoCell | undefined;
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir, "strict");
      const workerRoot = path.join(rootDir, ".worktrees", "implementer");
      git(rootDir, "worktree", "add", "--quiet", "--detach", workerRoot);
      cell = await openRuntimeStubCell(rootDir, repoId, processes);
      const person = { personId: "person-owner" },
        owner = withPolicyGroup(
          withPolicyGroup({ actor: { principal: person, executor: null }, source: "local" as const }, "maintainer"),
          "contributor",
        ),
        spawnOperator = withPolicyGroup(
          {
            actor: { principal: person, executor: { kind: "agent" as const, id: "spawn-operator" } },
            source: "local" as const,
          },
          "admin",
        ),
        delegatingAgent = withPolicyGroup(
          withPolicyGroup(
            {
              actor: { principal: person, executor: { kind: "agent" as const, id: "delegating-agent" } },
              source: "local" as const,
            },
            "maintainer",
          ),
          "contributor",
        );

      const parent = await cell.run(
        {
          kind: "task-create",
          taskId: parentTaskId,
          title: "Parent with an authoring dispatch",
          presetId: "standard-task",
        },
        owner,
      );
      assert.equal(parent.outcome, "applied", JSON.stringify(parent));
      await waitForFixturePublication(cell, parent.opId, owner);
      const parentPackagePath = String((parent as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(rootDir, parentPackagePath, (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
      );
      const parentAuthor = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-relative", path: ".worktrees/implementer" },
          prompt: "Author the parent.",
          taskId: parentTaskId,
          dispatchKey: "parent-author",
        },
        spawnOperator,
      );
      await runtimeEvent(
        cell,
        processes[0]!.threadStarted,
        rootDir,
        repoId,
        (event) =>
          event.type === "runtime_session_task_bound" &&
          event.payload.runtimeSessionId === parentAuthor.runtimeSessionId,
      );

      const child = await cell.run(
        {
          kind: "task-create",
          taskId: childTaskId,
          title: "Child authored outside the ledger",
          presetId: "standard-task",
          parentTaskId,
        },
        owner,
      );
      assert.equal(child.outcome, "applied", JSON.stringify(child));
      await waitForFixturePublication(cell, child.opId, owner);
      const childPackagePath = String((child as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(rootDir, childPackagePath, (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: childTaskId, executionId: childExecutionId }, owner)).outcome,
        "applied",
      );
      await commitDelivery(cell, rootDir);
      writeCloseout(rootDir, childPackagePath);
      assert.equal(
        submissionOutcome(
          await cell.run({ kind: "task-submit", taskId: childTaskId, executionId: childExecutionId }, owner),
        ),
        "applied",
      );

      const shown = (await cell.run({ kind: "task-show", taskId: childTaskId }, owner)) as Record<string, unknown>,
        evidence = JSON.parse(String(shown.evidence)) as {
          readonly executions: readonly {
            readonly executionId: string;
            readonly actor: { readonly executor: unknown };
          }[];
          readonly completionNext: { readonly action: string } | null;
          readonly completionBlocker: { readonly code: string } | null;
        };
      assert.equal(
        evidence.executions.find((execution) => execution.executionId === childExecutionId)?.actor.executor,
        null,
        "submit must not auto-attribute a parent dispatch to a child execution",
      );
      assert.equal(evidence.completionBlocker?.code, "executor_missing", JSON.stringify(evidence.completionBlocker));
      assert.equal(
        evidence.completionNext?.action,
        `ha task declare-executor ${childTaskId} --execution-id ${childExecutionId} --agent <agent-id> ` +
          "--reason <auditable-recovery-reason>",
        "an execution with no exact dispatch must offer the external declaration, not a parent candidate",
      );

      const declared = await cell.run(
        {
          kind: "task-declare-executor",
          taskId: childTaskId,
          executionId: childExecutionId,
          agent: "external-owner-agent",
          reason: "The owner ran this child outside the ledger with this agent.",
        },
        delegatingAgent,
      );
      assert.equal(declared.outcome, "applied", JSON.stringify(declared));
      const event = makeTaskEventReader({ repoId, rootDir }).readEvent(String(declared.opId));
      assert.equal(event?.type, "execution_executor_declared");
      if (event?.type === "execution_executor_declared") {
        assert.deepEqual(event.actor, delegatingAgent.actor, "the event records who declared");
        assert.deepEqual(event.payload.execution.actor.executor, { kind: "agent", id: "external-owner-agent" });
        assert.equal(event.payload.dispatchTaskId, undefined, "an external declaration has no dispatch to replay");
      }
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});
// --- Consolidated from claude-command-interception.integration.test.ts ---
describe("claude-command-interception", () => {
  const cli = (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((dir) => path.join(dir, process.platform === "win32" ? "claude.exe" : "claude"))
      .find(existsSync),
    version = cli ? spawnSync(cli, ["--version"], { encoding: "utf8" }).stdout.trim() : "";

  function claudeScenario(approved: boolean) {
    return async (t: TestContext) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-claude-interception-")),
        cwd = path.join(root, "repo"),
        bridge = path.join(cwd, "bridge.cjs"),
        bridgePrefix = `"${process.execPath}" "${bridge}"`,
        allowedCommand = approved
          ? `${bridgePrefix} task-create '${JSON.stringify({ title: "bounded fixture ".repeat(128) })}' --instance-snapshot '{"id":"fixture"}'`
          : "printf allowed > allowed.txt",
        deniedCommand = approved ? `${bridgePrefix} unapproved` : "printf denied > denied.txt",
        permissionMode = approved ? ("workspace-write" as const) : ("bypass" as const),
        outputs: { content: string; is_error?: boolean }[] = [],
        model = createServer(async (request, response) => {
          let raw = "";
          for await (const chunk of request) raw += chunk;
          if (request.url?.includes("count_tokens")) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ input_tokens: 10 }));
            return;
          }
          const body = JSON.parse(raw) as {
            stream?: boolean;
            messages?: { content: { type: string; content: string; is_error?: boolean }[] | string }[];
          };
          for (const message of body.messages ?? [])
            if (Array.isArray(message.content))
              for (const block of message.content) if (block.type === "tool_result") outputs.push(block);
          const content = outputs.length
              ? [{ type: "text", text: "fixture complete" }]
              : [
                  { type: "tool_use", id: "tool_denied", name: "Bash", input: { command: deniedCommand } },
                  {
                    type: "tool_use",
                    id: "tool_allowed",
                    name: "Bash",
                    input: { command: allowedCommand },
                  },
                ],
            message = {
              id: "msg_fixture",
              type: "message",
              role: "assistant",
              model: "claude-fable-5",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            };
          if (!body.stream) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              JSON.stringify({ ...message, content, stop_reason: outputs.length ? "end_turn" : "tool_use" }),
            );
            return;
          }
          response.writeHead(200, { "content-type": "text/event-stream" });
          const send = (event: { type: string; [key: string]: unknown }) =>
            response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          send({ type: "message_start", message });
          content.forEach((block, index) => {
            send({
              type: "content_block_start",
              index,
              content_block: block.type === "tool_use" ? { ...block, input: {} } : { type: "text", text: "" },
            });
            send({
              type: "content_block_delta",
              index,
              delta:
                block.type === "tool_use"
                  ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
                  : { type: "text_delta", text: block.text },
            });
            send({ type: "content_block_stop", index });
          });
          send({
            type: "message_delta",
            delta: { stop_reason: outputs.length ? "end_turn" : "tool_use", stop_sequence: null },
            usage: { output_tokens: 1 },
          });
          send({ type: "message_stop" });
          response.end();
        });
      mkdirSync(cwd);
      if (approved)
        writeFileSync(
          bridge,
          'const fs = require("node:fs"); fs.writeFileSync(process.argv[2] === "task-create" ? "allowed.txt" : "denied.txt", "allowed");',
        );
      await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
      t.after(async () => {
        model.closeAllConnections();
        await new Promise<void>((resolve, reject) => model.close((error) => (error ? reject(error) : resolve())));
      });
      const address = model.address();
      assert.ok(address && typeof address !== "string");
      const installation = {
          installationId: "claude-fixture",
          kindId: "claude" as const,
          executablePath: realpathSync(cli!),
          version,
          observedAt: new Date().toISOString(),
        },
        store = openRuntimeInstanceStore({
          userRoot: path.join(root, "state"),
          discover: () => [installation],
          resolveCredential: () => "fixture-key",
        });
      store.create({
        schemaVersion: 2,
        instanceId: "claude-fixture",
        name: "Claude Fixture",
        kindId: "claude",
        installationId: installation.installationId,
        providerId: "anthropic",
        models: ["claude-fable-5"],
        defaultModel: "claude-fable-5",
        enabled: true,
        permissionMode,
        isolationState: "enforced",
        claude: { baseUrl: `http://127.0.0.1:${address.port}` },
        auth: { mode: "api-key", credentialRef: "credential:v1:claude-fixture" },
      });
      const rules = approved
          ? [
              { id: "reviewed-bridge", approvedCommand: allowedCommand },
              { id: "no-denied-file", pattern: " unapproved(?: |$)" },
            ]
          : readSettingsFacet(
              "settings:\n  runtime:\n    commandInterceptions:\n      - id: no-denied-file\n        pattern: 'denied\\.txt'\n",
            ).runtime.commandInterceptions,
        prepared = await store.prepareLaunch("claude-fixture", {
          cwd,
          prompt: "Execute the two fixture commands.",
          commandInterceptions: rules,
        }),
        dispatchId = "dispatch_123456789012345678901234",
        stream = openDispatchStream(root, {
          dispatchId,
          taskId: null,
          executionId: null,
          runtimeSessionId: "runtime_123456789012345678901234",
          instanceId: "claude-fixture",
          startedAt: new Date().toISOString(),
          dispatchOpId: "fixture",
          kindId: "claude",
          permissionMode,
          binding: { actor: { principal: { personId: "fixture" }, executor: null }, source: "local" },
          cwd,
          prompt: prepared.prompt,
          model: "claude-fable-5",
          reasoningEffort: null,
          fast: false,
          stallTimeoutMs: 60_000,
        }),
        worker = launchNative(
          {
            ...prepared,
            env: {
              ...prepared.env,
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
              DISABLE_TELEMETRY: "1",
              DISABLE_ERROR_REPORTING: "1",
            },
          },
          { rootDir: root, dispatchId },
        );
      t.after(async () => {
        await worker.terminateTree?.();
        worker.release?.();
        removeTempRepository(root);
      });
      assert.ok(stream.ref);
      let stdout = "",
        stderr = "";
      worker.onOutput((chunk) => {
        stdout += chunk;
      });
      worker.onErrorOutput((chunk) => {
        stderr += chunk;
      });
      const code = await new Promise<number | null>((resolve) => worker.onExit(resolve));
      t.diagnostic(JSON.stringify({ version, code, outputs }));
      assert.equal(
        code,
        0,
        stderr +
          stdout
            .split("\n")
            .filter((line) => !line.includes('"subtype":"init"'))
            .join("\n"),
      );
      assert.equal(existsSync(path.join(cwd, "denied.txt")), false, "matching command must never execute");
      assert.equal(readFileSync(path.join(cwd, "allowed.txt"), "utf8"), "allowed");
      assert.ok(
        outputs.some((output) => output.is_error && JSON.stringify(output.content).includes("no-denied-file")),
        JSON.stringify(outputs),
      );
    };
  }

  for (const approved of [false, true])
    test(
      approved
        ? "real Claude workspace-write admits a reviewed bridge and denies a same-prefix unapproved command"
        : "real Claude launched through the runtime store and worker host refuses declared commands and executes others",
      {
        timeout: 90_000,
        skip: !cli
          ? "requires installed Claude Code CLI"
          : approved && !["darwin", "linux"].includes(process.platform)
            ? "requires Claude native Bash sandbox on macOS/Linux"
            : false,
      },
      claudeScenario(approved),
    );
});
// --- Consolidated from codex-callback-sandbox.integration.test.ts ---
describe("codex-callback-sandbox", () => {
  // The model is deterministic; the Codex executable, tool sandbox, relay, CLI, daemon,
  // execution credential and Writer are real. No provider account or host auth is used.
  const codex = spawnSync("codex", ["--version"], { encoding: "utf8" });
  test(
    "real Codex fresh and resume artifact workers show and submit through the exact callback socket",
    {
      timeout: 180_000,
      skip:
        process.platform !== "darwin"
          ? "requires macOS Seatbelt sandbox enforcement"
          : codex.status !== 0
            ? "requires installed Codex CLI with named permission profiles"
            : false,
    },
    async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-codex-relay-")),
        root = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        repoId = "codex-relay",
        taskId = "task-sandbox",
        executionId = "execution-sandbox",
        realm = await serveKeycloak(),
        outputs = new Map<string, string>();
      let stop = async (): Promise<void> => {};
      const model = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        const parsed = JSON.parse(body) as { input: { type: string; call_id?: string; output?: string }[] },
          phase = body.lastIndexOf("RELAY_SUBMIT") > body.lastIndexOf("RELAY_SHOW") ? "submit" : "show",
          callId = `call_${phase}`,
          output = parsed.input.find((item) => item.type === "function_call_output" && item.call_id === callId);
        t.diagnostic(
          JSON.stringify({ request: request.url, phase, inputTypes: parsed.input.map((item) => item.type), output }),
        );
        if (output) outputs.set(phase, String(output.output));
        const item = output
          ? {
              type: "message",
              id: `message_${phase}`,
              role: "assistant",
              content: [{ type: "output_text", text: `RELAY_${phase}_DONE` }],
            }
          : {
              type: "function_call",
              call_id: callId,
              name: "exec_command",
              arguments: JSON.stringify({ cmd: command(phase), max_output_tokens: 6000, yield_time_ms: 30000 }),
            };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of [
          { type: "response.created", response: { id: `response_${phase}` } },
          { type: "response.output_item.done", item },
          {
            type: "response.completed",
            response: { id: `response_${phase}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
          },
        ])
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        response.end();
      });
      t.after(async () => {
        await stop();
        await new Promise<void>((resolve, reject) => model.close((error) => (error ? reject(error) : resolve())));
        await realm.close();
        removeTempRepository(parent);
      });
      await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
      const address = model.address();
      assert.ok(address && typeof address !== "string");
      initIngressRepo(root, process.getuid?.() ?? 0);
      execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
      realm.bind(userRoot);
      realm.keycloak.account("owner");
      realm.keycloak.permit("owner", repoId, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"));
      signInAt(userRoot, "owner");
      registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
      const executablePath = writeProviderExecutable(
        path.join(parent, "codex.mjs"),
        `
      import { spawn } from "node:child_process";
      import { appendFileSync, writeFileSync } from "node:fs";
      if (process.argv[2] === "login" && process.argv[3] === "status") process.exit(0);
      const args = process.argv.slice(2), phase = args.includes("resume") ? "resume" : "fresh";
      const log = ${JSON.stringify(parent)} + "/" + phase + ".log";
      writeFileSync(log, JSON.stringify({args, cwd: process.cwd(), home: process.env.CODEX_HOME}) + "\\n");
      const child = spawn("codex", [...args, "--skip-git-repo-check"], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
      process.stdin.pipe(child.stdin);
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; appendFileSync(log, chunk); process.stdout.write(chunk); });
      child.stderr.on("data", chunk => { stderr += chunk; appendFileSync(log, chunk); process.stderr.write(chunk); });
      child.on("close", code => {
        writeFileSync(${JSON.stringify(parent)} + "/" + phase + ".json", JSON.stringify({args, cwd: process.cwd(), home: process.env.CODEX_HOME, code, stdout, stderr}));
        process.exitCode = code;
      });
    `,
      );
      const daemon = await startDaemon({
        daemonId: "codex-relay-test",
        userRoot,
        buildSupersessionEnabled: false,
        runtimeDiscover: () => [
          {
            installationId: "codex-fixture",
            kindId: "codex",
            executablePath,
            version: codex.stdout.trim().replace("codex-cli ", ""),
            observedAt: new Date().toISOString(),
          },
        ],
      });
      assert.ok("stop" in daemon);
      stop = daemon.stop;
      const rpc = (method: string, params: JsonObject) =>
          requestDaemonJsonRpcAt(daemon.endpoint, method, params, 1000, 30_000),
        run = (action: JsonObject) => {
          const method = commandDescriptorForAction(String(action.kind)).method,
            { kind: _kind, ...payload } = action;
          return rpc(method, {
            repo: { repoId },
            payload: ["repo.task.run", "repo.task.read", "repo.trace.read"].includes(method) ? { action } : payload,
          });
        };
      const instance = await rpc("daemon.runtimeInstance.create", {
        payload: {
          instanceId: "codex-sandbox",
          name: "Real Codex sandbox",
          kindId: "codex",
          installationId: "codex-fixture",
          providerId: "fixture",
          models: ["gpt-5.4"],
          permissionMode: "workspace-write",
          isolationState: "enforced",
          authMode: "subscription",
          codex: { baseUrl: `http://127.0.0.1:${address.port}/v1`, wireApi: "responses" },
        },
      });
      assert.equal(instance.ok, true, JSON.stringify(instance));
      const settings = await run({ kind: "settings-read" });
      const updated = await run({
        kind: "settings-update",
        runtimeAllowedInstances: ["codex-sandbox"],
        expectedVersion: settings.entityRevision,
      });
      assert.equal(updated.outcome, "applied", JSON.stringify(updated));
      await createRealizedTaskPlanFixture(
        root,
        async () => {
          const created = await run({
            kind: "task-create",
            taskId,
            title: "Codex artifact sandbox",
            presetId: "docs-task",
          });
          await run({
            kind: "receipt-show",
            opId: created.opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 5000,
          });
          return created;
        },
        (planPath: string) => run({ kind: "doc-submit", paths: [planPath] }),
        "Codex artifact sandbox",
      );
      const started = await run({ kind: "task-start", taskId, executionId });
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const projection = makeTaskProjection({
          rootDir: root,
          eventStore: makeTaskEventReader({ rootDir: root, repoId }),
        }),
        packagePath = projection.read(taskId).packagePath!;
      projection.close();
      const packageRoot = path.join(root, "harness", packagePath);

      function command(phase: string): string {
        const code = `
        const {spawnSync}=require('node:child_process'), fs=require('node:fs');
        console.log('WORKER_CWD',process.cwd());
        const git=spawnSync('git',['add','closeout.md'],{encoding:'utf8'});
        console.log('GIT_METADATA',git.status,git.stderr.trim());
        ${phase === "submit" ? `fs.writeFileSync('closeout.md',${JSON.stringify("# Closeout\n\n## Summary\n\nSubmitted from real Codex sandbox.\n\n## Verification\n\nFresh show and resumed submit use the exact relay.\n\n## Residual Risk\n\nThe model response is a local fixture.\n\n## Same Mechanism Elsewhere\n\nFresh and resume share the launch builder.\n")});` : ""}
        const result=spawnSync(${JSON.stringify(process.execPath)},[${JSON.stringify(cli)},'--root',${JSON.stringify(root)},'--json','task',${JSON.stringify(phase === "submit" ? "submit" : "show")},${JSON.stringify(taskId)},${phase === "submit" ? `'--execution-id',${JSON.stringify(executionId)}` : ""}],{encoding:'utf8',env:process.env});
        console.log('CLI_RESULT',result.status,result.stdout,result.stderr);
        process.exitCode=result.status;
      `;
        return `${shellQuote(process.execPath)} -e ${shellQuote(code)}`;
      }
      const spawnWorker = async (phase: "show" | "submit", providerSessionId?: string) => {
        const spawned = await rpc("repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: "codex-sandbox",
            cwd: { scope: "repo-root" },
            taskId,
            prompt: `RELAY_${phase.toUpperCase()}`,
            dispatchKey: `sandbox-${phase}`,
            ...(providerSessionId ? { providerSessionId } : {}),
          },
        });
        assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
        const result = await waitForFile(path.join(parent, phase === "show" ? "fresh.json" : "resume.json"));
        t.diagnostic(JSON.stringify({ phase, ...result }));
        assert.equal(result.code, 0, JSON.stringify(result));
        assert.equal(result.cwd, packageRoot, "artifact dispatch must not get a worktree");
        assert.ok(result.args.includes('default_permissions="harness-callback-relay"'));
        assert.ok(result.args.includes("features.network_proxy=true"));
        const output = outputs.get(phase);
        assert.ok(output, "Codex must return the real exec_command tool output to the fixture model");
        assert.match(output, /CLI_RESULT 0/u);
        assert.match(output, /GIT_METADATA [1-9].*(?:Operation not permitted|Permission denied)/u);
        assert.match(output, /"outcome":\s*"applied"/u);
        return result;
      };
      const fresh = await spawnWorker("show"),
        events = fresh.stdout
          .trim()
          .split("\n")
          .map((line: string) => JSON.parse(line)),
        thread = events.find((event: { type: string }) => event.type === "thread.started").thread_id;
      assert.ok(thread);
      const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
      const resumed = await spawnWorker("submit", thread);
      assert.ok(resumed.args.includes(thread));
      assert.equal(resumed.home, fresh.home, "resume uses the same isolated Codex session store");
      const committed = execFileSync("git", ["show", `HEAD:harness/${packagePath}/closeout.md`], {
        cwd: root,
        encoding: "utf8",
      });
      assert.match(committed, /Submitted from real Codex sandbox/u);
      assert.notEqual(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), headBefore);
      t.diagnostic(`Codex ${codex.stdout.trim()}; fresh show and resumed submit succeeded; daemon committed closeout`);
    },
  );

  test(
    "real Codex linked worktree workers git-add and commit across legacy and relay fresh/resume without touching parent worktree",
    {
      timeout: 180_000,
      skip:
        process.platform !== "darwin"
          ? "requires macOS Seatbelt sandbox enforcement"
          : codex.status !== 0
            ? "requires installed Codex CLI with named permission profiles"
            : false,
    },
    async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-codex-wt-sandbox-")),
        relayDir = mkdtempSync(path.join("/tmp", "ha-wt-relay-")),
        repo = path.join(parent, "repo"),
        wt = path.join(repo, ".worktrees", "wt"),
        userRoot = path.join(parent, "user"),
        relaySocketPath = path.join(relayDir, "r.sock"),
        outputs = new Map<string, string>();
      const relayServer = createNetServer();
      await new Promise<void>((resolve) => relayServer.listen(relaySocketPath, resolve));
      const model = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        const parsed = JSON.parse(body) as { input: { type: string; call_id?: string; output?: string }[] },
          markerMatch = /WT_PHASE:([A-Z_]+)/gu,
          matches = [...body.matchAll(markerMatch)],
          phase = (matches.at(-1)?.[1] ?? "LEGACY_FRESH").toLowerCase(),
          callId = `call_${phase}`,
          output = parsed.input.find((item) => item.type === "function_call_output" && item.call_id === callId);
        if (output) outputs.set(phase, String(output.output));
        const item = output
          ? {
              type: "message",
              id: `message_${phase}`,
              role: "assistant",
              content: [{ type: "output_text", text: `WT_${phase}_DONE` }],
            }
          : {
              type: "function_call",
              call_id: callId,
              name: "exec_command",
              arguments: JSON.stringify({
                cmd: `${shellQuote(process.execPath)} -e ${shellQuote(`
                const { spawnSync } = require("node:child_process"), fs = require("node:fs"), path = require("node:path");
                const file = ${JSON.stringify(`${phase}.txt`)};
                fs.writeFileSync(file, ${JSON.stringify(`${phase}\n`)});
                const add = spawnSync("git", ["add", file], { encoding: "utf8" });
                const commit = spawnSync("git", ["-c", "user.email=t@t.com", "-c", "user.name=t", "commit", "-m", ${JSON.stringify(phase)}], { encoding: "utf8" });
                let escapeError = "unexpected_success";
                try {
                  fs.writeFileSync(path.join(${JSON.stringify(repo)}, ${JSON.stringify(`escape-${phase}.txt`)}), "nope");
                } catch (err) {
                  escapeError = err && err.code ? err.code : String(err);
                }
                console.log("WT_GIT", add.status, commit.status, "ESCAPE", escapeError);
                if (add.status !== 0 || commit.status !== 0) {
                  console.error(add.stderr, commit.stderr);
                  process.exitCode = 1;
                }
              `)}`,
                max_output_tokens: 4000,
                yield_time_ms: 30000,
              }),
            };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of [
          { type: "response.created", response: { id: `response_${phase}` } },
          { type: "response.output_item.done", item },
          {
            type: "response.completed",
            response: { id: `response_${phase}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
          },
        ])
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        response.end();
      });
      t.after(async () => {
        await new Promise<void>((resolve) => relayServer.close(() => resolve()));
        await new Promise<void>((resolve, reject) => model.close((error) => (error ? reject(error) : resolve())));
        removeTempRepository(relayDir);
        removeTempRepository(parent);
      });
      await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
      const address = model.address();
      assert.ok(address && typeof address !== "string");

      initIngressRepo(repo, process.getuid?.() ?? 0);
      execFileSync("git", ["-C", repo, "worktree", "add", "-b", "wt-sandbox", wt]);

      const store = openRuntimeInstanceStore({
        userRoot,
        discover: () => [
          {
            installationId: "codex-wt-fixture",
            kindId: "codex",
            executablePath: "codex",
            version: codex.stdout.trim().replace("codex-cli ", ""),
            observedAt: new Date().toISOString(),
          },
        ],
        resolveCredential: () => "fixture-token",
      });
      store.create({
        schemaVersion: 2,
        instanceId: "codex-wt-sandbox",
        name: "Codex Worktree Sandbox",
        kindId: "codex",
        installationId: "codex-wt-fixture",
        providerId: "fixture",
        models: ["gpt-5.4"],
        defaultModel: "gpt-5.4",
        enabled: true,
        isolationState: "enforced",
        permissionMode: "workspace-write",
        codex: { baseUrl: `http://127.0.0.1:${address.port}/v1`, wireApi: "responses" },
        auth: { mode: "api-key", credentialRef: "credential:v1:codex-wt-sandbox" },
      });

      const runCodex = (args: readonly string[], env: NodeJS.ProcessEnv, prompt: string) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn("codex", [...args, "--skip-git-repo-check"], {
            cwd: wt,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "",
            stderr = "";
          child.stdout.on("data", (chunk) => {
            stdout += chunk;
          });
          child.stderr.on("data", (chunk) => {
            stderr += chunk;
          });
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout, stderr }));
          child.stdin.end(prompt);
        });

      const extractThreadId = (stdout: string): string => {
        const started = stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type?: string; thread_id?: string })
          .find((event) => event.type === "thread.started");
        assert.ok(started?.thread_id, `missing thread.started in ${stdout}`);
        return started.thread_id;
      };

      const legacyFreshLaunch = await store.prepareLaunch("codex-wt-sandbox", {
          cwd: wt,
          repoRoot: repo,
          prompt: "WT_PHASE:LEGACY_FRESH",
        }),
        legacyFreshRun = await runCodex(legacyFreshLaunch.args, legacyFreshLaunch.env, legacyFreshLaunch.prompt);
      assert.equal(legacyFreshRun.code, 0, legacyFreshRun.stderr);
      const legacyThread = extractThreadId(legacyFreshRun.stdout);

      const legacySteer = runtimeSteering.codex;
      assert.ok(legacySteer && legacySteer.strategy === "interrupt-resume");
      const legacyResumedArgs = legacySteer.resumeArgs(legacyFreshLaunch.args, legacyThread);
      assert.ok(legacyResumedArgs, "steer.resumeArgs must accept legacy writable_roots launch");
      const legacyResumeRun = await runCodex(legacyResumedArgs, legacyFreshLaunch.env, "WT_PHASE:LEGACY_RESUME");
      assert.equal(legacyResumeRun.code, 0, legacyResumeRun.stderr);

      const relayFreshLaunch = await store.prepareLaunch("codex-wt-sandbox", {
          cwd: wt,
          repoRoot: repo,
          prompt: "WT_PHASE:RELAY_FRESH",
          callbackRelayPath: relaySocketPath,
        }),
        relayFreshRun = await runCodex(relayFreshLaunch.args, relayFreshLaunch.env, relayFreshLaunch.prompt);
      assert.equal(relayFreshRun.code, 0, relayFreshRun.stderr);
      const relayThread = extractThreadId(relayFreshRun.stdout);

      const relayResumeLaunch = await store.prepareLaunch("codex-wt-sandbox", {
          cwd: wt,
          repoRoot: repo,
          prompt: "WT_PHASE:RELAY_RESUME",
          providerSessionId: relayThread,
          callbackRelayPath: relaySocketPath,
        }),
        relayResumeRun = await runCodex(relayResumeLaunch.args, relayResumeLaunch.env, relayResumeLaunch.prompt);
      assert.equal(relayResumeRun.code, 0, relayResumeRun.stderr);

      for (const phase of ["legacy_fresh", "legacy_resume", "relay_fresh", "relay_resume"]) {
        const output = outputs.get(phase);
        assert.ok(output, `missing tool output for ${phase}`);
        assert.match(output, /WT_GIT 0 0 ESCAPE (?:EPERM|EACCES)/u, `${phase}: ${output}`);
        assert.equal(existsSync(path.join(repo, `escape-${phase}.txt`)), false);
        assert.equal(existsSync(path.join(wt, `${phase}.txt`)), true);
      }
      const log = execFileSync("git", ["-C", wt, "log", "-n", "4", "--pretty=%s"], { encoding: "utf8" });
      for (const phase of ["legacy_fresh", "legacy_resume", "relay_fresh", "relay_resume"])
        assert.match(log, new RegExp(`^${phase}$`, "mu"));
    },
  );

  function shellQuote(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
  }

  interface LaunchResult {
    args: string[];
    cwd: string;
    home: string;
    code: number;
    stdout: string;
    stderr: string;
  }

  function waitForFile(file: string): Promise<LaunchResult> {
    let watcher: ReturnType<typeof watch> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
    const completion = new Promise<LaunchResult>((resolve, reject) => {
      watcher = watch(path.dirname(file), check);
      deadline = setTimeout(() => reject(new Error(`Codex did not exit: ${file}`)), 75_000);
      function check(): void {
        if (!existsSync(file)) return;
        resolve(JSON.parse(readFileSync(file, "utf8")) as LaunchResult);
      }
      check();
    });
    return completion
      .catch((error) => {
        const log = file.replace(/\.json$/u, ".log");
        throw new Error(
          `Codex did not exit: ${file}\n${existsSync(log) ? readFileSync(log, "utf8") : "No launch log"}`,
          {
            cause: error,
          },
        );
      })
      .finally(() => {
        watcher?.close();
        if (deadline) clearTimeout(deadline);
      });
  }
});
// --- Consolidated from contained-path.integration.test.ts ---
describe("contained-path", () => {
  const symlinkTests = { skip: process.platform === "win32" ? "requires POSIX file-symbolic-link semantics" : false };

  test("contained paths canonicalize valid paths and reject symlink escapes", symlinkTests, () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-contained-path-")),
      root = path.join(parent, "repo"),
      outside = path.join(parent, "outside"),
      inside = path.join(root, "inside");
    try {
      mkdirSync(root);
      mkdirSync(outside);
      mkdirSync(inside);
      mkdirSync(path.join(outside, "nested"));
      symlinkSync(outside, path.join(root, "link"), "dir");
      assert.equal(resolveContainedPath(root, "inside"), realpathSync.native(inside));
      assert.equal(resolveContainedPath(root, "."), realpathSync.native(root));
      assert.equal(resolveContainedPath(root, "link"), null);
      assert.equal(resolveContainedPath(root, "link/nested"), null);
    } finally {
      removeTempRepository(parent);
    }
  });

  test("runtime cwd rejects symlink escapes", symlinkTests, () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-cwd-")),
      root = path.join(parent, "repo"),
      outside = path.join(parent, "outside");
    try {
      mkdirSync(root);
      mkdirSync(outside);
      mkdirSync(path.join(outside, "nested"));
      symlinkSync(outside, path.join(root, "link"), "dir");
      for (const requestedPath of ["link", "link/nested"]) {
        assert.throws(
          () => resolveRuntimeCwd(root, { scope: "repo-relative", path: requestedPath }),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_runtime_cwd",
        );
      }
    } finally {
      removeTempRepository(parent);
    }
  });

  test("runtime cwd reports a missing directory separately from a containment escape", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-cwd-missing-"));
    try {
      assert.throws(
        () => resolveRuntimeCwd(root, { scope: "repo-relative", path: "missing" }),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "invalid_runtime_cwd" &&
          error.message === "Runtime cwd directory does not exist.",
      );
    } finally {
      removeTempRepository(root);
    }
  });

  test("terminal cwd rejects symlink escapes before spawning", symlinkTests, async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-terminal-cwd-")),
      root = path.join(parent, "repo"),
      outside = path.join(parent, "outside");
    try {
      mkdirSync(root);
      mkdirSync(outside);
      mkdirSync(path.join(outside, "nested"));
      symlinkSync(outside, path.join(root, "link"), "dir");
      let launches = 0;
      const host = openTerminalHost({
        repoId: "contained-path-terminal",
        rootDir: root,
        daemonGeneration: 1,
        spawnPty: (() => {
          launches += 1;
          return fakePty();
        }) as never,
      });
      try {
        for (const requestedPath of ["link", "link/nested"]) {
          assert.throws(
            () =>
              host.spawn({
                idempotencyKey: `escape-${requestedPath.replaceAll("/", "-")}`,
                backend: "direct-pty",
                cwd: { scope: "repo-relative", path: requestedPath },
                shellProfileId: "default",
                name: "Escape",
              }),
            (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_cwd",
          );
        }
        assert.equal(launches, 0);
      } finally {
        await host.close();
      }
    } finally {
      removeTempRepository(parent);
    }
  });

  test("terminal session restore rejects a symlink escape", symlinkTests, () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-terminal-restore-cwd-")),
      root = path.join(parent, "repo"),
      outside = path.join(parent, "outside"),
      registry = path.join(root, ".harness", "generated", "terminal-sessions.json");
    try {
      mkdirSync(root);
      mkdirSync(outside);
      symlinkSync(outside, path.join(root, "link"), "dir");
      mkdirSync(path.dirname(registry), { recursive: true });
      writeFileSync(
        registry,
        `${JSON.stringify({
          schema: "terminal-session-registry/v1",
          sessions: [
            {
              sessionId: "terminal-escape",
              idempotencyKey: "escape",
              name: "Escape",
              cwd: "link",
              shellProfile: "bash",
              tmuxNamespace: "escape",
              createdAt: "2026-08-25T00:00:00.000Z",
              lastActivityAt: "2026-08-25T00:00:00.000Z",
            },
          ],
        })}\n`,
      );
      assert.throws(
        () =>
          openTerminalHost({
            repoId: "contained-path-restore",
            rootDir: root,
            daemonGeneration: 1,
            registryFilePath: registry,
            tmux: fakeTmuxController(),
          }),
        /invalid terminal session registry cwd/u,
      );
    } finally {
      removeTempRepository(parent);
    }
  });

  function fakePty(): Record<string, unknown> {
    return {
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      write: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
    };
  }

  function fakeTmuxController(): TmuxController {
    return {
      probe: () => ({ available: true, executable: "/test/tmux", version: "tmux test" }),
      hasSession: () => true,
      killSession: () => undefined,
    };
  }
});
