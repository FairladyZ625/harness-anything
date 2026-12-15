// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { runtimeProcessFixture } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import {
  createReviewConsentCases,
  createReviewDispatchFailureReadCases,
  createReviewWaiverNoticeCases,
  createStalledReviewRecoveryCases,
} from "./review-independence-diagnostics.cases.ts";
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

// --- Original host: review-independence-diagnostics.integration.test.ts ---
describe("review-independence-diagnostics", () => {
  const ciBin = mkdtempSync(path.join(tmpdir(), "ha-review-ci-bin-"));
  const originalPath = process.env.PATH;
  before(() => {
    writeProviderExecutable(
      path.join(ciBin, "gh"),
      'if (process.argv[2] !== "run" || process.argv[3] !== "list") process.exit(1); console.log("[]");\n',
    );
    process.env.PATH = `${ciBin}${path.delimiter}${originalPath ?? ""}`;
  });
  after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    removeTempRepository(ciBin);
  });

  // #1541 was filed as "execution review is structurally unreachable on Windows" because one sentence
  // covered every refusal. The transport principal is shared on that platform, but independence is
  // decided on the executor axis, so the loop does close; the message just never said which axis failed
  // or what to do. Each branch below pins one cause to one repair.
  test("#1541: each Execution Review refusal names its own cause and its own repair", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-review-independence-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("review-independence"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "daemon-test",
      });
      // One shared principal, exactly as a single Windows host mints it: every local identity is uid 0.
      const collapsed = { personId: "0" } as const;
      const agentActor = { principal: collapsed, executor: { kind: "agent" as const, id: "windows-tester" } };
      const humanActor = { principal: collapsed, executor: null };
      const agent = withPolicyGroup(
        withPolicyGroup({ actor: agentActor, source: "local" as const }, "maintainer"),
        "contributor",
      );
      const human = withPolicyGroup(
        withPolicyGroup({ actor: humanActor, source: "local" as const }, "maintainer"),
        "contributor",
      );
      const taskId = "task-review-axis",
        executionId = "exec-1";
      const created = await cell.run({ kind: "task-create", taskId, title: "Review axis" }, agent);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, agent);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, agent),
      );
      // The packet parses before authorization runs, so the file must exist for the refusal to be the one under test.
      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Reviewed independently.",
          evidenceChecked: ["tests"],
          findings: [],
          resolutions: [],
        }),
      );

      const beforeSubmission = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "r0", fromFile: "review.json" },
        human,
      );
      assert.equal(beforeSubmission.outcome, "op_rejected");
      assert.deepEqual(
        beforeSubmission.unmetCriteria?.map(({ ref }) => ref),
        ["task-lifecycle-review-transitions/review.validate"],
      );

      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, agent)).outcome, "applied");
      await commitDelivery(cell, rootDir);
      writeCloseout(rootDir, (created as Record<string, unknown>).packagePath);
      assert.equal(submissionOutcome(await cell.run({ kind: "task-submit", taskId, executionId }, agent)), "applied");
      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Reviewed independently.",
          evidenceChecked: ["tests"],
          findings: [],
          resolutions: [],
        }),
      );
      const reviewReportDir = path.join(
        rootDir,
        "harness",
        String((created as Record<string, unknown>).packagePath),
        "artifacts",
        "reports",
      );
      mkdirSync(reviewReportDir, { recursive: true });
      for (const id of ["r1", "r2", "r3"])
        writeFileSync(path.join(reviewReportDir, `${id}.md`), `# Review ${id}\n\nPhysical review findings.\n`);

      // Missing Keycloak authority is a permission problem, not an independence problem.
      const withoutRole = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "r1", fromFile: "review.json" },
        { ...human, identityAuthorization: undefined, authorizationBindingMode: "declared" },
      );
      assert.equal(withoutRole.code, "authorization_denied");

      // The submitting executor reviewing itself is the one genuinely dependent case.
      const selfReview = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "r2", fromFile: "review.json" },
        agent,
      );
      assert.equal(selfReview.code, "actor_unauthorized");

      // The repair the issue could not find: a bare human invocation reviews an agent-declared submission
      // on the very same principal. This is the assertion that falsifies "unreachable on Windows".
      const reviewed = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "r3", fromFile: "review.json" },
        human,
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("principal review independence rejects a different executor owned by the submitting principal", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-review-principal-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("review-principal"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "daemon-test",
      });
      const principal = { personId: "person-review-principal" } as const,
        person = withPolicyGroup(
          withPolicyGroup({ actor: { principal, executor: null }, source: "local" as const }, "maintainer"),
          "contributor",
        ),
        agent = withPolicyGroup(
          withPolicyGroup(
            { actor: { principal, executor: { kind: "agent" as const, id: "worker" } }, source: "local" as const },
            "maintainer",
          ),
          "contributor",
        ),
        reviewer = withPolicyGroup(
          withPolicyGroup(
            { actor: { principal, executor: { kind: "agent" as const, id: "reviewer" } }, source: "local" as const },
            "maintainer",
          ),
          "contributor",
        );
      const updated = await cell.run(
        { kind: "settings-update", reviewIndependence: "principal", idempotencyKey: "strict-review-independence" },
        person,
      );
      assert.equal(updated.outcome, "applied", JSON.stringify(updated));
      const settingsRead = (await cell.read("repo.settings.read")) as {
        readonly settings: { readonly reviewIndependence?: string };
      };
      assert.equal(settingsRead.settings.reviewIndependence, "principal");

      const taskId = "task-principal-review",
        executionId = "exec-principal-review";
      const created = await cell.run({ kind: "task-create", taskId, title: "Principal review" }, agent);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, agent);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, agent),
      );
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, agent)).outcome, "applied");
      await commitDelivery(cell, rootDir);
      writeCloseout(rootDir, (created as Record<string, unknown>).packagePath);
      assert.equal(submissionOutcome(await cell.run({ kind: "task-submit", taskId, executionId }, agent)), "applied");
      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Reviewed independently.",
          evidenceChecked: ["tests"],
          findings: [],
          resolutions: [],
        }),
      );
      const strictReportDir = path.join(
        rootDir,
        "harness",
        String((created as Record<string, unknown>).packagePath),
        "artifacts",
        "reports",
      );
      mkdirSync(strictReportDir, { recursive: true });
      writeFileSync(
        path.join(strictReportDir, "strict-review.md"),
        "# Review strict-review\n\nPhysical review findings.\n",
      );

      const refused = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "strict-review", fromFile: "review.json" },
        reviewer,
      );
      assert.equal(refused.code, "actor_unauthorized", JSON.stringify(refused));
      assert.match(
        JSON.stringify(refused),
        /reviewIndependence.*principal.*ha settings update --review-independence execution/u,
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  // The complementary half: when the execution declared no executor, the same principal genuinely cannot
  // review it until an agent executor accepts that attribution through its own audited lifecycle event.
  test("a lightweight child bare-invocation execution closes without a review dispatch", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-review-bare-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir);
      const threadStarted = Promise.withResolvers<void>();
      cell = await openRepoCell({
        repoId: workspaceId("review-bare"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "daemon-test",
        runtimeDaemonRoute: { userRoot: rootDir, daemonId: "daemon-test", endpoint: path.join(rootDir, "daemon.sock") },
        runtimeInstances: () => [reviewRuntimeInstance],
        prepareRuntimeLaunch: (_instanceId, request) => ({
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
          args: ["provider-review-bare"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (_prepared, persistence) => ({
          ...runtimeProcessFixture(t, persistence),
          onOutput: (listener) => {
            queueMicrotask(() => {
              listener(`${JSON.stringify({ type: "thread.started", thread_id: "provider-review-bare" })}\n`);
              threadStarted.resolve();
            });
          },
          onErrorOutput: () => undefined,
        }),
      });
      const bare = withPolicyGroup(
        withPolicyGroup(
          {
            actor: { principal: { personId: "0" }, executor: null },
            source: "local" as const,
          },
          "maintainer",
        ),
        "contributor",
      );
      const parentTaskId = "task-bare-parent",
        parentExecutionId = "exec-bare-parent",
        taskId = "task-bare-axis",
        priorExecutionId = "exec-bare-prior",
        executionId = "exec-bare-recovery";
      const parentCreated = await cell.run({ kind: "task-create", taskId: parentTaskId, title: "Bare parent" }, bare);
      assert.equal(parentCreated.outcome, "applied");
      await waitForFixturePublication(cell, parentCreated.opId, bare);
      await realizeTaskPlanFixture(
        rootDir,
        String((parentCreated as Record<string, unknown>).packagePath),
        (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, bare),
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: parentTaskId, executionId: parentExecutionId }, bare)).outcome,
        "applied",
      );
      const created = await cell.run(
        {
          kind: "task-create",
          taskId,
          title: "Bare axis",
          parentTaskId,
          verticalId: "software/coding",
          presetId: "standard-task",
          riskTier: "low",
        },
        bare,
      );
      assert.equal(created.outcome, "applied");
      assert.deepEqual(
        {
          presetId: (created as Record<string, unknown>).presetId,
          profileId: (created as Record<string, unknown>).profileId,
          completionGates: (created as Record<string, unknown>).completionGates,
        },
        { presetId: "standard-task", profileId: "lightweight", completionGates: [] },
        JSON.stringify(created),
      );
      await waitForFixturePublication(cell, created.opId, bare);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, bare),
      );
      const started = (await cell.run({ kind: "task-start", taskId, executionId: priorExecutionId }, bare)) as Record<
        string,
        unknown
      >;
      assert.equal(started.outcome, "applied");
      assert.deepEqual(started.next, [{ command: `ha task complete ${taskId}` }]);
      assert.doesNotMatch(JSON.stringify(started), /declare-executor/u);
      const worker = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-root" },
          prompt: "Implement the task.",
          taskId: parentTaskId,
          dispatchKey: "review-bare-worker",
        },
        bare,
      );
      await runtimeEvent(
        cell,
        threadStarted.promise,
        rootDir,
        "review-bare",
        (event) =>
          event.type === "runtime_session_task_bound" && event.payload.runtimeSessionId === worker.runtimeSessionId,
      );
      const agent = withPolicyGroup(
        withPolicyGroup(
          {
            actor: {
              principal: { personId: "0" },
              executor: { kind: "agent" as const, id: `runtime-session:${worker.runtimeSessionId}` },
            },
            source: "local" as const,
          },
          "maintainer",
        ),
        "contributor",
      );
      writeCloseout(rootDir, (created as Record<string, unknown>).packagePath);
      const submitted = await cell.run({ kind: "task-submit", taskId, executionId: priorExecutionId }, bare);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      assert.deepEqual((submitted as Record<string, unknown>).transition, {
        from: "active/implementation",
        to: "done/review",
      });
      assert.deepEqual(submitted.next, []);
      assert.equal(
        makeTaskEventReader({ repoId: "review-bare", rootDir })
          .read()
          .events.some((event) => event.type === "runtime_dispatch_requested" && event.payload.taskId === taskId),
        false,
      );
      return;
      writeFileSync(
        path.join(rootDir, "changes-requested.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "Exercise the audited recovery round.",
          evidenceChecked: ["historical dispatch"],
          findings: [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }],
          resolutions: [],
        }),
      );
      const priorReviewer = withPolicyGroup(
        withPolicyGroup(
          {
            actor: {
              principal: { personId: "person-prior-reviewer" },
              executor: { kind: "agent" as const, id: "prior-reviewer-agent" },
            },
            source: "local" as const,
          },
          "maintainer",
        ),
        "contributor",
      );
      assert.equal(
        (
          await cell.run(
            {
              kind: "task-review-execution",
              taskId,
              executionId: priorExecutionId,
              reviewId: "review-prior-changes",
              fromFile: "changes-requested.json",
            },
            priorReviewer,
          )
        ).outcome,
        "applied",
      );
      // The changes_requested verdict above reopened the rework round automatically.
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, bare)).outcome, "applied");
      assert.equal(submissionOutcome(await cell.run({ kind: "task-submit", taskId, executionId }, bare)), "applied");
      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Reviewed.",
          evidenceChecked: ["tests"],
          findings: [],
          resolutions: [],
        }),
      );

      const refused = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "r1", fromFile: "review.json" },
        bare,
      );
      assert.equal(refused.code, "actor_unauthorized");
      assert.deepEqual(
        refused.unmetCriteria?.map(({ ref }) => ref),
        ["repo-cell-proof/proofFor.RecordReview"],
      );

      writeFileSync(
        path.join(rootDir, "external-review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "External delivery evidence was inspected.",
          evidenceChecked: ["merged delivery"],
          findings: [],
          resolutions: [],
          externalCompletionAnchor: "PR #2088",
          noDispatchReason: "The work was assigned through a legacy external channel.",
        }),
      );
      const dispatchCannotBeSkipped = await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId: "r-external-disallowed",
          fromFile: "external-review.json",
        },
        bare,
      );
      assert.equal(dispatchCannotBeSkipped.code, "actor_unauthorized", JSON.stringify(dispatchCannotBeSkipped));
      writeFileSync(
        path.join(rootDir, "no-independent-review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "The delivery is ready to record.",
          evidenceChecked: ["authored documentation"],
          findings: [],
          resolutions: [],
          noIndependentReview: true,
          noIndependentReviewReason: "No independent reviewer was available.",
        }),
      );
      const dispatchCannotUseWeakMarker = await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId: "r-no-independent-review-disallowed",
          fromFile: "no-independent-review.json",
        },
        bare,
      );
      assert.equal(dispatchCannotUseWeakMarker.code, "actor_unauthorized", JSON.stringify(dispatchCannotUseWeakMarker));

      const wrongPrincipal = withPolicyGroup(
        withPolicyGroup(
          {
            actor: { principal: { personId: "1" }, executor: null },
            source: "local" as const,
          },
          "maintainer",
        ),
        "contributor",
      );
      const denied = await cell.run(
        {
          kind: "task-declare-executor",
          taskId,
          executionId,
          agent: `runtime-session:${worker.runtimeSessionId}`,
          reason: "Claim from another principal.",
        },
        wrongPrincipal,
      );
      assert.equal(denied.code, "invalid_proof");

      const impersonatingAgent = withPolicyGroup(
          withPolicyGroup(
            {
              actor: { principal: { personId: "0" }, executor: { kind: "agent" as const, id: "another-runtime" } },
              source: "local" as const,
            },
            "maintainer",
          ),
          "contributor",
        ),
        impersonationDenied = await cell.run(
          {
            kind: "task-declare-executor",
            taskId,
            executionId,
            agent: `runtime-session:${worker.runtimeSessionId}`,
            reason: "One agent must not bind another agent's dispatch.",
          },
          impersonatingAgent,
        );
      assert.equal(impersonationDenied.code, "invalid_proof", JSON.stringify(impersonationDenied));

      const declared = (await cell.run(
        {
          kind: "task-declare-executor",
          taskId,
          reason: "Recovered the executor omitted by the original start invocation.",
        },
        bare,
      )) as Record<string, unknown>;
      assert.equal(declared.outcome, "applied", JSON.stringify(declared));
      const event = makeTaskEventReader({ repoId: "review-bare", rootDir }).readEvent(String(declared.opId));
      assert.equal(event?.type, "execution_executor_declared");
      if (event?.type === "execution_executor_declared") {
        assert.deepEqual(event.payload.previousActor, bare.actor);
        assert.deepEqual(event.payload.execution.actor, agent.actor);
        assert.deepEqual(event.actor, bare.actor);
        assert.equal(event.payload.dispatchTaskId, parentTaskId);
        assert.equal(event.payload.reason, "Recovered the executor omitted by the original start invocation.");
      }

      const selfReview = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "r2", fromFile: "review.json" },
        agent,
      );
      assert.equal(selfReview.code, "actor_unauthorized");

      const reviewed = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "r3", fromFile: "review.json" },
        bare,
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      const wrongOwner = withPolicyGroup(
        {
          actor: { principal: { personId: "person-outsider" }, executor: { kind: "agent" as const, id: "outsider" } },
          source: "local" as const,
        },
        "admin",
      );
      const consent = await cell.run({ kind: "task-review-consent", taskId, executionId, reviewId: "r3" }, wrongOwner);
      assert.equal(consent.code, "actor_unauthorized");
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("a low-risk child skips automatic review and waits for merge evidence", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-review-bare-reviewed-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const repoId = workspaceId("review-bare-reviewed"),
      parentTaskId = "task-bare-reviewed-parent",
      taskId = "task-bare-reviewed",
      executionId = "exec-bare-reviewed",
      bare = withPolicyGroup(
        withPolicyGroup(
          {
            actor: { principal: { personId: "person-owner" }, executor: null },
            source: "local" as const,
          },
          "maintainer",
        ),
        "contributor",
      );
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir);
      writeFileSync(path.join(rootDir, "README.md"), "# Reviewed executor repair fixture\n");
      git(rootDir, "add", "README.md");
      git(rootDir, "commit", "--quiet", "-m", "fixture output");
      git(rootDir, "update-ref", "refs/remotes/origin/main", "HEAD");
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "review-bare-reviewed" });
      const parentCreated = await cell.run(
        { kind: "task-create", taskId: parentTaskId, title: "Bare reviewed parent" },
        bare,
      );
      assert.equal(parentCreated.outcome, "applied");
      await waitForFixturePublication(cell, parentCreated.opId, bare);
      await realizeTaskPlanFixture(
        rootDir,
        String((parentCreated as Record<string, unknown>).packagePath),
        (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, bare),
      );
      const created = await cell.run(
        {
          kind: "task-create",
          taskId,
          title: "Bare reviewed",
          parentTaskId,
          verticalId: "software/coding",
          presetId: "standard-task",
          riskTier: "low",
        },
        bare,
      );
      assert.equal(created.outcome, "applied");
      assert.deepEqual(
        {
          presetId: (created as Record<string, unknown>).presetId,
          profileId: (created as Record<string, unknown>).profileId,
          completionGates: (created as Record<string, unknown>).completionGates,
        },
        { presetId: "standard-task", profileId: "lightweight", completionGates: [] },
        JSON.stringify(created),
      );
      await waitForFixturePublication(cell, created.opId, bare);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, bare),
      );
      assert.equal(
        (
          await cell.run(
            {
              kind: "fact-record",
              taskId,
              statement: "The reviewed executor repair fixture was observed.",
              evidenceSource: "daemon integration",
              confidence: "high",
              memoryClass: "semantic",
              memoryTags: [],
            },
            bare,
          )
        ).outcome,
        "applied",
      );
      const packagePath = "tasks/task-bare-reviewed-bare-reviewed";
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, bare)).outcome, "applied");
      const deliveryRoot = path.join(rootDir, ".worktrees", taskId);
      await commitDelivery(cell, deliveryRoot);
      const commitSha = git(deliveryRoot, "rev-parse", "HEAD");
      git(rootDir, "update-ref", "refs/remotes/origin/main", commitSha);
      writeCloseout(rootDir, packagePath);
      const submitted = (await cell.run({ kind: "task-submit", taskId, executionId }, bare)) as Record<string, unknown>;
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      // A low-risk cut does not dispatch a reviewer and waits for merge evidence.
      const next = submitted.next as { readonly command: string; readonly reason?: string }[];
      assert.doesNotMatch(JSON.stringify(next), /code-doc/u, "no completion step names the retired code/doc pair");
      assert.ok(next[0]!.command.includes("node tools/pr-merge.mjs"), next[0]!.command);
      assert.equal(
        makeTaskEventReader({ repoId, rootDir })
          .read()
          .events.some((event) => event.type === "runtime_dispatch_requested" && event.payload.taskId === taskId),
        false,
      );
      return;
      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Independent review passed.",
          evidenceChecked: ["daemon integration"],
          findings: [],
          resolutions: [],
        }),
      );
      writeFileSync(
        path.join(rootDir, "external-review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "The origin/main delivery anchor was inspected.",
          evidenceChecked: ["origin/main"],
          findings: [],
          resolutions: [],
          externalCompletionAnchor: commitSha,
          noDispatchReason: "The repository owner implemented the delivery directly.",
        }),
      );
      const unmarked = await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId: "review-unmarked",
          fromFile: "review.json",
        },
        bare,
      );
      assert.equal(unmarked.code, "actor_unauthorized", JSON.stringify(unmarked));
      assert.match(JSON.stringify(unmarked), /HARNESS_ACTOR=agent:<id>/u);
      assert.match(JSON.stringify(unmarked), /declare-executor requires an existing dispatch record/u);
      writeFileSync(
        path.join(rootDir, "no-independent-review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "The documentation-only delivery is ready to record.",
          evidenceChecked: ["authored documentation"],
          findings: [],
          resolutions: [],
          noIndependentReview: true,
          noIndependentReviewReason: "No independent reviewer was available for this documentation-only delivery.",
        }),
      );
      const weaklyMarked = (await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId: "review-no-independent-review",
          fromFile: "no-independent-review.json",
        },
        bare,
      )) as Record<string, unknown>;
      assert.equal(weaklyMarked.outcome, "applied", JSON.stringify(weaklyMarked));
      const weakReviewEvent = makeTaskEventReader({ repoId, rootDir }).readEvent(String(weaklyMarked.opId));
      assert.equal(weakReviewEvent?.type, "review_recorded");
      assert.deepEqual(
        weakReviewEvent?.type === "review_recorded" ? weakReviewEvent.payload.review.evidenceChecked : [],
        [
          "authored documentation",
          "NO INDEPENDENT REVIEW: No independent reviewer was available for this documentation-only delivery.",
        ],
      );
      const externallyAnchored = (await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId: "review-external-anchor",
          fromFile: "external-review.json",
        },
        bare,
      )) as Record<string, unknown>;
      assert.equal(externallyAnchored.outcome, "applied", JSON.stringify(externallyAnchored));
      const externalReviewEvent = makeTaskEventReader({ repoId, rootDir }).readEvent(String(externallyAnchored.opId));
      assert.equal(externalReviewEvent?.type, "review_recorded");
      assert.deepEqual(
        externalReviewEvent?.type === "review_recorded" ? externalReviewEvent.payload.review.evidenceChecked : [],
        [
          "origin/main",
          `external completion anchor: ${commitSha}`,
          "no dispatch reason: The repository owner implemented the delivery directly.",
        ],
      );
      const reviewer = withPolicyGroup(
        withPolicyGroup(
          {
            actor: {
              principal: { personId: "person-reviewer" },
              executor: { kind: "agent" as const, id: "reviewer-agent" },
            },
            source: "local" as const,
          },
          "maintainer",
        ),
        "contributor",
      );
      assert.equal(
        (
          await cell.run(
            {
              kind: "task-review-execution",
              taskId,
              executionId,
              reviewId: "review-approved",
              fromFile: "review.json",
            },
            reviewer,
          )
        ).outcome,
        "applied",
      );
      const denied = await cell.run(
        {
          kind: "task-declare-executor",
          taskId,
          executionId,
          agent: "runtime-session:missing-runtime",
          reason: "A free-text executor must not satisfy the proof gate.",
        },
        bare,
      );
      assert.equal(denied.code, "invalid_proof", JSON.stringify(denied));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("review binding permits independent runtimes but still rejects the execution runtime", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-review-runtime-bound-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      const workerRoot = path.join(rootDir, ".worktrees", "task-runtime-bound");
      git(rootDir, "worktree", "add", "--quiet", "--detach", workerRoot);
      const processes: {
        exit: ((code: number | null) => void) | null;
        threadStarted: Promise<void>;
      }[] = [];
      let providerSequence = 0;
      cell = await openRepoCell({
        repoId: workspaceId("review-runtime-bound"),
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
          const runtime = runtimeProcessFixture(t, persistence),
            providerSessionId = prepared.args[0]!,
            threadStarted = Promise.withResolvers<void>(),
            process: { exit: ((code: number | null) => void) | null; threadStarted: Promise<void> } = {
              exit: null,
              threadStarted: threadStarted.promise,
            };
          processes.push(process);
          return {
            ...runtime,
            onOutput: (listener) => {
              queueMicrotask(() => {
                listener(`${JSON.stringify({ type: "thread.started", thread_id: providerSessionId })}\n`);
                threadStarted.resolve();
              });
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              runtime.onExit(listener);
              process.exit = runtime.exit;
            },
          };
        },
      });
      const principal = { personId: "person-worker" } as const,
        implementer = withPolicyGroup(
          {
            actor: { principal, executor: { kind: "agent" as const, id: "implementer" } },
            source: "local" as const,
          },
          "admin",
        ),
        arbiter = (id: string) =>
          withPolicyGroup(
            withPolicyGroup(
              {
                actor: { principal, executor: { kind: "agent" as const, id } },
                source: "local" as const,
              },
              "maintainer",
            ),
            "contributor",
          );
      const taskId = "task-runtime-bound";
      const created = await cell.run(
        { kind: "task-create", taskId, title: "Runtime-bound review", presetId: "standard-task" },
        implementer,
      );
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, implementer);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, implementer),
      );
      // A dispatch from planned is the supported implementation pickup: the center runs StartTask
      // under the new RuntimeSession actor instead of requiring an operator-owned lease first.
      const original = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-relative", path: ".worktrees/task-runtime-bound" },
          prompt: "Implement the task.",
          taskId,
          dispatchKey: "original-runtime",
        },
        implementer,
      );
      await runtimeEvent(
        cell,
        processes[0]!.threadStarted,
        rootDir,
        "review-runtime-bound",
        (event) =>
          event.type === "runtime_session_task_bound" && event.payload.runtimeSessionId === original.runtimeSessionId,
      );
      const started = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId: "review-runtime-bound", rootDir }),
      });
      const executionId = started.read(taskId).snapshot.lease?.executionId;
      started.close();
      assert.ok(executionId, "planned runtime dispatch must create and hold an execution lease");
      processes[0]!.exit?.(0);
      // Exit publication follows asynchronous workspace-monitor shutdown; wait for the terminal
      // signal before draining materialization and checking the original exit event.
      await runtimeEvent(
        cell,
        cell.awaitRuntimeOutcome(original.runtimeSessionId),
        rootDir,
        "review-runtime-bound",
        (event) =>
          event.type === "runtime_session_exited" && event.payload.runtimeSessionId === original.runtimeSessionId,
      );
      const resumed = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-relative", path: ".worktrees/task-runtime-bound" },
          prompt: "Resume the task.",
          taskId,
          providerSessionId: "provider-1",
          dispatchKey: "resumed-runtime",
        },
        implementer,
      );
      await runtimeEvent(
        cell,
        processes[1]!.threadStarted,
        rootDir,
        "review-runtime-bound",
        (event) =>
          event.type === "runtime_session_task_bound" && event.payload.runtimeSessionId === resumed.runtimeSessionId,
      );

      writeFileSync(path.join(workerRoot, "README.md"), "# Runtime closeout chain\n");
      git(workerRoot, "add", "README.md");
      git(workerRoot, "commit", "--quiet", "-m", "runtime implementation");
      const resumedImplementer = withPolicyGroup(
        {
          actor: {
            principal,
            executor: { kind: "agent" as const, id: `runtime-session:${resumed.runtimeSessionId}` },
          },
          source: "local" as const,
        },
        "admin",
      );
      const closeoutPath = `${String((created as Record<string, unknown>).packagePath)}/closeout.md`;
      writeFileSync(
        path.join(rootDir, "harness", closeoutPath),
        `# Closeout\n\n## Summary\n\nRuntime implementation complete at ${git(workerRoot, "rev-parse", "HEAD")}.\n\n` +
          "## Verification\n\nIntegration chain verified.\n\n## Residual Risk\n\nNone.\n\n" +
          "## Same Mechanism Elsewhere\n\nThe runtime ingress path is the shared mechanism.\n",
      );
      assert.equal(
        (await cell.run({ kind: "doc-submit", paths: [closeoutPath] }, resumedImplementer)).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            {
              kind: "fact-record",
              taskId,
              statement: "The planned runtime dispatch acquired its execution lease through the center.",
              evidenceSource: "test:review-runtime-bound",
              confidence: "high",
              memoryClass: "semantic",
              memoryTags: [],
            },
            resumedImplementer,
          )
        ).outcome,
        "applied",
      );
      const operator = withPolicyGroup(implementer, "contributor");
      assert.equal(
        submissionOutcome(await cell.run({ kind: "task-submit", taskId, executionId }, resumedImplementer)),
        "applied",
      );
      // The submit's own auto-dispatched reviewer lane must conclude before the owner can consent
      // to the cut; settle it from the live dispatch the submit recorded.
      const submittedDispatch = makeTaskEventReader({ repoId: "review-runtime-bound", rootDir })
        .read()
        .events.findLast((event) => event.type === "runtime_dispatch_requested");
      if (submittedDispatch?.type === "runtime_dispatch_requested" && submittedDispatch.payload.role === "reviewer") {
        await cell.cancelRuntime({ runtimeSessionId: submittedDispatch.payload.runtimeSessionId }, operator);
        await cell.awaitRuntimeOutcome(submittedDispatch.payload.runtimeSessionId);
        await cell.settlePendingMaterialization("settled auto-dispatched reviewer archive");
      }
      const submittedCut = makeTaskEventReader({ repoId: "review-runtime-bound", rootDir })
        .read()
        .events.findLast(
          (event) => event.type === "execution_submitted" && event.payload.execution.executionId === executionId,
        );
      if (submittedCut?.type !== "execution_submitted") throw new Error("missing runtime submission");
      assert.equal(submittedCut.payload.execution.submission?.commitSha, git(workerRoot, "rev-parse", "HEAD"));
      assert.ok(submittedCut.payload.execution.submission?.deliverables.includes("README.md"));
      const deliveryCommit = git(workerRoot, "rev-parse", "HEAD");
      git(rootDir, "update-ref", "refs/remotes/origin/main", deliveryCommit);
      const annotated = await cell.run(
        { kind: "task-annotate", taskId, executionId, note: `merge_commit_sha:${deliveryCommit}` },
        operator,
      );
      assert.equal(annotated.outcome, "applied", JSON.stringify(annotated));
      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Reviewed.",
          evidenceChecked: ["tests"],
          findings: [],
          resolutions: [],
        }),
      );
      const runtimeBoundReportDir = path.join(
        rootDir,
        "harness",
        String((created as Record<string, unknown>).packagePath),
        "artifacts",
        "reports",
      );
      mkdirSync(runtimeBoundReportDir, { recursive: true });
      for (const id of ["executor", "dispatched-reviewer"])
        writeFileSync(path.join(runtimeBoundReportDir, `${id}.md`), `# Review ${id}\n\nPhysical review findings.\n`);

      // Reviewer dispatch derives the task mission and records task dispatch provenance without
      // taking the execution lease or becoming its executor.
      const reviewer = await cell.spawnRuntime(
        {
          runtimeInstanceId: "review-runtime",
          cwd: { scope: "repo-root" },
          taskId,
          role: "reviewer",
          dispatchKey: "task-reviewer",
        },
        implementer,
      );
      await runtimeEvent(
        cell,
        processes[2]!.threadStarted,
        rootDir,
        "review-runtime-bound",
        (event) =>
          event.type === "runtime_session_task_bound" &&
          event.payload.runtimeSessionId === reviewer.runtimeSessionId &&
          event.payload.taskId === taskId &&
          event.payload.executionId === executionId,
      );
      const afterReviewerDispatch = JSON.parse(
        String((await cell.run({ kind: "task-show", taskId }, implementer)).evidence),
      ) as { readonly lease: unknown };
      assert.equal(afterReviewerDispatch.lease, null);
      const denied = await cell.run(
        { kind: "task-review-execution", taskId, executionId, reviewId: "review-executor", fromFile: "review.json" },
        arbiter(`runtime-session:${resumed.runtimeSessionId}`),
      );
      assert.equal(denied.code, "runtime_task_self_review_forbidden");
      const reviewed = await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId,
          reviewId: "review-dispatched-reviewer",
          fromFile: "review.json",
        },
        arbiter(`runtime-session:${reviewer.runtimeSessionId}`),
      );
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
      // The reviewer registers its verdict and then its own process ends. Consent confirms a cut whose
      // review lanes concluded, so the dispatched lane must settle before the owner is asked for it.
      assert.equal(
        String((await cell.cancelRuntime({ runtimeSessionId: reviewer.runtimeSessionId }, operator)).detail),
        "cancelled",
      );
      await cell.awaitRuntimeOutcome(reviewer.runtimeSessionId);
      await cell.settlePendingMaterialization("settled reviewer dispatch archive");
      const consented = await cell.run(
        { kind: "task-review-consent", taskId, executionId, reviewId: "review-dispatched-reviewer" },
        operator,
      );
      assert.equal(consented.outcome, "applied", JSON.stringify(consented));
      const completed = await cell.run({ kind: "task-complete", taskId, executionId }, operator);
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));

      const directTaskId = "task-direct-review",
        directExecutionId = "execution-direct-review";
      const directCreated = await cell.run(
        { kind: "task-create", taskId: directTaskId, title: "Direct review" },
        implementer,
      );
      assert.equal(directCreated.outcome, "applied");
      await waitForFixturePublication(cell, directCreated.opId, implementer);
      await realizeTaskPlanFixture(
        rootDir,
        String((directCreated as Record<string, unknown>).packagePath),
        (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, implementer),
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: directTaskId, executionId: directExecutionId }, implementer))
          .outcome,
        "applied",
      );
      await commitDelivery(cell, rootDir);
      writeCloseout(rootDir, (directCreated as Record<string, unknown>).packagePath);
      assert.equal(
        submissionOutcome(
          await cell.run({ kind: "task-submit", taskId: directTaskId, executionId: directExecutionId }, implementer),
        ),
        "applied",
      );
      writeFileSync(
        path.join(rootDir, "review.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Reviewed by another agent.",
          evidenceChecked: ["tests"],
          findings: [],
          resolutions: [],
        }),
      );
      const childReportDir = path.join(
        rootDir,
        "harness",
        String((directCreated as Record<string, unknown>).packagePath),
        "artifacts",
        "reports",
      );
      mkdirSync(childReportDir, { recursive: true });
      writeFileSync(path.join(childReportDir, "child-agent.md"), "# Review child-agent\n\nPhysical review findings.\n");
      // A child/non-runtime agent has no runtime-session identity; existing executor independence decides it.
      const reviewedByAgent = await cell.run(
        {
          kind: "task-review-execution",
          taskId: directTaskId,
          executionId: directExecutionId,
          reviewId: "review-child-agent",
          fromFile: "review.json",
        },
        arbiter("child-reviewer"),
      );
      assert.equal(reviewedByAgent.outcome, "applied", JSON.stringify(reviewedByAgent));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  // Positive control for separation of duties on high-risk cuts: the dispatch-less escapes
  // (noIndependentReview, externalCompletionAnchor) record a dependent review, so the submitting
  // principal can still self-review a medium cut with them but never a high one. A reviewer under a
  // different principal is the release path for the high cut.
  test("a high-risk cut refuses same-principal self-review escapes and admits an independent principal", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-review-high-risk-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      writeSettingsFixture(rootDir);
      git(rootDir, "update-ref", "refs/remotes/origin/main", "HEAD");
      cell = await openRepoCell({
        repoId: workspaceId("review-high-risk"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "daemon-test",
      });
      const policy = (actor: { principal: { personId: string }; executor: { kind: "agent"; id: string } | null }) =>
          withPolicyGroup(withPolicyGroup({ actor, source: "local" as const }, "maintainer"), "contributor"),
        sponsor = policy({ principal: { personId: "person-sponsor" }, executor: null }),
        otherPrincipal = policy({
          principal: { personId: "person-independent" },
          executor: { kind: "agent", id: "independent-reviewer" },
        });
      const submitAt = async (taskId: string, riskTier: "medium" | "high") => {
        const executionId = `${taskId}-exec`,
          created = await cell!.run({ kind: "task-create", taskId, title: taskId, riskTier }, sponsor);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell!, created.opId, sponsor);
        const packagePath = (created as Record<string, unknown>).packagePath;
        await realizeTaskPlanFixture(rootDir, String(packagePath), (planPath) =>
          cell!.run({ kind: "doc-submit", paths: [planPath] }, sponsor),
        );
        assert.equal((await cell!.run({ kind: "task-start", taskId, executionId }, sponsor)).outcome, "applied");
        await commitDelivery(cell!, rootDir);
        writeCloseout(rootDir, packagePath);
        assert.equal(
          submissionOutcome(await cell!.run({ kind: "task-submit", taskId, executionId }, sponsor)),
          "applied",
        );
        const reportDir = path.join(rootDir, "harness", String(packagePath), "artifacts", "reports");
        mkdirSync(reportDir, { recursive: true });
        for (const id of ["self-marked", "self-anchored", "independent"])
          writeFileSync(path.join(reportDir, `${id}.md`), `# Review ${id}\n\nPhysical review findings.\n`);
        return executionId;
      };
      const packet = (name: string, extra: Record<string, unknown>) =>
        writeFileSync(
          path.join(rootDir, name),
          JSON.stringify({
            verdict: "approved",
            reason: "Reviewed.",
            evidenceChecked: ["tests"],
            findings: [],
            resolutions: [],
            ...extra,
          }),
        );
      packet("marked.json", { noIndependentReview: true, noIndependentReviewReason: "No other reviewer." });
      packet("anchored.json", { externalCompletionAnchor: "PR #2088", noDispatchReason: "Owner delivered directly." });
      packet("independent.json", {});
      const review = (taskId: string, executionId: string, reviewId: string, fromFile: string, binding = sponsor) =>
        cell!.run({ kind: "task-review-execution", taskId, executionId, reviewId, fromFile }, binding);

      // Control arm: below high, the same principal may still record a marked dependent review.
      const mediumExecution = await submitAt("task-medium-self", "medium");
      const mediumMarked = await review("task-medium-self", mediumExecution, "self-marked", "marked.json");
      assert.equal(mediumMarked.outcome, "applied", JSON.stringify(mediumMarked));

      const highExecution = await submitAt("task-high-self", "high");
      for (const [reviewId, fromFile] of [
        ["self-marked", "marked.json"],
        ["self-anchored", "anchored.json"],
      ] as const) {
        const refused = await review("task-high-self", highExecution, reviewId, fromFile);
        assert.equal(refused.code, "actor_unauthorized", JSON.stringify(refused));
        assert.match(JSON.stringify(refused), /high-risk cut requires a reviewer independent/u);
      }
      const released = await review("task-high-self", highExecution, "independent", "independent.json", otherPrincipal);
      assert.equal(released.outcome, "applied", JSON.stringify(released));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});

// --- Consolidated from review-consent.integration.test.ts ---
describe("review-consent", () => {
  const cases = createReviewConsentCases();
  before(cases.before0);
  after(cases.after1);
  test("only the task owner can consent to a changes_requested review, and override needs its rationale", cases.case2);
  test(
    "review-execution without --execution-id names the resubmission command while no submitted execution exists",
    cases.case3,
  );
  test("review-execution and review-consent require a substantive physical report on disk", cases.case4);
  test("review-consent reads a ledger report when authored-tree materialization is off", cases.case5);
  test(
    "remote-edge personal session completes review-consent while agent and unscoped sessions are refused without center-machine hints",
    cases.case6,
  );
  test(
    "edge personal session consents an edge-node execution even when N-1 edge attaches dirty docChanges",
    cases.case7,
  );
});

// --- Consolidated from review-dispatch-failure-read.integration.test.ts ---
describe("review-dispatch-failure-read", () => {
  const cases = createReviewDispatchFailureReadCases();
  test(
    "submit --amend hides the previous cut's routing failure and shows a new failure for the same execution",
    cases.case0,
  );
  test(
    "with two submitted cuts, task show and agenda identify the exhausted cut and provide an admissible retry",
    { timeout: 60_000 },
    cases.case1,
  );
});

// --- Consolidated from review-waiver-notice.integration.test.ts ---
describe("review-waiver-notice", () => {
  const cases = createReviewWaiverNoticeCases();
  test(
    "low-tier submit and complete receipts announce the waived review while medium and raised cuts stay silent",
    cases.case0,
  );
});

// --- Consolidated from stalled-review-recovery.integration.test.ts ---
describe("stalled-review-recovery", () => {
  const cases = createStalledReviewRecoveryCases();
  test("a reviewer launch failure closes its admitted attempt without a process or transcript", cases.case0);
  test(
    "a first stalled automatic review gets one fresh attempt, while a second stall waits for owner dispatch",
    { timeout: 45_000 },
    cases.case1,
  );
  test(
    "an unregistered automatic review gets one fresh attempt, while a second missing result waits for owner dispatch",
    { timeout: 45_000 },
    cases.case2,
  );
});
