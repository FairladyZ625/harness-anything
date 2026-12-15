// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { sha256Bytes } from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createRealizedTaskPlanFixture, realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { localUserDaemonEndpoint } from "../src/daemon-host/client/local-daemon-target.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { seedBuiltinSchedules } from "../src/daemon-host/schedule-builtin-executor.ts";
import { createUnixSocketTransportServer } from "../src/daemon-host/transport/unix-socket.ts";
import {
  definition,
  initIngressRepo,
  installation,
  rpc,
  spawnCli,
  writeProviderStub,
} from "./fixtures/runtime-ingress.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { policyTestDeviceToken, signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  registerBootstrappedDaemonRepo as registerDaemonRepo,
  registerFixtureRuntimeInstance,
} from "./repo-settings.fixture.ts";

test("daemon ingress preserves executor-scoped task-bound runtime execution", async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-spawn-ingress-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    workerRoot = path.join(root, ".worktrees", "worker"),
    executablePath = writeProviderExecutable(path.join(parent, "codex-stub.mjs"), "process.exit(0);\n"),
    repoId = "runtime-spawn-ingress",
    uid = process.getuid?.() ?? 0;
  initIngressRepo(root, uid);
  signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
  writeFileSync(path.join(root, "delivery.ts"), "export const delivered = true;\n");
  execFileSync("git", ["add", "delivery.ts"], { cwd: root });
  execFileSync("git", ["commit", "-qm", "test: runtime delivery"], { cwd: root });
  const deliveryCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  execFileSync("git", ["worktree", "add", "--detach", workerRoot, deliveryCommit], { cwd: root });
  const originalPath = process.env.PATH;
  writeProviderExecutable(
    path.join(parent, "gh"),
    'if (process.argv[2] === "api") console.log(JSON.stringify({workflow_runs: []})); else if (process.argv[2] === "run" && process.argv[3] === "list") console.log("[]"); else process.exit(1);\n',
  );
  process.env.PATH = `${parent}${path.delimiter}${originalPath ?? ""}`;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  registerDaemonRepo({
    canonicalRoot: root,
    repoId,
    userRoot,
    createConvenienceLinks: false,
  });
  mkdirSync(path.join(workerRoot, "packages", "cli", "src"), {
    recursive: true,
  });
  writeFileSync(path.join(workerRoot, "packages", "cli", "src", "index.ts"), "export {};\n");
  const auth = {
    transportKind: "unix-socket",
    unixSocketOwnerBoundary: {
      ownerUid: uid,
      source: "unix-socket-filesystem-owner-boundary",
    },
  } as const;
  const ingressDefinition = {
      ...definition,
      authMode: "subscription" as const,
    },
    ingressInstallation = { ...installation, executablePath },
    claudeInstallation = {
      ...ingressInstallation,
      installationId: "installation-claude",
      kindId: "claude" as const,
      // The shared witness is Codex-shaped; Claude's launch contract declares its own floor.
      version: "2.1.305 (Claude Code)",
    };
  let launchCount = 0,
    launchedPrompt = "",
    launchedCwd = "",
    launchedPermissionMode: string | undefined;
  const host = await openDaemonHost({
    daemonId: "runtime-spawn-ingress",
    userRoot,
    runtimeDiscover: () => [ingressInstallation, claudeInstallation],
    runtimeLaunch: (request, persistence) => {
      launchCount += 1;
      launchedPrompt = request.prompt;
      launchedCwd = request.cwd;
      launchedPermissionMode = request.permissionMode;
      const pid = syntheticStoppedPid(launchCount);
      recordStoppedFixtureContainment(persistence, pid);
      return {
        pid,
        onOutput: (listener) => {
          queueMicrotask(() =>
            listener(`${JSON.stringify({ type: "thread.started", thread_id: "provider-task-session" })}\n`),
          );
        },
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
      };
    },
  });
  await host.attachmentsSettled();
  const createReadyTask = async (taskId: string, title: string, appendix = ""): Promise<void> => {
    await createRealizedTaskPlanFixture(
      root,
      async () => {
        const created = await host.run(repoId, { kind: "task-create", taskId, title }, auth);
        const publication = await host.run(
          repoId,
          { kind: "receipt-show", opId: created.opId, waitFor: ["git_verified", "worktree_visible"], timeoutMs: 5000 },
          auth,
        );
        assert.equal(publication.wait?.state, "satisfied", JSON.stringify(publication));
        return created;
      },
      (planPath) => host.run(repoId, { kind: "doc-submit", paths: [planPath] }, auth),
      title,
      appendix,
    );
  };
  const writeCloseout = async (taskId: string, summary: string): Promise<string> => {
    await host.settleMaterialization(repoId, "closeout git commit");
    const projection = makeTaskProjection({
      rootDir: root,
      eventStore: makeTaskEventReader({ repoId, rootDir: root }),
    });
    const closeoutPath = `${projection.read(taskId).packagePath!}/closeout.md`;
    try {
      writeFileSync(
        path.join(root, "harness", closeoutPath),
        `## Summary\n${summary} Commit ${deliveryCommit}.\n` +
          "## Verification\nRuntime dispatch and holder assertions exercised by this integration fixture.\n" +
          "## Residual Risk\nNo remaining runtime fixture gaps.\n" +
          "## Same Mechanism Elsewhere\nRuntime review and continuation paths are covered in this file.\n",
      );
    } finally {
      projection.close();
    }
    return closeoutPath;
  };
  const writeReviewReport = (taskId: string, reviewId: string): void => {
    const projection = makeTaskProjection({
      rootDir: root,
      eventStore: makeTaskEventReader({ repoId, rootDir: root }),
    });
    try {
      const reportDir = path.join(root, "harness", projection.read(taskId).packagePath!, "artifacts", "reports");
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(
        path.join(reportDir, `${reviewId.replace(/^review-/u, "")}.md`),
        `# Review ${reviewId}\n\nPhysical review findings.\n`,
      );
    } finally {
      projection.close();
    }
  };
  const endpoint = localUserDaemonEndpoint(userRoot, "runtime-spawn-ingress"),
    transport = createUnixSocketTransportServer({
      daemonId: "runtime-spawn-ingress",
      socketPath: endpoint,
      createProtocolServer: (authContext, emit) => {
        return createJsonRpcProtocolServer({
          host,
          build: { commit: null },
          authContext,
          emit,
        });
      },
    });
  await transport.start();
  try {
    await seedBuiltinSchedules({
      cell: { run: (action) => host.run(repoId, action, auth) },
      binding: withPolicyGroup(
        { actor: { principal: { personId: "owner" }, executor: null }, source: "local" as const },
        "admin",
      ),
    });
    await host.runtimeInstance(
      "daemon.runtimeInstance.create",
      {
        instanceId: ingressDefinition.instanceId,
        name: "Codex Review",
        kindId: ingressDefinition.kindId,
        installationId: ingressDefinition.installationId,
        providerId: ingressDefinition.providerId,
        models: [ingressDefinition.model],
        permissionMode: "workspace-write",
        isolationState: "enforced",
        codex: { reasoningEffort: ingressDefinition.reasoningEffort, fast: ingressDefinition.fast },
        authMode: ingressDefinition.authMode,
      },
      auth,
    );
    await t.test("changes requested admits implementation and reviewer redispatch", async () => {
      const taskId = "task-runtime-redispatch",
        firstExecutionId = "exec-runtime-redispatch-r1";
      const settings = (await host.read(repoId, "repo.settings.read", {}, auth)) as {
        readonly revision: number;
      };
      const budget = await host.run(
        repoId,
        {
          kind: "settings-update",
          reviewReturnBudget: 1,
          expectedVersion: settings.revision,
          idempotencyKey: "runtime-redispatch-budget-one",
        },
        auth,
      );
      assert.equal(budget.outcome, "applied", JSON.stringify(budget));
      await createReadyTask(taskId, "Runtime changes-requested redispatch");
      assert.equal(
        (await host.run(repoId, { kind: "task-start", taskId, executionId: firstExecutionId }, auth)).outcome,
        "applied",
      );
      await writeCloseout(taskId, "The runtime execution is ready for review.");
      assert.equal(
        (
          await host.run(
            repoId,
            {
              kind: "task-submit",
              taskId,
              executionId: firstExecutionId,
            },
            auth,
          )
        ).outcome,
        "applied",
      );
      writeFileSync(
        path.join(root, "redispatch-changes.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "Exercise a second implementation round.",
          evidenceChecked: ["first-round receipt"],
          findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
          resolutions: [],
        }),
      );
      const firstReviewer = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Review the first round.",
          role: "reviewer",
          taskId,
          dispatchKey: "runtime-changes-requested-first-reviewer",
        },
      });
      assert.equal(firstReviewer.outcome, "applied", JSON.stringify(firstReviewer));
      assert.match(launchedPrompt, /# Reviewer Role/u);
      assert.doesNotMatch(launchedPrompt, /# Implementation Permissions|# Worker Role|temporary WIP commit/u);
      assert.doesNotMatch(
        launchedPrompt,
        /# Living Deliverable Protocol|最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实/u,
        "reviewer dispatches carry no worker delivery protocols",
      );
      assert.doesNotMatch(
        launchedPrompt,
        /# Self-iteration/u,
        "an undeclared reviewer mounts no skill, so it owes no proposal",
      );
      // The skill mount is the only opt-in for a reviewer too, and its proposal has to land in the
      // one report the reviewer may write (runtime-execution-scope.ts:101,251-261) — not in the
      // worker's task-package path, which this role cannot reach.
      mkdirSync(path.join(root, "harness", "skills", "self-iteration"), { recursive: true });
      writeFileSync(
        path.join(root, "harness", "skills", "self-iteration", "SKILL.md"),
        "---\nname: self-iteration\ndescription: Fixture\n---\nFixture body.\n",
      );
      assert.equal(
        (
          await host.run(
            repoId,
            {
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id: "reflecting-reviewer",
                name: "Reviewer that reflects",
                instructions: "Independently review the pinned cut.",
                role: "reviewer",
                runtimes: [],
                skills: [{ id: "self-iteration", path: "skills/self-iteration" }],
              },
            },
            auth,
          )
        ).outcome,
        "applied",
      );
      const reflecting = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-root" },
          agentId: "reflecting-reviewer",
          role: "reviewer",
          taskId,
          dispatchKey: "runtime-self-iteration-reviewer",
          dryRun: true,
        },
      });
      assert.equal(reflecting.ok, true, JSON.stringify(reflecting));
      const reflectingPrompt = String(reflecting.prompt);
      assert.match(
        reflectingPrompt,
        /# Self-iteration proposal \(review\)/u,
        "a reviewer that mounts the skill owes a proposal",
      );
      assert.match(
        reflectingPrompt,
        new RegExp(`review report`, "u"),
        "the proposal lands in the report this dispatch already writes",
      );
      assert.match(
        reflectingPrompt,
        /在 `ha task review-execution` 之前/u,
        "the proposal precedes the write that registers the report",
      );
      assert.doesNotMatch(
        reflectingPrompt,
        /写入点：本任务包/u,
        "a reviewer must not be told the worker's package write point",
      );
      assert.doesNotMatch(
        reflectingPrompt,
        /# Self-iteration closeout/u,
        "the review audience never receives the delivery heading",
      );
      await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === firstReviewer.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      writeReviewReport(taskId, "redispatch-changes");
      const returned = (await host.run(
        repoId,
        {
          kind: "task-review-execution",
          taskId,
          executionId: firstExecutionId,
          reviewId: "redispatch-changes",
          fromFile: "redispatch-changes.json",
          executor: {
            kind: "agent",
            id: `runtime-session:${String(firstReviewer.runtimeSessionId)}`,
          },
        },
        auth,
      )) as Record<string, unknown>;
      assert.equal(returned.outcome, "applied", JSON.stringify(returned));
      // The changes_requested verdict itself reopens the round and continues the worker; the
      // continuation rides the review receipt (dec_E369B861 CH3).
      const implementation = returned.continuation as Record<string, unknown>;
      assert.ok(implementation, JSON.stringify(returned));
      assert.equal(implementation.outcome, "applied", JSON.stringify(implementation));
      assert.match(launchedPrompt, /# Previous submitted conclusion/u);
      assert.match(launchedPrompt, /Review redispatch-changes on your submitted cut requested changes/u);
      assert.match(launchedPrompt, /ha doc show --path [^\n]+redispatch-changes\.md --raw/u);
      assert.match(
        launchedPrompt,
        /# Living Deliverable Protocol/u,
        "implementation dispatches keep the living protocol on the baseline profile",
      );
      assert.doesNotMatch(launchedPrompt, /# Reviewer Role/u);

      const implementationBinding = await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === implementation.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      assert.equal(implementationBinding?.type, "runtime_session_task_bound");
      if (implementationBinding?.type !== "runtime_session_task_bound") throw new Error("missing task binding");
      await writeCloseout(taskId, "The second runtime execution is ready for review.");
      const secondExecutionId = implementationBinding.payload.executionId,
        runtimeExecutor = {
          kind: "agent" as const,
          id: `runtime-session:${String(implementation.runtimeSessionId)}`,
        },
        response = await host.run(
          repoId,
          {
            kind: "task-respond-review",
            taskId,
            executionId: secondExecutionId,
            executor: runtimeExecutor,
            jsonInput: JSON.stringify({
              responses: [
                {
                  reviewId: "redispatch-changes",
                  findingId: "fixture-finding",
                  disposition: "adopt",
                  rationale: "The second runtime cut addresses the blocking fixture finding.",
                },
              ],
            }),
          },
          auth,
        ),
        secondSubmission = await host.run(
          repoId,
          {
            kind: "task-submit",
            taskId,
            executionId: secondExecutionId,
            executor: runtimeExecutor,
          },
          auth,
        );
      assert.equal(response.outcome, "applied", JSON.stringify(response));
      assert.equal(secondSubmission.outcome, "applied", JSON.stringify(secondSubmission));
      writeFileSync(
        path.join(root, "redispatch-review.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "The exhausted cut still needs one concrete correction.",
          evidenceChecked: ["second round"],
          findings: [
            {
              findingId: "fixture-finding-2",
              blocking: true,
              text: "The exhausted cut still needs one concrete correction.",
            },
          ],
          resolutions: [],
        }),
      );
      const staleReviewer = await host.run(
        repoId,
        {
          kind: "task-review-execution",
          taskId,
          executionId: secondExecutionId,
          reviewId: "redispatch-stale-reviewer",
          fromFile: "redispatch-review.json",
          executor: {
            kind: "agent",
            id: `runtime-session:${String(firstReviewer.runtimeSessionId)}`,
          },
        },
        auth,
      );
      assert.equal(staleReviewer.outcome, "op_rejected", JSON.stringify(staleReviewer));
      assert.equal(staleReviewer.code, "executor_binding_invalid", JSON.stringify(staleReviewer));
      assert.match(
        String((staleReviewer.diagnostic as { expectation?: unknown } | undefined)?.expectation),
        new RegExp(`ha task dispatch-review ${taskId} --agent <reviewer-agent-id>`, "u"),
      );

      const secondReviewer = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Review the second round.",
          role: "reviewer",
          taskId,
          dispatchKey: "runtime-changes-requested-second-reviewer",
        },
      });
      assert.equal(secondReviewer.outcome, "applied", JSON.stringify(secondReviewer));
      await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === secondReviewer.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      writeReviewReport(taskId, "redispatch-review");
      const exhausted = (await host.run(
        repoId,
        {
          kind: "task-review-execution",
          taskId,
          executionId: secondExecutionId,
          reviewId: "redispatch-review",
          fromFile: "redispatch-review.json",
          executor: {
            kind: "agent",
            id: `runtime-session:${String(secondReviewer.runtimeSessionId)}`,
          },
        },
        auth,
      )) as Record<string, unknown>;
      assert.equal(exhausted.outcome, "applied", JSON.stringify(exhausted));
      assert.match(JSON.stringify(exhausted), /rework budget is exhausted/u);
      assert.match(JSON.stringify(exhausted), new RegExp(`ha task rework ${taskId} --reason <why>`, "u"));
      assert.equal(exhausted.continuation, undefined, "exhaustion must not dispatch rework automatically");
      const ownerReturn = (await host.run(
        repoId,
        { kind: "task-rework", taskId, reason: "The owner authorizes one more implementation round." },
        auth,
      )) as Record<string, unknown>;
      assert.equal(ownerReturn.outcome, "applied", JSON.stringify(ownerReturn));
      const manualContinuation = ownerReturn.continuation as Record<string, unknown>;
      assert.ok(manualContinuation, JSON.stringify(ownerReturn));
      assert.equal(manualContinuation.outcome, "applied", JSON.stringify(manualContinuation));
      assert.match(launchedPrompt, /Review redispatch-review on your submitted cut requested changes/u);
      const afterOwnerReturn = makeTaskEventReader({ repoId, rootDir: root }).read().events,
        returnEvent = afterOwnerReturn.find(
          (event) => event.type === "submission_returned" && event.payload.reviewId === "redispatch-review",
        );
      assert.ok(returnEvent && returnEvent.type === "submission_returned");
      assert.equal(returnEvent.payload.reason, "The owner authorizes one more implementation round.");
      assert.equal(returnEvent.actor.principal.personId, "owner");
      assert.ok(returnEvent.occurredAt, "the owner return event records when it happened");
      assert.equal(returnEvent.payload.task.iteration, 2, "owner return advances the task's implementation iteration");
      const rebound = await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_task_bound" &&
                event.payload.runtimeSessionId === manualContinuation.runtimeSessionId,
            ) ?? null,
        watchDirectoryArrival(parent),
      );
      assert.equal(rebound.type, "runtime_session_task_bound");
      if (rebound.type !== "runtime_session_task_bound") throw new Error("missing owner-return worker binding");
      assert.equal(rebound.payload.taskId, taskId);
      const ownerCloseoutPath = await writeCloseout(
        taskId,
        "The owner-returned runtime execution is ready for independent review.",
      );
      const ownerReturnResponse = await host.run(
        repoId,
        {
          kind: "task-respond-review",
          taskId,
          executionId: rebound.payload.executionId,
          executor: {
            kind: "agent",
            id: `runtime-session:${String(manualContinuation.runtimeSessionId)}`,
          },
          jsonInput: JSON.stringify({
            responses: [
              {
                reviewId: "redispatch-review",
                findingId: "fixture-finding-2",
                disposition: "adopt",
                rationale: "The owner-returned cut addresses the exhausted review finding.",
              },
            ],
          }),
        },
        auth,
      );
      assert.equal(ownerReturnResponse.outcome, "applied", JSON.stringify(ownerReturnResponse));
      const ownerCloseoutSubmission = await host.run(
        repoId,
        {
          kind: "doc-submit",
          paths: [ownerCloseoutPath],
          executor: {
            kind: "agent",
            id: `runtime-session:${String(manualContinuation.runtimeSessionId)}`,
          },
        },
        auth,
      );
      assert.equal(ownerCloseoutSubmission.outcome, "applied", JSON.stringify(ownerCloseoutSubmission));
      const ownerReturnSubmission = await host.run(
        repoId,
        {
          kind: "task-submit",
          taskId,
          executionId: rebound.payload.executionId,
          executor: {
            kind: "agent",
            id: `runtime-session:${String(manualContinuation.runtimeSessionId)}`,
          },
        },
        auth,
      );
      assert.equal(ownerReturnSubmission.outcome, "applied", JSON.stringify(ownerReturnSubmission));
      const previousWorkerDispatch = afterOwnerReturn.findLast(
          (event) =>
            event.type === "runtime_dispatch_requested" &&
            event.payload.taskId === taskId &&
            event.payload.executionId === secondExecutionId,
        ),
        returnedWorkerDispatch = makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.find(
            (event) =>
              event.type === "runtime_dispatch_requested" &&
              event.payload.taskId === taskId &&
              event.payload.executionId === rebound.payload.executionId,
          );
      assert.ok(previousWorkerDispatch && previousWorkerDispatch.type === "runtime_dispatch_requested");
      assert.ok(returnedWorkerDispatch && returnedWorkerDispatch.type === "runtime_dispatch_requested");
      assert.equal(
        returnedWorkerDispatch.payload.agentId,
        previousWorkerDispatch.payload.agentId,
        "owner return dispatches the worker assigned to the submitted implementation cut",
      );

      const installed = await host.run(
        repoId,
        {
          kind: "agent-install",
          declaration: {
            schema: "agent-declaration/v1",
            id: "worker-as-reviewer",
            name: "Worker assigned to review",
            instructions: "Independently review the pinned cut.",
            role: "worker",
            runtimes: [],
          },
        },
        auth,
      );
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      const independentReview = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: ingressDefinition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Review the continuation.",
          agentId: "worker-as-reviewer",
          role: "reviewer",
          taskId,
          dispatchKey: "runtime-changes-requested-reviewer",
        },
      });
      assert.equal(independentReview.outcome, "applied", JSON.stringify(independentReview));
      assert.match(launchedPrompt, /# Reviewer Role/u);
      assert.doesNotMatch(launchedPrompt, /# Implementation Permissions|# Worker Role|temporary WIP commit/u);
      assert.doesNotMatch(
        launchedPrompt,
        /# Living Deliverable Protocol|最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实/u,
        "reviewer dispatches carry no worker delivery protocols",
      );
      // The fixture seeds a dirty worker package tree to exercise task-bound dispatch. The owner
      // return scenario publishes a second cut through that same worktree; remove the seed before
      // later subtests create independent tasks so their publication wait is not held by the
      // intentionally unrelated untracked directory.
      removeTempRepository(path.join(workerRoot, "packages"));
    });
    await t.test("an owner return continues the review it returned, not the entity-id-last verdict", async () => {
      const taskId = "task-runtime-owner-return-order",
        firstExecutionId = "exec-runtime-owner-return-order-r1",
        // `snapshot.reviews` is read `ORDER BY task_id, entity_id`, so a fallback search over this
        // task's changes_requested verdicts returns the alphabetically last id, not the newest.
        staleReviewId = "review-z-first-round",
        currentReviewId = "review-a-second-round";
      const settings = (await host.read(repoId, "repo.settings.read", {}, auth)) as {
        readonly revision: number;
        readonly settings?: { readonly reviewReturnBudget?: number };
      };
      if (settings.settings?.reviewReturnBudget !== 1) {
        const budget = await host.run(
          repoId,
          {
            kind: "settings-update",
            reviewReturnBudget: 1,
            expectedVersion: settings.revision,
            idempotencyKey: "runtime-owner-return-order-budget-one",
          },
          auth,
        );
        assert.ok(["applied", "no_changes"].includes(String(budget.outcome)), JSON.stringify(budget));
      }
      await createReadyTask(taskId, "Runtime owner return ordering");
      assert.equal(
        (await host.run(repoId, { kind: "task-start", taskId, executionId: firstExecutionId }, auth)).outcome,
        "applied",
      );
      await writeCloseout(taskId, "The first ordering round is ready for review.");
      assert.equal(
        (await host.run(repoId, { kind: "task-submit", taskId, executionId: firstExecutionId }, auth)).outcome,
        "applied",
      );
      const reviewer = async (dispatchKey: string): Promise<Record<string, unknown>> => {
        const spawned = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: ingressDefinition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Review the current round.",
            role: "reviewer",
            taskId,
            dispatchKey,
          },
        });
        assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
        await waitForArrival(
          async () =>
            makeTaskEventReader({ repoId, rootDir: root })
              .read()
              .events.find(
                (event) =>
                  event.type === "runtime_session_task_bound" &&
                  event.payload.runtimeSessionId === spawned.runtimeSessionId,
              ) ?? null,
          watchDirectoryArrival(parent),
        );
        return spawned;
      };
      const writeVerdict = (file: string, findingId: string, reason: string): void => {
        writeFileSync(
          path.join(root, file),
          JSON.stringify({
            verdict: "changes_requested",
            reason,
            evidenceChecked: [reason],
            findings: [{ findingId, blocking: true, text: reason }],
            resolutions: [],
          }),
        );
      };
      const firstReviewer = await reviewer("runtime-owner-return-order-first-reviewer");
      writeReviewReport(taskId, staleReviewId);
      writeVerdict(
        "owner-return-order-first.json",
        "ordering-finding-1",
        "The first ordering round needs another pass.",
      );
      const firstReturn = (await host.run(
        repoId,
        {
          kind: "task-review-execution",
          taskId,
          executionId: firstExecutionId,
          reviewId: staleReviewId,
          fromFile: "owner-return-order-first.json",
          executor: { kind: "agent", id: `runtime-session:${String(firstReviewer.runtimeSessionId)}` },
        },
        auth,
      )) as Record<string, unknown>;
      assert.equal(firstReturn.outcome, "applied", JSON.stringify(firstReturn));
      const firstContinuation = firstReturn.continuation as Record<string, unknown>;
      assert.equal(firstContinuation?.outcome, "applied", JSON.stringify(firstReturn));
      assert.match(launchedPrompt, new RegExp(`Review ${staleReviewId} on your submitted cut requested changes`, "u"));
      const firstDispatchId = String(firstContinuation.dispatchId),
        firstBinding = await waitForArrival(
          async () =>
            makeTaskEventReader({ repoId, rootDir: root })
              .read()
              .events.find(
                (event) =>
                  event.type === "runtime_session_task_bound" &&
                  event.payload.runtimeSessionId === firstContinuation.runtimeSessionId,
              ) ?? null,
          watchDirectoryArrival(parent),
        );
      assert.equal(firstBinding?.type, "runtime_session_task_bound");
      if (firstBinding?.type !== "runtime_session_task_bound") throw new Error("missing ordering binding");
      const secondExecutionId = firstBinding.payload.executionId,
        runtimeExecutor = {
          kind: "agent" as const,
          id: `runtime-session:${String(firstContinuation.runtimeSessionId)}`,
        };
      assert.equal(
        (
          await host.run(
            repoId,
            {
              kind: "task-respond-review",
              taskId,
              executionId: secondExecutionId,
              executor: runtimeExecutor,
              jsonInput: JSON.stringify({
                responses: [
                  {
                    reviewId: staleReviewId,
                    findingId: "ordering-finding-1",
                    disposition: "adopt",
                    rationale: "The second cut addresses the first blocking finding.",
                  },
                ],
              }),
            },
            auth,
          )
        ).outcome,
        "applied",
      );
      await writeCloseout(taskId, "The second ordering round is ready for review.");
      assert.equal(
        (
          await host.run(
            repoId,
            { kind: "task-submit", taskId, executionId: secondExecutionId, executor: runtimeExecutor },
            auth,
          )
        ).outcome,
        "applied",
      );
      const secondReviewer = await reviewer("runtime-owner-return-order-second-reviewer");
      writeReviewReport(taskId, currentReviewId);
      writeVerdict(
        "owner-return-order-second.json",
        "ordering-finding-2",
        "The second ordering round needs one correction.",
      );
      const exhausted = (await host.run(
        repoId,
        {
          kind: "task-review-execution",
          taskId,
          executionId: secondExecutionId,
          reviewId: currentReviewId,
          fromFile: "owner-return-order-second.json",
          executor: { kind: "agent", id: `runtime-session:${String(secondReviewer.runtimeSessionId)}` },
        },
        auth,
      )) as Record<string, unknown>;
      assert.equal(exhausted.outcome, "applied", JSON.stringify(exhausted));
      assert.equal(exhausted.continuation, undefined, "an exhausted budget must not dispatch rework automatically");
      const ownerReturn = (await host.run(
        repoId,
        { kind: "task-rework", taskId, reason: "The owner authorizes one more ordering round." },
        auth,
      )) as Record<string, unknown>;
      assert.equal(ownerReturn.outcome, "applied", JSON.stringify(ownerReturn));
      const continuation = ownerReturn.continuation as Record<string, unknown>;
      assert.ok(continuation, JSON.stringify(ownerReturn));
      // The incident symptom: reusing the earlier return's dispatch identity re-mints an existing
      // execution credential client and reports the launch as rejected.
      assert.doesNotMatch(
        JSON.stringify(ownerReturn),
        /Execution credential authentication was rejected/u,
        "the owner return must not re-mint an existing dispatch credential",
      );
      assert.equal(continuation.outcome, "applied", JSON.stringify(ownerReturn));
      assert.match(
        launchedPrompt,
        new RegExp(`Review ${currentReviewId} on your submitted cut requested changes`, "u"),
        "the owner return continues the cut it returned, not the alphabetically last verdict",
      );
      assert.doesNotMatch(
        launchedPrompt,
        new RegExp(`Review ${staleReviewId} on your submitted cut requested changes`, "u"),
        "a superseded verdict must not author the continuation prompt",
      );
      assert.notEqual(
        String(continuation.dispatchId),
        firstDispatchId,
        "each return dispatches under its own identity",
      );
    });
    await t.test("a submitted or in-review task rejects an implementation dispatch at admission", async () => {
      const taskId = "task-runtime-frozen-cut",
        executionId = "exec-runtime-frozen-cut";
      await createReadyTask(taskId, "Runtime frozen cut");
      assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
      await writeCloseout(taskId, "The runtime execution is ready for review.");
      assert.equal((await host.run(repoId, { kind: "task-submit", taskId, executionId }, auth)).outcome, "applied");
      const dispatch = (status: string) =>
        rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: ingressDefinition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Continue the implementation.",
            taskId,
            dispatchKey: `runtime-frozen-cut-${status}`,
          },
        });
      const assertFrozen = async (status: string): Promise<void> => {
        const launchesBefore = launchCount,
          receipt = await dispatch(status);
        assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
        assert.equal(receipt.code, "execution_frozen", JSON.stringify(receipt));
        assert.match(String(receipt.rejectionExplanation), /round was submitted and its cut is frozen/u);
        assert.match(JSON.stringify(receipt), /automatic rework budget is exhausted/u);
        assert.match(JSON.stringify(receipt), /ha task rework task-runtime-frozen-cut --reason <why>/u);
        assert.equal(launchCount, launchesBefore, "a frozen cut must not launch a runtime");
        assert.equal(
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.filter((event) => event.type === "runtime_session_task_bound" && event.taskId === taskId).length,
          0,
          "a frozen cut must not bind a runtime session",
        );
      };
      await assertFrozen("submitted");
      await assertFrozen("in_review");
    });
    await t.test(
      "a declared read-only Agent attaches to the frozen cut without lease, execution, or review authority",
      async () => {
        const taskId = "task-runtime-readonly-attach",
          executionId = "exec-runtime-readonly-attach";
        for (const [agentId, permissionMode] of [
          ["frozen-cut-scanner", "read-only"],
          ["frozen-cut-writer", "workspace-write"],
        ] as const) {
          const installed = await host.run(
            repoId,
            {
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id: agentId,
                name: `Frozen cut ${permissionMode} agent`,
                instructions: "Observe the submitted cut.",
                runtimes: [],
                permissionMode,
              },
            },
            auth,
          );
          assert.equal(installed.outcome, "applied", JSON.stringify(installed));
        }
        await createReadyTask(taskId, "Runtime read-only attach");
        assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
        await writeCloseout(taskId, "The read-only attach round is ready for inspection.");
        assert.equal((await host.run(repoId, { kind: "task-submit", taskId, executionId }, auth)).outcome, "applied");
        const dispatch = (agentId: string, dispatchKey: string) =>
          rpc(host, auth, "repo.agentRuntime.spawn", {
            repo: { repoId },
            payload: {
              runtimeInstanceId: ingressDefinition.instanceId,
              prompt: "Pre-read the submitted cut.",
              agentId,
              taskId,
              dispatchKey,
            },
          });
        // Negative control first: a write-mode declaration on the same frozen task keeps the rejection.
        const launchesBefore = launchCount,
          writeReceipt = await dispatch("frozen-cut-writer", "runtime-readonly-attach-write-control");
        assert.equal(writeReceipt.outcome, "op_rejected", JSON.stringify(writeReceipt));
        assert.equal(writeReceipt.code, "execution_frozen", JSON.stringify(writeReceipt));
        assert.equal(launchCount, launchesBefore, "a write identity must not launch on a frozen cut");
        const leaseReader = () => {
            const projection = makeTaskProjection({
              rootDir: root,
              eventStore: makeTaskEventReader({ repoId, rootDir: root }),
            });
            try {
              return projection.read(taskId).snapshot.lease?.phase ?? null;
            } finally {
              projection.close();
            }
          },
          leaseBeforeAttach = leaseReader(),
          launchesBeforeAttach = launchCount,
          receipt = await dispatch("frozen-cut-scanner", "runtime-readonly-attach-submitted");
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        assert.equal(launchCount, launchesBeforeAttach + 1, "the read-only attach must launch its runtime");
        assert.equal(
          launchedCwd,
          realpathSync.native(root),
          "a read-only attach reads the frozen round from the repository root",
        );
        assert.equal(launchedPermissionMode, "read-only", "the declaration's read-only mode must reach the launch");
        assert.match(launchedPrompt, /# Read-only Dispatch Contract/u);
        assert.equal(receipt.ledgerAccess, "unavailable", "the attach receipt must disclaim ledger write access");
        const binding = await waitForArrival(
          async () =>
            makeTaskEventReader({ repoId, rootDir: root })
              .read()
              .events.find(
                (event) =>
                  event.type === "runtime_session_task_bound" &&
                  event.payload.runtimeSessionId === receipt.runtimeSessionId,
              ) ?? null,
          watchDirectoryArrival(parent),
        );
        assert.equal(binding.payload.executionId, executionId, "the attach binds to the submitted cut's execution");
        assert.equal(leaseReader(), leaseBeforeAttach, "the attach must not take or change the task lease");
        // The attach session is bound to the submitted cut, yet it is no reviewer: registering a
        // review verdict is a ledger write the read-only identity must not have. The full report
        // packet is provided so the rejection comes from the reviewer-dispatch proof, not the file check.
        writeReviewReport(taskId, "readonly-attach-review");
        writeFileSync(
          path.join(root, "readonly-attach-review.json"),
          JSON.stringify({
            verdict: "approved",
            reason: "The attach must not be able to register this.",
            evidenceChecked: ["attach boundary"],
            findings: [],
            resolutions: [],
          }),
        );
        const reviewClaim = await host.run(
          repoId,
          {
            kind: "task-review-execution",
            taskId,
            executionId,
            reviewId: "readonly-attach-review",
            fromFile: "readonly-attach-review.json",
            executor: { kind: "agent", id: `runtime-session:${String(receipt.runtimeSessionId)}` },
          },
          auth,
        );
        assert.equal(reviewClaim.outcome, "op_rejected", JSON.stringify(reviewClaim));
        assert.equal(reviewClaim.code, "runtime_task_review_dispatch_required", JSON.stringify(reviewClaim));
        assert.match(
          String(reviewClaim.rejectionExplanation),
          /a bound non-reviewer session cannot register a verdict/u,
        );
        // The attach stays legal while the cut sits in review.
        assert.equal(
          (
            await host.run(
              repoId,
              {
                kind: "task-dispatch-review",
                taskIds: [taskId],
                agentId: "closeout-reviewer",
              },
              auth,
            )
          ).outcome,
          "applied",
        );
        const inReview = await dispatch("frozen-cut-scanner", "runtime-readonly-attach-in-review");
        assert.equal(inReview.outcome, "applied", JSON.stringify(inReview));
      },
    );
    await t.test(
      "the bound runtime appends attributed progress while an unrelated executor stays rejected",
      async () => {
        const taskId = "task-runtime-progress",
          executionId = "exec-runtime-progress";
        await createReadyTask(taskId, "Runtime progress");
        assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
        const receipt = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: ingressDefinition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Record progress",
            taskId,
            dispatchKey: "runtime-progress",
          },
        });
        await waitForArrival(
          async () =>
            makeTaskEventReader({ repoId, rootDir: root })
              .read()
              .events.find(
                (event) =>
                  event.type === "runtime_session_task_bound" &&
                  event.payload.runtimeSessionId === receipt.runtimeSessionId,
              ) ?? null,
          watchDirectoryArrival(parent),
        );
        const worker = {
            kind: "agent",
            id: `runtime-session:${receipt.runtimeSessionId}`,
          } as const,
          evidence = [
            {
              type: "test",
              path: "reports/runtime-progress.txt",
              summary: "worker checkpoint",
            },
          ];
        assert.equal(
          (
            await host.run(
              repoId,
              {
                kind: "task-progress-append",
                taskId,
                text: "Worker checkpoint one.",
                evidence,
                executor: worker,
              },
              auth,
            )
          ).outcome,
          "applied",
        );
        assert.equal(
          (
            await host.run(
              repoId,
              {
                kind: "task-progress-append",
                taskId,
                text: "Worker checkpoint two.",
                evidence,
                executor: worker,
              },
              auth,
            )
          ).outcome,
          "applied",
        );
        const rejected = await host.run(
          repoId,
          {
            kind: "task-progress-append",
            taskId,
            text: "Unrelated writer.",
            evidence,
            executor: { kind: "agent", id: "unrelated-worker" },
          },
          auth,
        );
        assert.equal(rejected.outcome, "op_rejected");
        assert.equal(rejected.code, "executor_binding_invalid");
        const progress = makeTaskEventReader({ repoId, rootDir: root })
          .read()
          .events.filter((event) => event.schema === "task-progress-event/v1" && event.payload.taskId === taskId);
        assert.deepEqual(
          progress.map((event) => event.payload.text),
          ["Worker checkpoint one.", "Worker checkpoint two."],
        );
        assert.deepEqual(
          progress.map((event) => event.actor.executor),
          [worker, worker],
        );
        assert.deepEqual(
          progress.map((event) => event.payload.runtimeSessionId),
          [receipt.runtimeSessionId, receipt.runtimeSessionId],
        );
        const progressPublished = await host.run(
          repoId,
          { kind: "receipt-show", opId: progress.at(-1)!.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
          auth,
        );
        assert.equal(progressPublished.wait?.state, "satisfied", JSON.stringify(progressPublished));
        assert.match(
          readFileSync(path.join(root, "harness/tasks/task-runtime-progress-runtime-progress/progress.md"), "utf8"),
          /Worker checkpoint one\.[\s\S]*Worker checkpoint two\./u,
        );
        const replayStore = makeTaskEventReader({ repoId, rootDir: root }),
          replay = makeTaskProjection({
            rootDir: root,
            eventStore: replayStore,
            projectionPath: path.join(parent, "runtime-progress-replay.sqlite"),
          });
        try {
          replay.rebuild();
          assert.deepEqual(
            replay.readProgress(taskId).rows.map((event) => ({
              text: event.payload.text,
              actor: event.actor.executor,
              runtimeSessionId: event.payload.runtimeSessionId,
            })),
            [
              {
                text: "Worker checkpoint one.",
                actor: worker,
                runtimeSessionId: receipt.runtimeSessionId,
              },
              {
                text: "Worker checkpoint two.",
                actor: worker,
                runtimeSessionId: receipt.runtimeSessionId,
              },
            ],
          );
        } finally {
          replay.close();
        }
      },
    );
    for (const sourceNode of [false, true])
      await t.test(
        `a ${sourceNode ? "node" : "local"} task-bound runtime syncs and dispatches descendants but not an unrelated task`,
        async () => {
          const commandAuth = sourceNode
            ? {
                transportKind: "fleet-tls" as const,
                nodePrincipal: { nodeId: "commander-node", personId: "owner" },
                humanAccessToken: policyTestDeviceToken("owner", "commander-node"),
              }
            : auth;
          const parentTaskId = `task-runtime-commander-parent-${sourceNode}`,
            parentExecutionId = `exec-runtime-commander-parent-${sourceNode}`,
            unrelatedTaskId = `task-runtime-commander-unrelated-${sourceNode}`;
          await createReadyTask(parentTaskId, "Runtime commander parent");
          assert.equal(
            (
              await host.run(
                repoId,
                { kind: "task-start", taskId: parentTaskId, executionId: parentExecutionId },
                commandAuth,
              )
            ).outcome,
            "applied",
          );
          const commander = await rpc(host, commandAuth, "repo.agentRuntime.spawn", {
            repo: { repoId },
            payload: {
              runtimeInstanceId: ingressDefinition.instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Plan and dispatch the child task.",
              taskId: parentTaskId,
              dispatchKey: `runtime-commander-parent-${sourceNode}`,
            },
          });
          assert.equal(commander.outcome, "applied", JSON.stringify(commander));
          await waitForArrival(
            async () =>
              makeTaskEventReader({ repoId, rootDir: root })
                .read()
                .events.find(
                  (event) =>
                    event.type === "runtime_session_task_bound" &&
                    event.payload.runtimeSessionId === commander.runtimeSessionId,
                ) ?? null,
            watchDirectoryArrival(parent),
          );
          const commanderExecutor = {
              kind: "agent",
              id: `runtime-session:${commander.runtimeSessionId}`,
            } as const,
            child = await host.run(
              repoId,
              {
                kind: "task-create",
                title: "Runtime commander child",
                parentTaskId,
                executor: commanderExecutor,
              },
              commandAuth,
            );
          assert.equal(child.outcome, "applied", JSON.stringify(child));
          assert.equal(typeof child.taskId, "string", JSON.stringify(child));
          assert.equal(typeof child.packagePath, "string", JSON.stringify(child));
          const publication = await host.run(
            repoId,
            { kind: "receipt-show", opId: child.opId, waitFor: ["git_verified", "worktree_visible"], timeoutMs: 5000 },
            auth,
          );
          assert.equal(publication.wait?.state, "satisfied", JSON.stringify(publication));
          const childTaskId = String(child.taskId);
          await realizeTaskPlanFixture(
            root,
            String(child.packagePath),
            async (planPath) => {
              if (!sourceNode)
                return host.run(
                  repoId,
                  { kind: "doc-submit", taskId: childTaskId, executor: commanderExecutor },
                  commandAuth,
                );
              const projection = makeTaskProjection({
                rootDir: root,
                eventStore: makeTaskEventReader({ repoId, rootDir: root }),
              });
              const baseBlobSha256 = projection.readDocument(planPath).document!.blobSha256;
              projection.close();
              const status = await host.run(repoId, { kind: "doc-status", paths: [planPath] }, auth);
              assert.equal(status.detail?.kind, "doc_sync", JSON.stringify(status));
              const body = readFileSync(path.join(root, "harness", planPath), "utf8");
              const claimRef = "doc-sync-claims/commander-child";
              mkdirSync(path.join(root, ".harness", "doc-sync-claims"), { recursive: true });
              writeFileSync(path.join(root, ".harness", claimRef), body);
              const action = {
                kind: "doc-submit",
                taskId: childTaskId,
                executor: commanderExecutor,
                executionId: parentExecutionId,
                baseLedgerSha: status.detail!.currentLedgerSha,
                changes: [
                  {
                    path: planPath,
                    baseBlobSha256,
                    policyId: "markdown-body-replaceable/v1",
                    candidate: {
                      ref: claimRef,
                      sha256: sha256Bytes(Buffer.from(body)),
                      size: Buffer.byteLength(body),
                      mediaType: "text/markdown",
                    },
                  },
                ],
              };
              withPolicyGroup({ actor: { principal: { personId: "intruder" }, executor: null } }, "admin");
              const beforeEvents = makeTaskEventReader({ repoId, rootDir: root }).read().events,
                documentsWrittenBefore = beforeEvents.filter((event) => event.type === "documents_written").length;
              for (const nodePrincipal of [
                { nodeId: "other-node", personId: "owner" },
                { nodeId: "commander-node", personId: "intruder" },
              ]) {
                const denied = await host.run(repoId, action, {
                  transportKind: "fleet-tls",
                  nodePrincipal,
                  humanAccessToken: policyTestDeviceToken(nodePrincipal.personId, nodePrincipal.nodeId),
                });
                assert.equal(denied.code, "executor_binding_invalid", JSON.stringify(denied));
                const documentsWrittenAfter = makeTaskEventReader({ repoId, rootDir: root })
                  .read()
                  .events.filter((event) => event.type === "documents_written").length;
                assert.equal(documentsWrittenAfter, documentsWrittenBefore);
              }
              return host.run(repoId, action, commandAuth);
            },
            "Runtime commander child",
          );

          const childDispatch = await rpc(host, commandAuth, "repo.agentRuntime.spawn", {
            repo: { repoId },
            payload: {
              runtimeInstanceId: ingressDefinition.instanceId,
              cwd: { scope: "repo-root" },
              taskId: childTaskId,
              dispatchKey: `runtime-commander-child-${sourceNode}`,
              executor: commanderExecutor,
            },
          });
          assert.equal(childDispatch.outcome, "applied", JSON.stringify(childDispatch));
          await waitForArrival(
            async () =>
              makeTaskEventReader({ repoId, rootDir: root })
                .read()
                .events.find(
                  (event) =>
                    event.type === "runtime_session_task_bound" &&
                    event.payload.runtimeSessionId === childDispatch.runtimeSessionId &&
                    event.payload.taskId === childTaskId,
                ) ?? null,
            watchDirectoryArrival(parent),
          );

          await createReadyTask(unrelatedTaskId, "Runtime commander unrelated");
          const unrelatedDoc = await host.run(
            repoId,
            { kind: "doc-submit", taskId: unrelatedTaskId, executor: commanderExecutor },
            commandAuth,
          );
          assert.deepEqual(
            { outcome: unrelatedDoc.outcome, code: unrelatedDoc.code },
            { outcome: "op_rejected", code: "executor_binding_invalid" },
            JSON.stringify(unrelatedDoc),
          );
          const launchesBeforeUnrelated = launchCount,
            unrelatedDispatch = await rpc(host, commandAuth, "repo.agentRuntime.spawn", {
              repo: { repoId },
              payload: {
                runtimeInstanceId: ingressDefinition.instanceId,
                cwd: { scope: "repo-root" },
                taskId: unrelatedTaskId,
                dispatchKey: "runtime-commander-unrelated",
                executor: commanderExecutor,
              },
            });
          assert.deepEqual(
            { outcome: unrelatedDispatch.outcome, code: unrelatedDispatch.code },
            { outcome: "op_rejected", code: "executor_binding_invalid" },
            JSON.stringify(unrelatedDispatch),
          );
          assert.equal(launchCount, launchesBeforeUnrelated);
        },
      );
    await t.test(
      "the task-bound runtime keeps writes scoped and submits only its own execution after projection reopen",
      async (runtimeTest) => {
        const taskId = "task-runtime-artifact",
          executionId = "exec-runtime-artifact",
          otherTaskId = "task-runtime-artifact-other",
          otherExecutionId = "exec-runtime-artifact-other";
        await createReadyTask(taskId, "Runtime artifact");
        assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
        await createReadyTask(otherTaskId, "Runtime artifact other");
        assert.equal(
          (
            await host.run(
              repoId,
              {
                kind: "task-start",
                taskId: otherTaskId,
                executionId: otherExecutionId,
              },
              auth,
            )
          ).outcome,
          "applied",
        );
        const spawned = await rpc(host, auth, "repo.agentRuntime.spawn", {
          repo: { repoId },
          payload: {
            runtimeInstanceId: ingressDefinition.instanceId,
            cwd: { scope: "repo-relative", path: ".worktrees/worker" },
            prompt: "Publish the report",
            taskId,
            dispatchKey: "runtime-artifact",
          },
        });
        await waitForArrival(
          async () =>
            makeTaskEventReader({ repoId, rootDir: root })
              .read()
              .events.find(
                (event) =>
                  event.type === "runtime_session_task_bound" &&
                  event.payload.runtimeSessionId === spawned.runtimeSessionId,
              ) ?? null,
          watchDirectoryArrival(parent),
        );
        const worker = {
            kind: "agent",
            id: `runtime-session:${spawned.runtimeSessionId}`,
          } as const,
          source = "runtime-artifact.md",
          ownDestination = "reports/runtime-artifact.md";
        writeFileSync(path.join(root, source), "# Runtime artifact\n");
        const published = await host.run(
          repoId,
          {
            kind: "task-artifact-add",
            taskId,
            source,
            destination: ownDestination,
            executor: worker,
          },
          auth,
        );
        assert.equal(published.outcome, "applied", JSON.stringify(published));
        assert.equal(published.destination, `tasks/task-runtime-artifact-runtime-artifact/artifacts/${ownDestination}`);
        const rebuilt = await host.run(repoId, { kind: "projection-rebuild" }, auth);
        assert.equal(rebuilt.outcome, "applied", JSON.stringify(rebuilt));
        const reopened = await host.read(repoId, "repo.agentRuntime.overview", {}, auth),
          reopenedSession = reopened.sessions.find(
            (candidate) => candidate.runtimeSessionId === spawned.runtimeSessionId,
          );
        assert.equal(reopenedSession?.liveness, "live");
        const syncedPath = "tasks/task-runtime-artifact-runtime-artifact/artifacts/reports/runtime-doc-sync.md",
          syncedTarget = path.join(root, "harness", syncedPath);
        mkdirSync(path.dirname(syncedTarget), { recursive: true });
        writeFileSync(syncedTarget, "# Runtime doc sync artifact\n");
        const synced = await host.run(repoId, { kind: "doc-submit", paths: [syncedPath], executor: worker }, auth);
        assert.equal(synced.outcome, "applied", JSON.stringify(synced));
        assert.match(String(synced.summary), new RegExp(`applied:[\\s\\S]*${syncedPath}`, "u"));

        await runtimeTest.test(
          "doc retire removes a runtime-produced artifact through the repository writer",
          async () => {
            const reason = "runtime evidence superseded",
              action = { kind: "doc-retire", paths: [syncedPath], reason } as const,
              waitForPublication = (opId: string) =>
                host.run(
                  repoId,
                  {
                    kind: "receipt-show",
                    opId,
                    waitFor: ["git_verified", "worktree_visible"],
                    timeoutMs: 5000,
                  },
                  auth,
                );
            const submitted = await waitForPublication(synced.opId);
            assert.equal(submitted.wait?.state, "satisfied", JSON.stringify(submitted));
            assert.equal(readFileSync(syncedTarget, "utf8"), "# Runtime doc sync artifact\n");
            const denied = await host.run(repoId, { ...action, executor: worker }, auth);
            assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
            assert.equal(denied.code, "lease_conflict", JSON.stringify(denied));
            assert.equal(readFileSync(syncedTarget, "utf8"), "# Runtime doc sync artifact\n");
            const cliRetirement = await spawnCli(
              ["--root", workerRoot, "--json", "doc", "retire", "--path", `harness/${syncedPath}`, "--reason", reason],
              {
                ...process.env,
                HARNESS_DAEMON_USER_ROOT: userRoot,
                HARNESS_DAEMON_ID: "runtime-spawn-ingress",
                HARNESS_DAEMON_ENDPOINT: endpoint,
                HARNESS_ACTOR: undefined,
                HARNESS_DAEMON_RELAY: undefined,
              },
            );
            assert.equal(cliRetirement.status, 0, JSON.stringify(cliRetirement));
            const retired = JSON.parse(cliRetirement.stdout) as { outcome: string; opId: string };
            assert.equal(retired.outcome, "applied", JSON.stringify(retired));
            const settled = await waitForPublication(retired.opId);
            assert.equal(settled.wait?.state, "satisfied", JSON.stringify(settled));
            const event = makeTaskEventReader({ repoId, rootDir: root }).readEvent(retired.opId);
            assert.equal(event?.schema, "doc-event/v1");
            if (event?.schema === "doc-event/v1") {
              assert.equal(event.payload.retirementReason, reason);
              assert.equal(event.payload.changes.length, 1);
              assert.equal(event.payload.changes[0]?.path, syncedPath);
              assert.equal(event.payload.changes[0]?.candidate, null);
            }
            assert.equal(
              (await host.run(repoId, { kind: "doc-show", path: syncedPath }, auth)).code,
              "document_not_found",
            );
            assert.equal(existsSync(syncedTarget), false, "the writer must remove the file without manual unlink");
            assert.equal(
              execFileSync("git", ["ls-tree", "--name-only", "HEAD", `harness/${syncedPath}`], {
                cwd: root,
                encoding: "utf8",
              }).trim(),
              "",
            );
          },
        );

        const crossTask = await host.run(
          repoId,
          {
            kind: "task-artifact-add",
            taskId: otherTaskId,
            source,
            destination: "reports/cross-task.md",
            executor: worker,
          },
          auth,
        );
        assert.deepEqual(
          {
            outcome: crossTask.outcome,
            code: crossTask.code,
            origin: crossTask.origin,
          },
          {
            outcome: "op_rejected",
            code: "executor_binding_invalid",
            origin: "daemon",
          },
        );
        const otherPath =
            "tasks/task-runtime-artifact-other-runtime-artifact-other/artifacts/reports/cross-task-doc-sync.md",
          otherTarget = path.join(root, "harness", otherPath);
        mkdirSync(path.dirname(otherTarget), { recursive: true });
        writeFileSync(otherTarget, "# Cross-task report\n");
        const crossTaskDoc = await host.run(repoId, { kind: "doc-submit", paths: [otherPath], executor: worker }, auth);
        assert.equal(crossTaskDoc.outcome, "op_rejected");
        assert.equal(crossTaskDoc.code, "lease_conflict");
        await writeCloseout(taskId, "Runtime worker submits its own dispatched execution.");
        const closeoutPath = "tasks/task-runtime-artifact-runtime-artifact/closeout.md";
        const taskProse = await host.run(repoId, { kind: "doc-submit", paths: [closeoutPath], executor: worker }, auth);
        assert.equal(taskProse.outcome, "applied", JSON.stringify(taskProse));
        const nonHolder = await host.run(
          repoId,
          {
            kind: "task-submit",
            taskId,
            executionId,
            executor: { kind: "agent", id: "runtime-session:unrelated-runtime" },
          },
          auth,
        );
        assert.deepEqual(
          { outcome: nonHolder.outcome, code: nonHolder.code },
          { outcome: "op_rejected", code: "executor_binding_invalid" },
          JSON.stringify(nonHolder),
        );
        assert.deepEqual(nonHolder.diagnostic, {
          kind: "validation",
          entity: `task ${taskId} execution ${executionId}`,
          field: "executor",
          actual: "agent:runtime-session:unrelated-runtime",
          expectation:
            `Expected agent:${worker.id} from the held execution lease; run from that executor, then retry ` +
            `ha task submit ${taskId} --execution-id ${executionId}`,
        });
        t.diagnostic(`executor_binding_invalid receipt=${JSON.stringify(nonHolder)}`);
        const reused = await host.run(repoId, { kind: "task-start", taskId, executionId, executor: worker }, auth);
        assert.equal(reused.outcome, "no_changes", JSON.stringify(reused));
        assert.equal(reused.acceptance, null);
        assert.equal(reused.executionId, executionId, "the dispatched worker reuses its own active lease");
        const lifecycle = await host.run(repoId, { kind: "task-submit", taskId, executionId, executor: worker }, auth);
        assert.equal(lifecycle.outcome, "applied", JSON.stringify(lifecycle));
        const submitted = makeTaskProjection({
          rootDir: root,
          eventStore: makeTaskEventReader({ repoId, rootDir: root }),
        });
        try {
          assert.deepEqual(submitted.read(taskId).snapshot.executions[0]?.actor.executor, worker);
        } finally {
          submitted.close();
        }
        const declaration = await host.run(
          repoId,
          {
            kind: "task-declare-executor",
            taskId,
            executionId,
            agent: worker.id,
            reason: "A dispatched execution should already have an executor.",
          },
          auth,
        );
        assert.equal(declaration.outcome, "op_rejected", JSON.stringify(declaration));
        assert.equal(declaration.code, "invalid_proof", JSON.stringify(declaration));
        assert.deepEqual(declaration.diagnostic, {
          kind: "validation",
          entity: `execution ${executionId}`,
          field: "declareExecutor",
          actual: `status=submitted node=review executor=agent:${worker.id}`,
          expectation:
            "Use declare-executor only when status=submitted node=review executor=none; this assigned execution " +
            `must continue with ha task review-execution ${taskId} --execution-id ${executionId} ` +
            "--review-id <review-id> --from-file <review.json>",
        });
        t.diagnostic(`invalid_proof receipt=${JSON.stringify(declaration)}`);
      },
    );
  } finally {
    await transport.stop();
    await host.close();
    removeTempRepository(parent);
  }
});

// Consolidated verbatim from packages/daemon/test/runtime-sessions-await-wake.integration.test.ts
describe("runtime-sessions-await-wake", () => {
  // A parked sessions.await re-reads the lifecycle projection on exit signals and outcomes, not on
  // provider activity. The local waiter reads that port directly; public session reads must not grow
  // with provider output times parked waits and starve every other request.
  test("a parked sessions.await does not re-read settlement for provider activity frames", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-sessions-await-wake-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      repoId = "sessions-await-wake",
      uid = process.getuid?.() ?? 0,
      activityFrames = 120;
    initIngressRepo(root, uid);
    registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
    const auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
      } as const,
      executablePath = writeProviderStub(path.join(parent, "claude-wake-stub.mjs"), "claude"),
      providerSessionId = "claude-wake-session";
    let emit: (frame: Record<string, unknown>) => void = () => undefined,
      exit: (code: number) => void = () => undefined;
    signInPolicyTestUser(userRoot, "person-wake", [repoId], "admin");
    const host = await openDaemonHost({
      daemonId: "sessions-await-wake",
      userRoot,
      runtimeDiscover: () => [
        {
          installationId: "installation-claude",
          kindId: "claude",
          executablePath,
          version: "2.1.305 (Claude Code)",
          observedAt: "2026-09-28T00:00:00.000Z",
        },
      ],
      runtimeLaunch: () => ({
        pid: syntheticStoppedPid(),
        onOutput: (listener) => {
          emit = (frame) => listener(`${JSON.stringify(frame)}\n`);
          emit({ type: "system", subtype: "init", session_id: providerSessionId });
        },
        onErrorOutput: () => undefined,
        onExit: (listener) => {
          exit = listener;
        },
        terminate: () => undefined,
      }),
    });
    await host.attachmentsSettled();
    const settlementReads = { count: 0 },
      read = host.read.bind(host);
    host.read = ((...args: Parameters<typeof host.read>) => {
      if (args[1] === "repo.agentRuntime.sessions.read") settlementReads.count += 1;
      return read(...args);
    }) as typeof host.read;
    try {
      await registerFixtureRuntimeInstance(host, repoId, auth, {
        instanceId: "claude-wake",
        name: "claude wake",
        kindId: "claude",
        installationId: "installation-claude",
        providerId: "anthropic",
        models: ["claude-model"],
        authMode: "subscription",
      });
      const spawned = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "claude-wake",
          cwd: { scope: "repo-root" },
          prompt: "Stream activity",
          taskId: null,
          dispatchKey: "sessions-await-wake",
        },
      });
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
      const runtimeSessionId = String(spawned.runtimeSessionId),
        dispatchId = String(spawned.dispatchId);
      let settled = false;
      const wait = host
        .awaitRuntimeSessions(repoId, { runtimeSessionIds: [runtimeSessionId], mode: "any" }, auth)
        .finally(() => {
          settled = true;
        });
      // The local waiter now reads the lifecycle projection directly instead of re-entering the
      // public RuntimeSession read route. Let its initial read and park complete before measuring
      // activity-frame wakeups.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const readsWhenParked = settlementReads.count;
      for (let index = 0; index < activityFrames; index += 1) {
        emit({
          type: "assistant",
          session_id: providerSessionId,
          message: { content: [{ type: "text", text: `activity-frame-${index}` }] },
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      // Every frame has been consumed and its activity signal relayed before the count is taken.
      await waitForArrival(
        async () =>
          (await (() =>
            JSON.stringify(readDispatchStream(root, dispatchId)).split("activity-frame-").length - 1 >=
            activityFrames)())
            ? true
            : null,
        watchDirectoryArrival(parent),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false, "activity frames must not settle a live session");
      assert.ok(
        settlementReads.count - readsWhenParked <= 1,
        `${activityFrames} activity frames caused ${settlementReads.count - readsWhenParked} settlement re-reads`,
      );
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: providerSessionId,
        result: "wake result",
      });
      exit(0);
      const receipt = await wait;
      assert.equal(receipt.outcome, "succeeded", JSON.stringify(receipt));
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });
});
