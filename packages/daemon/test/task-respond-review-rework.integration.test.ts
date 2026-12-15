// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeTaskEventReader } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { waitForFixturePublication, acceptedWorkDecision } from "./repo-settings.fixture.ts";
import { openGoldenBootstrappedRepoCell as openRepoCell } from "./fixtures/task-golden-cell.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import {
  createMultiVendorHarness,
  latestReviewerDispatchFor,
  multiVendorReviewerOwner,
} from "./fixtures/reviewer-cross-vendor-lru.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { fixture, owner, taskId, executionId, reviewerExecutionBinding } from "./task-completion-review.fixture.ts";
import { readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  submissionDigest,
  type AgentRuntimeEventV1,
  type ReviewV1,
  classifyTextualArtifactPath,
  sha256Bytes,
  sha256Text,
} from "@harness-anything/kernel";
import { readRuntimeExecutionPrincipal } from "../src/daemon-host/runtime-execution-credential.ts";
import { runFleetTaskCommandClient, runFleetUploadClient } from "../src/daemon-host/fleet/peer.ts";
import { applyFleetMirrorCut, locateFleetMirrorView } from "../src/daemon-host/fleet-edge-mirror.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";

describe("task-respond-review-rework.integration.test.ts", () => {
  const RESPONSE_VALIDATOR = "task-lifecycle-review-transitions/respondReview.validate",
    RESPONSE_PROOF = "repo-cell-proof/proofFor.RespondReview";

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  function initRepo(rootDir: string): void {
    cloneGoldenGitRepo(rootDir, { variant: "basic" });
    writeFileSync(path.join(rootDir, "README.md"), "# Lifecycle fixture delivery\n");
    git(rootDir, "add", "README.md");
    git(rootDir, "commit", "--quiet", "-m", "fixture delivery");
    git(rootDir, "tag", "fixture-delivery");
  }

  function writeCloseout(rootDir: string, taskId: string, packagePath: unknown, round: string): void {
    const body =
        `# Closeout\n\n## Summary\n\nRound ${round} delivers ${git(rootDir, "rev-parse", "fixture-delivery")}.\n\n` +
        "## Verification\n\nIntegration assertions exercise the rework response round.\n\n" +
        "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nShared lifecycle response guard.\n",
      packageRoot = String(packagePath),
      worktree = path.join(rootDir, ".worktrees", taskId),
      roots = [rootDir, ...(existsSync(path.join(worktree, "harness", packageRoot)) ? [worktree] : [])];
    for (const root of roots) {
      const closeout = path.join(root, "harness", packageRoot, "closeout.md");
      mkdirSync(path.dirname(closeout), { recursive: true });
      writeFileSync(closeout, body);
      if (round === "two") {
        const evidence = path.join(path.dirname(closeout), "artifacts", "original-service-evidence.log");
        mkdirSync(path.dirname(evidence), { recursive: true });
        writeFileSync(
          evidence,
          "2026-11-06T11:00:00Z principal=person-respond-owner executor=owner-coordinator " +
            "method=GET endpoint=/projects/42 authorization=repository.read status=200\n",
        );
      }
    }
  }

  function writeReviewReport(rootDir: string, packagePath: unknown, reviewId: string, body?: string): void {
    const stem = reviewId.startsWith("review-") ? reviewId.slice("review-".length) : reviewId,
      report = path.join(rootDir, "harness", String(packagePath), "artifacts", "reports", `${stem}.md`);
    mkdirSync(path.dirname(report), { recursive: true });
    writeFileSync(report, body ?? `# Review ${reviewId}\n\nIndependent review findings recorded.\n`);
  }

  function binding(executorId: string, personId = "person-respond-owner") {
    return withPolicyGroup(
      {
        actor: { principal: { personId }, executor: { kind: "agent" as const, id: executorId } },
        source: "local" as const,
      },
      "admin",
    );
  }

  function respondAction(taskId: string, executionId: string, responses: readonly Record<string, unknown>[]) {
    return {
      kind: "task-respond-review",
      taskId,
      executionId,
      jsonInput: JSON.stringify({ responses }),
    } as const;
  }

  const findingResponse = (reviewId: string, findingId: string, disposition: "adopt" | "rebut" = "adopt") => ({
    reviewId,
    findingId,
    disposition,
    rationale: "The second cut addresses the blocking review finding.",
  });

  test("a returned cut registers its response and re-freezes the delivery for the next review", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-respond-rework-")),
      repoId = workspaceId("respond-rework"),
      taskId = "task-respond-rework",
      firstExecutionId = "exec-respond-r1",
      secondExecutionId = "exec-respond-r2",
      reviewId = "review-respond-r1",
      owner = binding("respond-worker"),
      reviewer = binding("respond-reviewer", "person-respond-reviewer");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      // The real writer runs in a worker thread, which copies its environment at open.
      // Give that worker its own Git trace before opening it; later parent mocks/env edits cannot observe it.
      const workerTrace = path.join(rootDir, "submit-git.trace"),
        savedTrace = process.env.GIT_TRACE;
      process.env.GIT_TRACE = workerTrace;
      try {
        cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "respond-rework" });
      } finally {
        if (savedTrace === undefined) delete process.env.GIT_TRACE;
        else process.env.GIT_TRACE = savedTrace;
      }
      const store = () => makeTaskEventReader({ repoId, rootDir }),
        created = await cell.run(
          { kind: "task-create", taskId, title: "Respond rework", presetId: "standard-task" },
          owner,
        );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, owner);
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
      );

      // Round 0: the cut that gets returned.
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: firstExecutionId }, owner)).outcome,
        "applied",
      );
      writeCloseout(rootDir, taskId, packagePath, "one");
      assert.equal(
        (await cell.run({ kind: "task-submit", taskId, executionId: firstExecutionId }, owner)).outcome,
        "applied",
      );
      writeFileSync(
        path.join(rootDir, "review-changes.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "The verification claim needs a second pass.",
          evidenceChecked: ["closeout"],
          findings: [{ findingId: "F1", blocking: true, text: "The closeout does not show the verification run." }],
          resolutions: [],
        }),
      );
      writeReviewReport(rootDir, packagePath, reviewId);
      const returned = await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId: firstExecutionId,
          reviewId,
          fromFile: "review-changes.json",
        },
        reviewer,
      );
      assert.equal(returned.outcome, "applied", JSON.stringify(returned));
      const returnedEvent = store().readEvent(String(returned.opId));
      if (returnedEvent?.type !== "review_recorded") throw new Error("returned review event missing");
      assert.equal(returnedEvent.payload.task.iteration, 1);

      // dec_5DBF5F2B I3: a new executor may answer for the current leased round; sharing the
      // principal does not let the previous worker keep responding under its old identity.
      const currentWorker = binding("respond-worker-r2");
      // Round 1: rework, then answer the blocking finding.
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: secondExecutionId }, currentWorker)).outcome,
        "applied",
      );
      const staleResponse = await cell.run(
        respondAction(taskId, secondExecutionId, [findingResponse(reviewId, "F1")]),
        owner,
      );
      assert.equal(staleResponse.outcome, "op_rejected", JSON.stringify(staleResponse));
      assert.equal(staleResponse.code, "actor_unauthorized", JSON.stringify(staleResponse));
      // A response that names a finding the review never recorded is the one rejection the worker can
      // still reach here. The receipt must carry that sentence: the invocation criterion is a place to
      // attribute a failure, never a replacement for the failure's reason.
      const unknownFinding = await cell.run(
        respondAction(taskId, secondExecutionId, [
          { ...findingResponse(reviewId, "F2"), disposition: "adopt" as const },
        ]),
        currentWorker,
      );
      assert.equal(unknownFinding.outcome, "op_rejected", JSON.stringify(unknownFinding));
      assert.equal(unknownFinding.code, "invalid_transition", JSON.stringify(unknownFinding));
      assert.match(
        String(unknownFinding.rejectionExplanation),
        new RegExp(`blocking finding ${reviewId}/F2 does not exist`, "u"),
      );
      assert.deepEqual(
        unknownFinding.unmetCriteria?.map(({ ref }) => ref),
        [RESPONSE_VALIDATOR],
        JSON.stringify(unknownFinding),
      );

      // Exercise the real writer with dirty documents: refusal must precede both Git and
      // doc-submit. Inspect actual process calls and accepted document events, never elapsed time.
      await t.test("missing blocking responses reject before Git or doc-submit", async (probe) => {
        assert.equal(
          (created as Record<string, unknown>).outputShape,
          "repository-diff",
          "exercise the Git delivery path",
        );
        await cell.settlePendingMaterialization("submit preflight trace baseline");
        writeCloseout(rootDir, taskId, packagePath, "two");
        const reader = store(),
          before = reader.read().events.length,
          trace = workerTrace,
          previousTrace = process.env.GIT_TRACE;
        probe.after(() => reader.drain());
        process.env.GIT_TRACE = trace;
        let refused: Awaited<ReturnType<typeof cell.run>>;
        try {
          git(rootDir, "rev-parse", "HEAD");
          assert.match(
            readFileSync(trace, "utf8"),
            /built-in: git rev-parse/u,
            "the observer records a real Git process",
          );
          writeFileSync(trace, "");
          refused = await cell.run({ kind: "task-submit", taskId, executionId: secondExecutionId }, currentWorker);
        } finally {
          if (previousTrace === undefined) delete process.env.GIT_TRACE;
          else process.env.GIT_TRACE = previousTrace;
        }
        const calls = readFileSync(trace, "utf8").trim();
        const documentCalls = reader
          .read()
          .events.slice(before)
          .filter((event) => event.type === "documents_written");
        probe.diagnostic(
          JSON.stringify({
            gitCalls: calls,
            documentEvents: documentCalls.map(({ type }) => type),
            code: refused.code,
            rejectionExplanation: refused.rejectionExplanation,
            nextActions: refused.nextActions,
          }),
        );
        assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
        assert.equal(refused.code, "invalid_transition");
        assert.equal(
          refused.rejectionExplanation,
          `submission must include exactly one response for blocking finding ${reviewId}/F1`,
        );
        assert.deepEqual(
          refused.unmetCriteria?.map(({ ref }) => ref),
          ["task-lifecycle-command-transitions/submit.validate"],
        );
        assert.deepEqual(refused.nextActions, [
          `ha task release ${taskId} [--reason <reason>]`,
          `ha task transition ${taskId} <planned|active|blocked|in_review|done|cancelled> [--reason <reason>] [--force]`,
          `ha task respond-review ${taskId} --execution-id <execution-id> [--from-file <from-file>] [--json-input <json|@->]`,
          `ha task transfer-owner ${taskId} --to <to> --rationale <rationale>`,
        ]);
        assert.equal(calls, "", "rejected submit must not start any Git child process");
        assert.deepEqual(documentCalls, [], "rejected submit must not run doc-submit on dirty documents");
      });

      const correctedResponse = {
          ...findingResponse(reviewId, "F1"),
          rationale:
            "Attribution correction: owner-coordinator performed read-only GET /projects/42; " +
            "see artifacts/original-service-evidence.log for time, actor and authorization (asserted; verify the original).",
        },
        responded = await cell.run(respondAction(taskId, secondExecutionId, [correctedResponse]), currentWorker);
      assert.equal(responded.outcome, "applied", JSON.stringify(responded));
      const respondedEvent = store().readEvent(String(responded.opId));
      if (respondedEvent?.type !== "task_review_responded") throw new Error("response event missing");
      assert.deepEqual(respondedEvent.actor, currentWorker.actor);
      assert.deepEqual(respondedEvent.payload.responses[0]!.actor, currentWorker.actor);
      assert.equal(respondedEvent.payload.responses[0]!.rationale, correctedResponse.rationale);
      assert.deepEqual(
        respondedEvent.payload.responses.map(({ reviewId: review, findingId, disposition }) => ({
          review,
          findingId,
          disposition,
        })),
        [{ review: reviewId, findingId: "F1", disposition: "adopt" }],
      );

      // The resubmission freezes the response into the new cut, so the re-review can verify it.
      writeCloseout(rootDir, taskId, packagePath, "two");
      const resubmitted = await cell.run(
        { kind: "task-submit", taskId, executionId: secondExecutionId },
        currentWorker,
      );
      assert.equal(resubmitted.outcome, "applied", JSON.stringify(resubmitted));
      const submittedEvent = store().readEvent(String(resubmitted.opId));
      if (submittedEvent?.type !== "execution_submitted") throw new Error("resubmission event missing");
      assert.equal(
        submittedEvent.payload.execution.submission?.reviewResponses?.[0]!.rationale,
        correctedResponse.rationale,
      );
      assert.ok(
        submittedEvent.payload.execution.submission?.artifacts?.some(({ path: artifact }) =>
          artifact.endsWith("/artifacts/original-service-evidence.log"),
        ),
        "the re-review cut freezes the original service evidence referenced by the attribution correction",
      );
      assert.deepEqual(
        submittedEvent.payload.execution.submission?.reviewResponses?.map(({ reviewId: review, findingId }) => ({
          review,
          findingId,
        })),
        [{ review: reviewId, findingId: "F1" }],
      );
      const shown = await cell.run({ kind: "task-show", taskId }, currentWorker);
      assert.equal(shown.outcome, "applied", JSON.stringify(shown));
      const attribution = JSON.parse(shown.evidence).reviewAttribution;
      assert.equal(attribution.schema, "task-review-attribution/v1");
      const responseAction = attribution.actions.find(
        (row: { action: string }) => row.action === "task_review_responded",
      );
      assert.deepEqual(responseAction.actor, currentWorker.actor);
      assert.equal(responseAction.executionId, secondExecutionId);
      const reviewAction = attribution.actions.find((row: { action: string }) => row.action === "review_recorded");
      assert.deepEqual(reviewAction.actor, reviewer.actor);
      assert.equal(reviewAction.executionId, null, "the reviewed cut does not make the reviewer its worker");

      writeFileSync(
        path.join(rootDir, "review-approved.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "The second cut answers the blocking finding.",
          evidenceChecked: ["closeout", "review response"],
          findings: [],
          resolutions: [],
        }),
      );
      writeReviewReport(rootDir, packagePath, "review-respond-r2");
      const reReviewed = await cell.run(
        {
          kind: "task-review-execution",
          taskId,
          executionId: secondExecutionId,
          reviewId: "review-respond-r2",
          fromFile: "review-approved.json",
        },
        reviewer,
      );
      assert.equal(reReviewed.outcome, "applied", JSON.stringify(reReviewed));
      const reReviewEvent = store().readEvent(String(reReviewed.opId));
      if (reReviewEvent?.type !== "review_recorded") throw new Error("re-review event missing");
      assert.deepEqual(
        {
          execution: reReviewEvent.payload.review.executionId,
          iteration: reReviewEvent.payload.review.iteration,
          verdict: reReviewEvent.payload.review.verdict,
        },
        { execution: secondExecutionId, iteration: 1, verdict: "approved" },
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("a response rejected for its actor proof names that proof criterion instead of an invalid store", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-respond-proof-")),
      repoId = workspaceId("respond-proof"),
      taskId = "task-respond-proof",
      executionId = "exec-respond-proof",
      reviewId = "review-respond-proof";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "respond-proof" });
      const owner = binding("respond-proof-worker"),
        reviewer = binding("respond-proof-reviewer", "person-respond-proof-reviewer"),
        created = await cell.run({ kind: "task-create", taskId, title: "Respond proof" }, owner);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, owner);
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, owner),
      );
      assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, owner)).outcome, "applied");
      writeCloseout(rootDir, taskId, packagePath, "one");
      assert.equal((await cell.run({ kind: "task-submit", taskId, executionId }, owner)).outcome, "applied");
      writeFileSync(
        path.join(rootDir, "review-changes.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "Returned for a second round.",
          evidenceChecked: ["closeout"],
          findings: [{ findingId: "F1", blocking: true, text: "Address the verification gap." }],
          resolutions: [],
        }),
      );
      writeReviewReport(rootDir, packagePath, reviewId);
      assert.equal(
        (
          await cell.run(
            { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: "review-changes.json" },
            reviewer,
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId, executionId: "exec-respond-proof-r2" }, owner)).outcome,
        "applied",
      );

      // Same task, same review, but no lease for this executor: the proof criterion is what failed, so
      // that is what the receipt has to name.
      const unauthorized = await cell.run(
        respondAction(taskId, "exec-respond-proof-r2", [findingResponse(reviewId, "F1")]),
        binding("respond-proof-outsider", "person-respond-proof-outsider"),
      );
      assert.equal(unauthorized.outcome, "op_rejected", JSON.stringify(unauthorized));
      assert.equal(unauthorized.code, "actor_unauthorized", JSON.stringify(unauthorized));
      assert.deepEqual(
        unauthorized.unmetCriteria?.map(({ ref }) => ref),
        [RESPONSE_PROOF],
        JSON.stringify(unauthorized),
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test(
    "same-task rework keeps non-resume reviewer instance/model across intervening tasks and falls back when disabled",
    { timeout: 90_000 },
    async () => {
      const h = await createMultiVendorHarness(),
        actorOwner = multiVendorReviewerOwner;
      try {
        await h.installAgents();

        // Task 1 R1: impl on agy-1 (google) -> picks non-resume deepseek-1; settles without providerSessionId.
        const t1 = await h.createAndImplementTask("task-v1", "exe-v1-1", "agy-1", "impl-v1-1");
        await h.submitCut("task-v1", "exe-v1-1");
        const r1 = latestReviewerDispatchFor(h, "task-v1");
        assert.equal(r1.payload.instanceId, "deepseek-1");
        assert.equal(r1.payload.definitionSnapshot?.model, "deepseek-v4.1-flash");
        await h.recordReviewVerdict(
          "task-v1",
          t1.packagePath,
          "exe-v1-1",
          r1.payload.dispatchId,
          r1.payload.runtimeSessionId,
          "changes_requested",
        );
        await h.settleLast(r1.payload.runtimeSessionId, { bindSession: false });

        // Intervening Task 2 touches codex-1 recency without disturbing Task 1's rework affinity.
        const t2 = await h.createAndImplementTask("task-v2", "exe-v2-1", "agy-1", "impl-v2-1");
        await h.submitCut("task-v2", "exe-v2-1");
        const r2 = latestReviewerDispatchFor(h, "task-v2");
        assert.equal(r2.payload.instanceId, "codex-1");
        await h.recordReviewVerdict(
          "task-v2",
          t2.packagePath,
          "exe-v2-1",
          r2.payload.dispatchId,
          r2.payload.runtimeSessionId,
          "approved",
        );
        await h.settleLast(r2.payload.runtimeSessionId, { bindSession: true });

        // Round 2 rework on Task 1 (non-resume deepseek-1) preserves round 1 instance & model.
        assert.equal(
          (await h.cell.run({ kind: "task-start", taskId: "task-v1", executionId: "exe-v1-2" }, actorOwner)).outcome,
          "applied",
        );
        await h.submitCut("task-v1", "exe-v1-2");
        const r1Round2 = latestReviewerDispatchFor(h, "task-v1");
        assert.equal(r1Round2.payload.instanceId, "deepseek-1");
        assert.equal(r1Round2.payload.definitionSnapshot?.model, "deepseek-v4.1-flash");
        assert.equal(r1Round2.payload.resumedFromDispatchId, undefined);
        await h.recordReviewVerdict(
          "task-v1",
          t1.packagePath,
          "exe-v1-2",
          r1Round2.payload.dispatchId,
          r1Round2.payload.runtimeSessionId,
          "changes_requested",
        );
        await h.settleLast(r1Round2.payload.runtimeSessionId, { bindSession: false });

        // Disable deepseek-1 -> Round 3 rework on Task 1 falls back cleanly to ready pool (codex-1).
        h.instanceState["deepseek-1"] = false;
        assert.equal(
          (await h.cell.run({ kind: "task-start", taskId: "task-v1", executionId: "exe-v1-3" }, actorOwner)).outcome,
          "applied",
        );
        await h.submitCut("task-v1", "exe-v1-3");
        const r1Round3 = latestReviewerDispatchFor(h, "task-v1");
        assert.equal(r1Round3.payload.instanceId, "codex-1");
        assert.equal(r1Round3.payload.definitionSnapshot?.model, "gpt-5.4");
        await h.recordReviewVerdict(
          "task-v1",
          t1.packagePath,
          "exe-v1-3",
          r1Round3.payload.dispatchId,
          r1Round3.payload.runtimeSessionId,
          "approved",
        );
        await h.settleLast(r1Round3.payload.runtimeSessionId, { bindSession: false });
      } finally {
        await h.close();
      }
    },
  );

  describe("task-rework-instance-resolution", () => {
    type Receipt = Record<string, unknown>;

    test("a rework agent override resolves the declared runtime kind instead of pinning the previous instance", async () => {
      const f = await fixture(false, true, false, false, false, {
        autoSubmit: false,
        autoProviderSession: true,
        extraRuntimeKinds: [
          { instanceId: "agy-li", kindId: "agy", providerId: "google", model: "agy-model" },
          {
            instanceId: "deepseek-harness-li",
            kindId: "deepseek-harness",
            providerId: "deepseek",
            model: "deepseek-v4.1-flash",
          },
        ],
      });
      try {
        for (const declaration of [
          {
            schema: "agent-declaration/v1",
            id: "agy-worker",
            name: "Agy worker",
            instructions: "Implement the first cut on the agy runtime.",
            runtimes: [{ type: "agy", model: "agy-model" }],
            role: "worker",
          },
          {
            schema: "agent-declaration/v1",
            id: "deepseek-worker",
            name: "DeepSeek worker",
            instructions: "Implement the returned cut on the declared DeepSeek runtime.",
            runtimes: [{ type: "deepseek-harness", model: "deepseek-v4.1-flash" }],
            role: "worker",
          },
        ]) {
          const installed = await f.run({ kind: "agent-install", declaration });
          assert.equal(installed.outcome, "applied", JSON.stringify(installed));
        }

        const worker = await f.cell().spawnRuntime(
          {
            agentId: "agy-worker",
            role: "worker",
            taskId,
            runtimeInstanceId: "agy-li",
            model: "agy-model",
            dispatchKey: "task-rework-kind-source",
            prompt: "Implement the first cut.",
          },
          owner,
        );
        assert.equal(worker.outcome, "applied", JSON.stringify(worker));
        const source = f
          .events()
          .find(
            (event) =>
              event.type === "runtime_dispatch_requested" && event.payload.dispatchKey === "task-rework-kind-source",
          );
        assert.ok(source?.type === "runtime_dispatch_requested");
        assert.equal(source.payload.agentId, "agy-worker");
        assert.equal(readDispatchStream(f.root, source.payload.dispatchId)?.header?.instanceId, "agy-li");

        const workerBinding = withPolicyGroup(
          {
            actor: {
              principal: owner.actor.principal,
              executor: { kind: "agent" as const, id: `runtime-session:${source.payload.runtimeSessionId}` },
            },
            source: "local" as const,
          },
          "contributor",
        );
        assert.equal((await f.submit(executionId, workerBinding)).outcome, "applied");

        const returned = (await f.run({
          kind: "task-rework",
          taskId,
          reason: "Move the returned cut to the agent that declares the DeepSeek runtime.",
          agentId: "deepseek-worker",
        })) as Receipt;
        assert.equal(returned.outcome, "applied", JSON.stringify(returned));
        assert.equal((returned.continuation as Receipt | undefined)?.outcome, "applied", JSON.stringify(returned));

        const continuation = f
          .events()
          .filter(
            (event) =>
              event.type === "runtime_dispatch_requested" &&
              event.payload.taskId === taskId &&
              event.payload.role !== "reviewer",
          )
          .at(-1);
        assert.equal(continuation?.type, "runtime_dispatch_requested", JSON.stringify(returned));
        assert.equal(continuation.payload.agentId, "deepseek-worker");
        const header = readDispatchStream(f.root, continuation.payload.dispatchId)?.header;
        assert.equal(header?.instanceId, "deepseek-harness-li");
        assert.equal(header?.kindId, "deepseek-harness");
        assert.equal(header?.model, "deepseek-v4.1-flash");
      } finally {
        await f.close();
      }
    });

    test("reviewer dispatches use the same project interception launch port", async () => {
      const global = { id: "global", pattern: "npm publish" },
        reviewerRule = { id: "reviewer", agent: "closeout-reviewer", pattern: "git push" },
        f = await fixture(false, true, false, false, false, {
          autoSubmit: false,
          commandInterceptions: [global, reviewerRule],
        });
      try {
        await f.install();
        await f.submit();
        assert.deepEqual(f.launches.at(-1)?.commandInterceptions, [global, reviewerRule]);
      } finally {
        await f.close();
      }
    });

    test(
      "same-task rework preserves instance/model on :resume-fallback and honors explicit manual override",
      { timeout: 90_000 },
      async () => {
        const h = await createMultiVendorHarness(),
          actorOwner = multiVendorReviewerOwner;
        try {
          await h.installAgents();

          // Impl on codex-1 (openai) -> avoids openai -> picks agy-1 (row 0 tie-breaker) R1.
          const t = await h.createAndImplementTask("task-resume-fallback", "exe-rf-1", "codex-1", "impl-rf-1");
          await h.submitCut("task-resume-fallback", "exe-rf-1");
          const rf1 = latestReviewerDispatchFor(h, "task-resume-fallback");
          assert.equal(rf1.payload.instanceId, "agy-1");
          await h.recordReviewVerdict(
            "task-resume-fallback",
            t.packagePath,
            "exe-rf-1",
            rf1.payload.dispatchId,
            rf1.payload.runtimeSessionId,
            "changes_requested",
          );
          await h.settleLast(rf1.payload.runtimeSessionId, { bindSession: true });

          // Simulate runtime_resume_failed -> :resume-fallback keeps agy-1 & gemini-3.1-pro-high.
          h.setFailNextResume(true);
          assert.equal(
            (
              await h.cell.run(
                { kind: "task-start", taskId: "task-resume-fallback", executionId: "exe-rf-2" },
                actorOwner,
              )
            ).outcome,
            "applied",
          );
          await h.submitCut("task-resume-fallback", "exe-rf-2");
          const rfFallback = latestReviewerDispatchFor(h, "task-resume-fallback");
          assert.match(rfFallback.payload.dispatchKey, /:resume-fallback$/u);
          assert.equal(rfFallback.payload.instanceId, "agy-1");
          assert.equal(rfFallback.payload.definitionSnapshot?.model, "gemini-3.1-pro-high");
          await h.recordReviewVerdict(
            "task-resume-fallback",
            t.packagePath,
            "exe-rf-2",
            rfFallback.payload.dispatchId,
            rfFallback.payload.runtimeSessionId,
            "changes_requested",
          );
          await h.settleLast(rfFallback.payload.runtimeSessionId, { bindSession: false });

          // Explicit manual override (--instance codex-1 --model gpt-5.4) via task-dispatch-review wins over round affinity & avoidVendor.
          assert.equal(
            (
              await h.cell.run(
                { kind: "task-start", taskId: "task-resume-fallback", executionId: "exe-rf-3" },
                actorOwner,
              )
            ).outcome,
            "applied",
          );
          const maintainer = withPolicyGroup(
            { actor: { principal: actorOwner.actor.principal, executor: null }, source: "local" },
            "maintainer",
          );
          assert.equal(
            (
              await h.cell.run(
                {
                  kind: "settings-update",
                  roles: { defaultReviewer: "missing-reviewer" },
                  dispatchKey: "defer-auto-review",
                },
                maintainer,
              )
            ).outcome,
            "applied",
          );
          await h.submitCut("task-resume-fallback", "exe-rf-3");
          const manual = await h.cell.run(
            {
              kind: "task-dispatch-review",
              taskIds: ["task-resume-fallback"],
              agentId: "closeout-reviewer",
              runtimeInstanceId: "codex-1",
              model: "gpt-5.4",
            },
            maintainer,
          );
          assert.equal(manual.outcome, "applied", JSON.stringify(manual));
          const explicitDispatch = latestReviewerDispatchFor(h, "task-resume-fallback");
          assert.equal(explicitDispatch.payload.instanceId, "codex-1");
          assert.equal(explicitDispatch.payload.definitionSnapshot?.model, "gpt-5.4");
          await h.recordReviewVerdict(
            "task-resume-fallback",
            t.packagePath,
            "exe-rf-3",
            explicitDispatch.payload.dispatchId,
            explicitDispatch.payload.runtimeSessionId,
            "approved",
          );
          await h.settleLast(explicitDispatch.payload.runtimeSessionId, { bindSession: true });
        } finally {
          await h.close();
        }
      },
    );
  });

  describe("task-review-settlement-recovery", () => {
    for (const registeredByWorker of [true, false]) {
      test(
        registeredByWorker
          ? "an explicitly registered review remains the terminal settlement control"
          : "settlement records a dispatch report through the real Review action before publishing success",
        { timeout: 20_000 },
        async () => {
          const f = await fixture(false, true, false, false, false, {
            autoSubmit: false,
            closeoutProfile: "standard",
          });
          try {
            await f.install();
            await f.submit();
            const dispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
            assert.ok(dispatch?.type === "runtime_dispatch_requested");
            assert.equal(
              path.resolve(f.launches[0]!.cwd),
              path.resolve(f.root, "harness", f.packagePath),
              "a task-package reviewer without a detached worktree runs in its canonical package",
            );
            const { dispatchId, runtimeSessionId } = dispatch.payload,
              reviewId = `review-${dispatchId}`,
              packet = `${f.packagePath}/artifacts/reports/${dispatchId}.json`,
              report = f.reportPath(dispatchId);
            mkdirSync(path.dirname(report), { recursive: true });
            writeFileSync(report, "# Review\n\nVerified the submitted execution and its frozen evidence.\n");
            writeFileSync(
              path.join(f.root, "harness", packet),
              JSON.stringify({
                verdict: "approved",
                reason: "Verified the submitted execution and its frozen evidence.",
                evidenceChecked: ["submitted execution", "closeout.md"],
                findings: [],
              }),
            );
            if (registeredByWorker) {
              const binding = reviewerExecutionBinding(runtimeSessionId, dispatchId),
                executionPrincipal = await readRuntimeExecutionPrincipal(
                  await binding.identityAuthorization.center(),
                  dispatchId,
                );
              const registered = await f
                .cell()
                .run(
                  { kind: "task-review-execution", taskId, executionId, reviewId, fromFile: `harness/${packet}` },
                  { ...binding, executionPrincipal },
                );
              assert.equal(registered.outcome, "applied", JSON.stringify(registered));
            }
            assert.equal(
              f.events().filter((event) => event.type === "review_recorded").length,
              registeredByWorker ? 1 : 0,
              "the recovery case must begin with physical artifacts and no registered Review",
            );

            const outcome = await f.settleReview(dispatchId, runtimeSessionId, "Report written.");
            const terminal = f
              .events()
              .find(
                (event) =>
                  event.type === "runtime_session_outcome_observed" &&
                  event.payload.runtimeSessionId === runtimeSessionId,
              );
            assert.ok(terminal?.type === "runtime_session_outcome_observed");
            assert.equal(outcome, "succeeded", JSON.stringify(terminal.payload));
            const records = f.events().filter((event) => event.type === "review_recorded");
            assert.equal(
              records.length,
              1,
              "settlement must produce one real Review, including when already registered",
            );
            const recorded = records[0]!;
            assert.equal(recorded.payload.review.reviewId, reviewId);
            assert.equal(recorded.payload.review.taskId, taskId);
            assert.equal(recorded.payload.review.executionId, executionId);
            assert.equal(recorded.payload.review.actor.executor?.id, `runtime-session:${runtimeSessionId}`);
            assert.deepEqual(recorded.payload.review.actor.principal, dispatch.actor.principal);
            const submitted = f.events().find((event) => event.type === "execution_submitted");
            assert.ok(submitted?.type === "execution_submitted" && submitted.payload.execution.submission);
            assert.equal(
              recorded.payload.review.submissionDigest,
              submissionDigest(submitted.payload.execution.submission),
            );
            assert.ok(
              recorded.workspaceRevision < terminal.workspaceRevision,
              "Review acceptance precedes terminal success",
            );
          } finally {
            await f.close();
          }
        },
      );
    }

    test(
      "settlement rejects an approved packet when every local command fails before recovery",
      { timeout: 20_000 },
      async () => {
        const f = await fixture(false, true, false, false, false, {
          autoSubmit: false,
          closeoutProfile: "standard",
          submitCommit: true,
          guiDelivery: true,
          create: { presetId: "standard-task" },
        });
        try {
          await f.install();
          await f.submit();
          const dispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
          assert.ok(dispatch?.type === "runtime_dispatch_requested");
          const { dispatchId, runtimeSessionId } = dispatch.payload,
            snapshotCwd = readDispatchStream(f.root, dispatchId)?.header.cwd,
            report = f.reportPath(dispatchId),
            packet = report.replace(/\.md$/u, ".json");
          assert.ok(snapshotCwd, "review dispatch must record its immutable snapshot cwd");
          assert.equal(existsSync(snapshotCwd), true, "the snapshot exists while the reviewer is running");
          mkdirSync(path.dirname(report), { recursive: true });
          writeFileSync(report, "# Review\n\nApproved packet without successful local evidence.\n");
          writeFileSync(
            packet,
            JSON.stringify({
              verdict: "approved",
              reason: "The reviewer claims the submitted execution is acceptable.",
              evidenceChecked: ["submitted execution", "closeout.md"],
              findings: [],
            }),
          );

          assert.equal(
            f.events().filter((event) => event.type === "review_recorded").length,
            0,
            "the approved packet must not already be registered",
          );
          assert.equal(await f.settleReview(dispatchId, runtimeSessionId, "Report written.", null, 1), "failed");

          const terminal = f
            .events()
            .find(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === runtimeSessionId,
            );
          assert.ok(terminal?.type === "runtime_session_outcome_observed");
          assert.equal(terminal.payload.outcome, "failed");
          assert.equal(terminal.payload.attempt?.classification, "gate_red");
          assert.equal(
            existsSync(snapshotCwd),
            false,
            `a non-provider failure terminal also reclaims the snapshot (cwd=${snapshotCwd}, root=${f.root})`,
          );
          assert.equal(
            f.events().filter((event) => event.type === "review_recorded").length,
            0,
            "an approved packet without successful local command evidence must never be persisted",
          );
        } finally {
          await f.close();
        }
      },
    );

    test("a registered review closes its group and refuses a fallback successor in the same cut", async () => {
      const f = await fixture(false, true, false, false, false, {
        autoSubmit: false,
        closeoutProfile: "standard",
        providerRoundBackoffBaseSeconds: 300,
      });
      try {
        await f.install();
        await f.submit();
        const dispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
        assert.ok(dispatch?.type === "runtime_dispatch_requested");
        const { dispatchId, runtimeSessionId } = dispatch.payload,
          reviewId = `review-${dispatchId}`,
          digest = dispatch.payload.reviewTarget?.digest;
        assert.ok(digest);
        assert.equal((await f.review(runtimeSessionId, reviewId)).outcome, "applied");

        f.failPending();
        assert.equal(await f.awaitOutcome(runtimeSessionId), "failed");
        const lifecycle = await f.cell().readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
        assert.ok(lifecycle.status === "ready");
        assert.equal(lifecycle.rows[0]?.policy.groupSettled, true);
        assert.equal(lifecycle.rows[0]?.policy.successorAdmissible, false);
        await assert.rejects(
          () => appendCanonicalReviewSuccessor(f, dispatch, digest, "same-cut"),
          (error: unknown) => (error as { code?: string }).code === "dispatch_group_busy",
          "a delivered review must never admit a fallback that repeats its accepted work",
        );
      } finally {
        await f.close();
      }
    });

    async function appendCanonicalReviewSuccessor(
      f: Awaited<ReturnType<typeof fixture>>,
      predecessor: Extract<AgentRuntimeEventV1, { type: "runtime_dispatch_requested" }>,
      digest: `sha256:${string}`,
      label: string,
    ): Promise<{ readonly dispatchId: string }> {
      const dispatchKey = `task-review-consent-successor:${label}`,
        identity = createHash("sha256")
          .update(`${workspaceId("completion-review")}\0${dispatchKey}`)
          .digest("hex"),
        payload = {
          ...predecessor.payload,
          dispatchId: `dispatch_${identity.slice(0, 24)}`,
          runtimeSessionId: `runtime_${identity.slice(24, 48)}`,
          dispatchKey,
          attemptGroupId: predecessor.payload.attemptGroupId ?? predecessor.payload.dispatchId,
          attemptIndex: (predecessor.payload.attemptIndex ?? 0) + 1,
          reviewTarget: { ...predecessor.payload.reviewTarget!, digest },
        },
        receipt = await f.cell().runtimeIngress(
          {
            kind: "event",
            type: "runtime_dispatch_requested",
            opId: `op-review-successor-${label}`,
            payload,
          },
          owner,
        );
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      return { dispatchId: payload.dispatchId };
    }

    test(
      "settlement cannot take reviewer identity from an artifact's self-reported actor",
      { timeout: 20_000 },
      async () => {
        const f = await fixture(false, true, false, false, false, { autoSubmit: false, closeoutProfile: "standard" });
        try {
          await f.install();
          await f.submit();
          const dispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
          assert.ok(dispatch?.type === "runtime_dispatch_requested");
          const { dispatchId, runtimeSessionId } = dispatch.payload,
            report = f.reportPath(dispatchId);
          mkdirSync(path.dirname(report), { recursive: true });
          writeFileSync(report, "# Review\n\nReport with a self-reported actor.\n");
          writeFileSync(
            report.replace(/\.md$/u, ".json"),
            JSON.stringify({
              verdict: "approved",
              reason: "An artifact cannot nominate its own reviewer identity.",
              evidenceChecked: ["submitted execution"],
              findings: [],
              resolutions: [],
              actor: { principal: { personId: "another-person" }, executor: null },
            }),
          );
          assert.equal(await f.settleReview(dispatchId, runtimeSessionId, "Report written."), "failed");
          assert.equal(f.events().filter((event) => event.type === "review_recorded").length, 0);
        } finally {
          await f.close();
        }
      },
    );
  });

  describe("task-review-decision-coverage", () => {
    const timeout = process.platform === "win32" ? 120_000 : 60_000;

    for (const scenario of ["unlinked approval", "linked approval", "linked changes requested"] as const) {
      test(`review-execution Decision coverage: ${scenario}`, { timeout }, async () => {
        const f = await fixture(false, true, false, false, false, { autoSubmit: false, closeoutProfile: "standard" });
        try {
          let clause: string | undefined;
          if (scenario !== "unlinked approval") {
            const decisionId = await acceptedWorkDecision(f.cell(), owner, taskId);
            clause = `decision/${decisionId}/CH1`;
            const linked = await f.run({
              kind: "relation-relate",
              sourceRef: clause,
              targetRef: `task/${taskId}`,
              relationType: "derives",
              rationale: "The fixture task implements the chosen clause.",
              expectedVersion: 0,
            });
            assert.equal(linked.outcome, "applied", JSON.stringify(linked));
            await waitForFixturePublication(f.cell(), linked.opId, owner);
          }
          await f.install();
          await f.submit();
          const dispatch = f
            .events()
            .findLast((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer");
          assert.ok(dispatch?.type === "runtime_dispatch_requested");
          const { dispatchId, runtimeSessionId } = dispatch.payload,
            binding = withPolicyGroup(
              {
                actor: {
                  principal: owner.actor.principal,
                  executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
                },
                source: "local" as const,
              },
              "admin",
            ),
            reviewId = `review-${dispatchId}`,
            reportDir = path.join(f.root, "harness", f.packagePath, "artifacts", "reports"),
            fromFile = path.join(reportDir, `${dispatchId}.json`),
            rejecting = scenario === "linked changes requested",
            packet = {
              verdict: rejecting ? "changes_requested" : "approved",
              reason: "Inspected the submitted cut.",
              evidenceChecked: ["closeout.md"],
              findings: rejecting
                ? [{ findingId: "F1", blocking: true, text: "Correct a blocking behavior defect." }]
                : [],
            },
            action = { kind: "task-review-execution", taskId, executionId, reviewId, fromFile },
            record = (checks?: ReviewV1["decisionChecks"]) => {
              writeFileSync(
                fromFile,
                JSON.stringify({ ...packet, ...(checks === undefined ? {} : { decisionChecks: checks }) }),
              );
              return f.cell().run(action, binding);
            };
          mkdirSync(reportDir, { recursive: true });
          writeFileSync(path.join(reportDir, `${dispatchId}.md`), "# Review\n\nInspected the submission.\n");
          const decisionChecks =
            scenario === "linked approval" && clause !== undefined
              ? [{ ref: clause, status: "satisfied" as const }]
              : undefined;
          if (decisionChecks) {
            const refused = await record();
            assert.equal(refused.code, "decision_fulfillment_missing", JSON.stringify(refused));
            assert.match(JSON.stringify(refused), /decisionChecks/u);
            assert.ok(JSON.stringify(refused).includes(clause!), JSON.stringify(refused));
          }
          const accepted = await record(decisionChecks);
          assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
          const shown = await f.run({ kind: "task-show", taskId }),
            review = (JSON.parse(String(shown.evidence)).reviews as readonly ReviewV1[]).find(
              (entry) => entry.reviewId === reviewId,
            );
          assert.equal(review?.verdict, packet.verdict);
          assert.deepEqual(review?.decisionChecks, decisionChecks);
        } finally {
          await f.close();
        }
      });
    }
  });
});

describe("task-complete-edge-docs.integration.test.ts", () => {
  function git(cwd: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  }

  async function createStrictOriginFixture(
    t: Parameters<typeof fleetNodeClaimFixture>[0],
  ): Promise<Awaited<ReturnType<typeof fleetNodeClaimFixture>>> {
    return fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, false, {}, async (repo) => {
      const defaultBranch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
      writeFileSync(
        path.join(repo, "harness/harness.yaml"),
        "schema: harness-anything/v1\nname: lease\nsettings:\n  closeout:\n    profile: strict\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
      );
      git(repo, "add", "harness");
      git(repo, "commit", "-qm", "strict closeout");
      const origin = path.join(path.dirname(repo), "origin.git");
      git(path.dirname(repo), "clone", "--bare", "--no-local", repo, origin);
      git(repo, "remote", "add", "origin", origin);
      if (defaultBranch !== "main") {
        git(repo, "push", "-q", "origin", `${defaultBranch}:refs/heads/main`);
      }
      git(repo, "fetch", "origin");
      git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    });
  }

  function pushTaskBranchCommit(
    repoDir: string,
    branchName: string,
    fileName: string,
    content: string,
    mergeToMain = false,
  ): { readonly commitSha: string; readonly mergeSha: string | null } {
    const defaultBranch = git(repoDir, "rev-parse", "--abbrev-ref", "HEAD"),
      originUrl = git(repoDir, "remote", "get-url", "origin"),
      cloneDir = mkdtempSync(path.join(tmpdir(), `ha-edge-branch-`));
    try {
      const headSha = git(repoDir, "rev-parse", defaultBranch);
      if (git(repoDir, "rev-list", "--count", `origin/${defaultBranch}..${headSha}`) !== "0") {
        git(
          repoDir,
          "push",
          "-q",
          "origin",
          `${headSha}:refs/heads/${defaultBranch}`,
          ...(defaultBranch === "main" ? [] : [`${headSha}:refs/heads/main`]),
        );
      }
      execFileSync("git", ["clone", originUrl, cloneDir], { encoding: "utf8" });
      git(cloneDir, "config", "user.email", "test@example.com");
      git(cloneDir, "config", "user.name", "Harness Test");
      const hasRemoteBranch = git(cloneDir, "ls-remote", "--heads", "origin", branchName).length > 0;
      git(cloneDir, "checkout", ...(hasRemoteBranch ? [branchName] : ["-b", branchName]));
      writeFileSync(path.join(cloneDir, fileName), content);
      git(cloneDir, "add", fileName);
      git(cloneDir, "commit", "-qm", `feat: ${branchName} ${fileName}`);
      const commitSha = git(cloneDir, "rev-parse", "HEAD");
      git(cloneDir, "push", "-u", "origin", branchName);
      let mergeSha: string | null = null;
      if (mergeToMain) {
        git(cloneDir, "checkout", defaultBranch);
        git(cloneDir, "merge", "--no-ff", "-m", `Merge ${branchName}`, branchName);
        mergeSha = git(cloneDir, "rev-parse", "HEAD");
        git(
          cloneDir,
          "push",
          "origin",
          `${mergeSha}:refs/heads/${defaultBranch}`,
          ...(defaultBranch === "main" ? [] : [`${mergeSha}:refs/heads/main`]),
        );
      }
      git(repoDir, "fetch", "origin");
      if (mergeToMain) git(repoDir, "merge", "--no-edit", `origin/${defaultBranch}`);
      return { commitSha, mergeSha };
    } finally {
      removeTempRepository(cloneDir);
    }
  }

  function writeCloseoutFiles(
    harnessRoot: string,
    packagePath: string,
    summary: string,
    artifactBody = "# Deliverable\n\nVerified output.\n",
  ): void {
    const packageDir = path.join(harnessRoot, ...packagePath.split("/"));
    mkdirSync(path.join(packageDir, "artifacts"), { recursive: true });
    writeFileSync(path.join(packageDir, "artifacts", "deliverable.md"), artifactBody);
    writeFileSync(
      path.join(packageDir, "closeout.md"),
      [
        "# Closeout",
        "",
        "## Summary",
        "",
        summary,
        "",
        "## What Changed",
        "",
        "- Implemented the verified task delivery.",
        "",
        "## Verification",
        "",
        "- Verified through the isolated integration fixture.",
        "",
        "## Residual Risk",
        "",
        "None.",
        "",
        "## Same Mechanism Elsewhere",
        "",
        "Checked.",
        "",
        "## 摘要",
        "",
        summary,
        "",
        "## 验证",
        "",
        "- 隔离集成测试通过。",
        "",
      ].join("\n"),
    );
  }

  test(
    "edge task-complete on in_review merged-PR rework task succeeds without execution_scope_mismatch when residual dirty docs exist",
    { timeout: 120_000 },
    async (t) => {
      const f = await createStrictOriginFixture(t);
      const edge = await fleetEdgeHostFixture(t, f);

      const created = await f.command("node-one", {
        kind: "task-create",
        taskId: "task-in-review-dirty",
        title: "In-review merged rework task with residual dirty docs",
        riskTier: "medium",
      });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const packagePath = String(created.receipt?.packagePath);

      // Record a semantic Fact so closeout fact-disposition passes without extra flags.
      const recordedFact = await f.command("node-one", {
        kind: "fact-record",
        taskId: "task-in-review-dirty",
        statement: "Edge task-complete must ignore residual dirty docs after submit.",
        evidenceSource: "test:task-complete-edge-docs",
        confidence: "high",
        memoryClass: "semantic",
      });
      assert.equal(recordedFact.outcome, "applied", JSON.stringify(recordedFact));

      // Round 0: start, submit, and receive changes_requested to simulate a rework task.
      assert.equal(
        (await f.command("node-one", { kind: "task-start", taskId: "task-in-review-dirty", executionId: "exe-r0" }))
          .outcome,
        "applied",
      );
      const r0Commit = pushTaskBranchCommit(f.repo, "task-in-review-dirty", "delivery.txt", "round 0\n").commitSha;
      writeCloseoutFiles(path.join(f.repo, "harness"), packagePath, `Round 0 delivery ${r0Commit}.`);
      assert.equal(
        (
          await f.host.run(
            "lease-repo",
            { kind: "doc-submit", paths: [`${packagePath}/closeout.md`, `${packagePath}/artifacts/deliverable.md`] },
            localAuthFixture(),
          )
        ).outcome,
        "applied",
      );
      const submit0 = await f.command("node-one", {
        kind: "task-submit",
        taskId: "task-in-review-dirty",
        executionId: "exe-r0",
        commitSha: r0Commit,
      });
      assert.equal(submit0.outcome, "applied", JSON.stringify(submit0));

      mkdirSync(path.join(f.repo, "harness", ...packagePath.split("/"), "artifacts", "reports"), { recursive: true });
      writeFileSync(
        path.join(f.repo, "harness", ...packagePath.split("/"), "artifacts", "reports", "r0.md"),
        "# Review r0\n\nNeeds rework.\n",
      );
      writeFileSync(
        path.join(f.repo, "review-r0.json"),
        JSON.stringify({
          verdict: "changes_requested",
          reason: "Needs one more commit.",
          evidenceChecked: ["delivery.txt"],
          findings: [{ findingId: "F1", blocking: true, category: "correctness", text: "Add round 1 delivery." }],
          resolutions: [],
        }),
      );
      const review0 = await f.host.run(
        "lease-repo",
        {
          kind: "task-review-execution",
          taskId: "task-in-review-dirty",
          executionId: "exe-r0",
          reviewId: "review-r0",
          fromFile: "review-r0.json",
        },
        localAuthFixture(),
      );
      assert.equal(review0.outcome, "applied", JSON.stringify(review0));

      // Round 1 (rework): start, commit rework, merge PR into origin/main, submit, review approve + consent.
      assert.equal(
        (await f.command("node-one", { kind: "task-start", taskId: "task-in-review-dirty", executionId: "exe-r1" }))
          .outcome,
        "applied",
      );
      const r1 = pushTaskBranchCommit(f.repo, "task-in-review-dirty", "delivery.txt", "round 1\n", true),
        r1Commit = r1.commitSha,
        mergeSha = r1.mergeSha!;

      await f.host.settleMaterialization("lease-repo", "before round 1 doc-materialize");
      assert.equal(
        (await f.host.run("lease-repo", { kind: "doc-materialize", paths: [], all: true }, localAuthFixture())).outcome,
        "applied",
      );
      const canonicalCloseoutSummary = `Round 1 delivery ${r1Commit} merged at ${mergeSha}.`;
      writeCloseoutFiles(
        path.join(f.repo, "harness"),
        packagePath,
        canonicalCloseoutSummary,
        `# Deliverable\n\nVerified round 1 ${r1Commit} output.\n`,
      );
      const docSubmit1 = await f.host.run(
        "lease-repo",
        { kind: "doc-submit", paths: [`${packagePath}/closeout.md`, `${packagePath}/artifacts/deliverable.md`] },
        localAuthFixture(),
      );
      assert.equal(docSubmit1.outcome, "applied", JSON.stringify(docSubmit1));
      assert.equal(
        (
          await f.command("node-one", {
            kind: "task-respond-review",
            taskId: "task-in-review-dirty",
            executionId: "exe-r1",
            responses: [
              {
                reviewId: "review-r0",
                findingId: "F1",
                disposition: "adopt",
                rationale: "Round 1 addresses blocking finding F1.",
              },
            ],
          })
        ).outcome,
        "applied",
      );
      const submit1 = await f.command("node-one", {
        kind: "task-submit",
        taskId: "task-in-review-dirty",
        executionId: "exe-r1",
        commitSha: r1Commit,
      });
      assert.equal(submit1.outcome, "applied", JSON.stringify(submit1));

      const annotated = await f.host.run(
        "lease-repo",
        {
          kind: "task-annotate",
          taskId: "task-in-review-dirty",
          executionId: "exe-r1",
          note: `merge_commit_sha:${mergeSha}`,
        },
        localAuthFixture(),
      );
      assert.equal(annotated.outcome, "applied", JSON.stringify(annotated));

      writeFileSync(
        path.join(f.repo, "harness", ...packagePath.split("/"), "artifacts", "reports", "r1.md"),
        "# Review r1\n\nApproved after rework.\n",
      );
      writeFileSync(
        path.join(f.repo, "review-r1.json"),
        JSON.stringify({
          verdict: "approved",
          reason: "Rework delivery verified.",
          evidenceChecked: ["delivery.txt"],
          findings: [],
          resolutions: [],
        }),
      );
      const review1 = await f.host.run(
        "lease-repo",
        {
          kind: "task-review-execution",
          taskId: "task-in-review-dirty",
          executionId: "exe-r1",
          reviewId: "review-r1",
          fromFile: "review-r1.json",
        },
        localAuthFixture(),
      );
      assert.equal(review1.outcome, "applied", JSON.stringify(review1));
      await waitForFleetPublication(f.host, "lease-repo", String(review1.opId), localAuthFixture());

      const consent = await f.host.run(
        "lease-repo",
        { kind: "task-review-consent", taskId: "task-in-review-dirty", executionId: "exe-r1", reviewId: "review-r1" },
        localAuthFixture(),
      );
      assert.equal(consent.outcome, "applied", JSON.stringify(consent));
      await waitForFleetPublication(f.host, "lease-repo", String(consent.opId), localAuthFixture());

      // Pull edge replica & materialize mirror so edge knows the task is `in_review`.
      await catchUpReplica({
        ...f.peer("node-one"),
        viewRoot: edge.viewRoot,
        diskQuotaBytes: 64 * 1024 * 1024,
      });
      const pull = applyFleetMirrorCut(edge.viewRoot, "lease-repo", edge.edgeRoot, "pull", {
        kind: "task-docs",
        taskId: "task-in-review-dirty",
      });
      assert.equal(pull.outcome, "applied", JSON.stringify(pull));

      // Create residual dirty task files in BOTH edge workspace harness/tasks/<pkg> AND .worktrees/<taskId>/harness/tasks/<pkg>!
      const edgeCloseoutPath = path.join(edge.edgeRoot, "harness", ...packagePath.split("/"), "closeout.md");
      mkdirSync(path.dirname(edgeCloseoutPath), { recursive: true });
      const edgeDirtyCloseout = readFileSync(edgeCloseoutPath, "utf8") + "\n<!-- residual dirty edge edit -->\n";
      writeFileSync(edgeCloseoutPath, edgeDirtyCloseout);

      const worktreeRoot = path.join(edge.edgeRoot, ".worktrees", "task-in-review-dirty");
      mkdirSync(path.dirname(worktreeRoot), { recursive: true });
      git(edge.edgeRoot, "worktree", "add", "-b", "task-in-review-dirty", worktreeRoot, "HEAD");
      const wtArtifactPath = path.join(worktreeRoot, "harness", ...packagePath.split("/"), "artifacts", "residual.md");
      mkdirSync(path.dirname(wtArtifactPath), { recursive: true });
      writeFileSync(wtArtifactPath, "# Residual dirty worktree artifact\n\nMust never be written on task-complete.\n");

      // 1. Direct edge command must NOT fail with execution_scope_mismatch and must complete the task!
      const completedEdge = await edge.command({ kind: "task-complete", taskId: "task-in-review-dirty" });
      assert.equal(completedEdge.outcome, "applied", JSON.stringify(completedEdge));

      // Confirm dirty docs were NOT written to the canonical ledger.
      const shownCloseout = await f.host.run(
        "lease-repo",
        { kind: "doc-show", path: `${packagePath}/closeout.md` },
        localAuthFixture(),
      );
      assert.equal(shownCloseout.outcome, "applied", JSON.stringify(shownCloseout));
      assert.doesNotMatch(String(shownCloseout.evidence), /residual dirty edge edit/u);
      const shownResidual = await f.host.run(
        "lease-repo",
        { kind: "doc-show", path: `${packagePath}/artifacts/residual.md` },
        localAuthFixture(),
      );
      assert.equal(shownResidual.outcome, "op_rejected", "residual worktree file must not be written to ledger");

      // 2. Also verify N-1 edge build / stale-replica edge carrying docChanges on task-complete in in_review is accepted without writing dirty docs!
      const createdN1 = await f.command("node-one", {
        kind: "task-create",
        taskId: "task-n1-in-review",
        title: "N-1 edge docChanges on in_review task-complete",
        riskTier: "medium",
      });
      assert.equal(createdN1.outcome, "applied", JSON.stringify(createdN1));
      const n1Pkg = String(createdN1.receipt?.packagePath);
      assert.equal(
        (await f.command("node-one", { kind: "task-start", taskId: "task-n1-in-review", executionId: "exe-n1" }))
          .outcome,
        "applied",
      );
      git(f.repo, "branch", "-f", "task-n1-in-review", r1Commit);
      git(f.repo, "push", "origin", "task-n1-in-review");
      writeCloseoutFiles(path.join(f.repo, "harness"), n1Pkg, `Merged ${mergeSha}.`);
      assert.equal(
        (
          await f.host.run(
            "lease-repo",
            { kind: "doc-submit", paths: [`${n1Pkg}/closeout.md`, `${n1Pkg}/artifacts/deliverable.md`] },
            localAuthFixture(),
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await f.command("node-one", {
            kind: "task-submit",
            taskId: "task-n1-in-review",
            executionId: "exe-n1",
            commitSha: r1Commit,
          })
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await f.host.run(
            "lease-repo",
            {
              kind: "task-annotate",
              taskId: "task-n1-in-review",
              executionId: "exe-n1",
              note: `merge_commit_sha:${mergeSha}`,
            },
            localAuthFixture(),
          )
        ).outcome,
        "applied",
      );
      mkdirSync(path.join(f.repo, "harness", ...n1Pkg.split("/"), "artifacts", "reports"), { recursive: true });
      writeFileSync(
        path.join(f.repo, "harness", ...n1Pkg.split("/"), "artifacts", "reports", "n1.md"),
        "# Review n1\n\nApproved.\n",
      );
      assert.equal(
        (
          await f.host.run(
            "lease-repo",
            {
              kind: "task-review-execution",
              taskId: "task-n1-in-review",
              executionId: "exe-n1",
              reviewId: "review-n1",
              fromFile: "review-r1.json",
            },
            localAuthFixture(),
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await f.host.run(
            "lease-repo",
            { kind: "task-review-consent", taskId: "task-n1-in-review", executionId: "exe-n1", reviewId: "review-n1" },
            localAuthFixture(),
          )
        ).outcome,
        "applied",
      );
      await f.host.settleMaterialization("lease-repo", "before N-1 complete");
      const dirtyN1Path = `${n1Pkg}/artifacts/n1-residual.md`,
        dirtyN1Body = "# Residual N-1 dirty artifact\n\nMust be recycled, not written.\n",
        classification = classifyTextualArtifactPath(dirtyN1Path)!;
      const [uploadedN1] = await runFleetUploadClient({
        ...f.peer("node-one"),
        changes: [{ path: dirtyN1Path, body: dirtyN1Body }],
      });
      const completedN1 = await runFleetTaskCommandClient({
        ...f.peer("node-one"),
        opId: randomUUID(),
        taskId: "task-n1-in-review",
        action: { kind: "task-complete", taskId: "task-n1-in-review" },
        waitMs: 5_000,
        docChanges: [
          {
            path: dirtyN1Path,
            baseBlobSha256: null,
            policyId: classification.policyId,
            candidate: { ...uploadedN1!, sha256: sha256Bytes(Buffer.from(dirtyN1Body)) },
          },
        ],
      });
      assert.equal(completedN1.outcome, "applied", JSON.stringify(completedN1));
      assert.equal(
        (await f.host.run("lease-repo", { kind: "doc-show", path: dirtyN1Path }, localAuthFixture())).outcome,
        "op_rejected",
        "N-1 carried docChanges on in_review task-complete must not be written to ledger",
      );

      // 3. Negative control: unleased non-exempt task-transition carrying docChanges still rejects with execution_scope_mismatch.
      const negPath = `${n1Pkg}/artifacts/neg.md`,
        negBody = "# Unauthorized edge doc write\n";
      const [uploadedNeg] = await runFleetUploadClient({
        ...f.peer("node-one"),
        changes: [{ path: negPath, body: negBody }],
      });
      const negTransition = await runFleetTaskCommandClient({
        ...f.peer("node-one"),
        opId: randomUUID(),
        taskId: "task-n1-in-review",
        action: { kind: "task-transition", taskId: "task-n1-in-review", status: "active", reason: "Must fail" },
        waitMs: 5_000,
        docChanges: [
          {
            path: negPath,
            baseBlobSha256: null,
            policyId: classifyTextualArtifactPath(negPath)!.policyId,
            candidate: { ...uploadedNeg!, sha256: sha256Text(negBody) },
          },
        ],
      });
      assert.equal(negTransition.outcome, "op_rejected", JSON.stringify(negTransition));
      assert.equal(negTransition.code, "execution_scope_mismatch", JSON.stringify(negTransition));
    },
  );

  test(
    "edge task-complete on planned/active task preserves PR #5036 auto-settle and syncs closeout.md",
    { timeout: 120_000 },
    async (t) => {
      const f = await createStrictOriginFixture(t);
      const edge = await fleetEdgeHostFixture(t, f);

      const created = await f.command("node-one", {
        kind: "task-create",
        taskId: "task-edge-auto-settle",
        title: "Edge planned task auto-settles via task-complete",
        presetId: "docs-task",
        riskTier: "high",
      });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const packagePath = String(created.receipt?.packagePath);

      // Pull edge view so edge has the planned task and its mirror package.
      await catchUpReplica({
        ...f.peer("node-one"),
        viewRoot: edge.viewRoot,
        diskQuotaBytes: 64 * 1024 * 1024,
      });
      const pull = applyFleetMirrorCut(edge.viewRoot, "lease-repo", edge.edgeRoot, "pull", {
        kind: "task-docs",
        taskId: "task-edge-auto-settle",
      });
      assert.equal(pull.outcome, "applied", JSON.stringify(pull));
      assert.ok(locateFleetMirrorView(edge.viewRoot, "lease-repo", "node-one"));

      // Write closeout.md and deliverable on Edge WITHOUT calling doc-submit or task-submit separately.
      const edgeSummary = "Edge auto-settle synced closeout.md and submitted in one command.";
      writeCloseoutFiles(path.join(edge.edgeRoot, "harness"), packagePath, edgeSummary);

      const completed = await edge.command({ kind: "task-complete", taskId: "task-edge-auto-settle" });
      assert.notEqual(completed.code, "execution_scope_mismatch", JSON.stringify(completed));
      assert.equal(completed.code, "executor_missing", JSON.stringify(completed));
      const settleSteps = (completed.steps as readonly Record<string, unknown>[] | undefined) ?? [];
      assert.ok(
        settleSteps.some((step) => step.outcome === "applied" && Boolean(step.executionId)),
        JSON.stringify(completed),
      );

      // Verify Center ledger received Edge's closeout.md and task reached in_review/review via auto-settle.
      const shownCloseout = await f.host.run(
        "lease-repo",
        { kind: "doc-show", path: `${packagePath}/closeout.md` },
        localAuthFixture(),
      );
      assert.equal(shownCloseout.outcome, "applied", JSON.stringify(shownCloseout));
      assert.match(String(shownCloseout.evidence), new RegExp(edgeSummary, "u"));

      const shownTask = await f.host.run(
        "lease-repo",
        { kind: "task-show", taskId: "task-edge-auto-settle" },
        localAuthFixture(),
      );
      assert.equal(JSON.parse(String(shownTask.evidence)).task.status, "in_review");
    },
  );
});
