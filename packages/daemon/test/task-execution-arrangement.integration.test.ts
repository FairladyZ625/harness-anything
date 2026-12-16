// harness-test-tier: integration
import * as taskReviewDispatchCasesA from "./task-review-dispatch-a.cases.ts";
import * as taskReviewDispatchCasesB from "./task-review-dispatch-b.cases.ts";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runtimeDispatchIdentity } from "../src/daemon-host/task-dispatch-recovery.ts";
import { submissionDigest } from "@harness-anything/kernel";
import { executionId, fixture, owner, taskId } from "./task-completion-review.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { execFileSync } from "node:child_process";

describe("task-execution-arrangement.integration.test.ts", () => {
  type F = Awaited<ReturnType<typeof fixture>>;
  type Receipt = Record<string, unknown>;
  const workerBinding = (runtimeSessionId: string) =>
    withPolicyGroup(
      withPolicyGroup(
        {
          actor: {
            principal: owner.actor.principal,
            executor: { kind: "agent" as const, id: `runtime-session:${runtimeSessionId}` },
          },
          source: "local" as const,
        },
        "contributor",
      ),
      "maintainer",
    );
  function cut(f: F) {
    const event = f
      .events()
      .filter((event) => event.type === "execution_submitted")
      .at(-1)!;
    assert.equal(event.type, "execution_submitted");
    assert.ok(event.payload.execution.submission);
    return {
      executionId: event.payload.execution.executionId,
      submissionDigest: submissionDigest(event.payload.execution.submission),
    };
  }
  function workers(f: F) {
    return f
      .events()
      .filter((event) => event.type === "runtime_dispatch_requested" && event.payload.role !== "reviewer");
  }
  async function changes(f: F, id: string, target = executionId) {
    const reviewer = f
      .events()
      .filter((event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer")
      .at(-1)!;
    assert.equal(reviewer.type, "runtime_dispatch_requested");
    const report = `${f.packagePath}/artifacts/reports/${id}.md`,
      packet = `${f.packagePath}/artifacts/reports/${id}.json`;
    mkdirSync(path.dirname(path.join(f.root, "harness", report)), { recursive: true });
    writeFileSync(path.join(f.root, "harness", report), "# Review\n\nFix the returned cut.\n");
    writeFileSync(
      path.join(f.root, "harness", packet),
      JSON.stringify({
        verdict: "changes_requested",
        reason: "Fix the returned cut.",
        evidenceChecked: ["closeout.md"],
        findings: [{ findingId: id, blocking: true, text: "Fix this." }],
        resolutions: [],
      }),
    );
    return f.cell().run(
      {
        kind: "task-review-execution",
        taskId,
        executionId: target,
        reviewId: `review-${id}`,
        fromFile: `harness/${packet}`,
      },
      withPolicyGroup(workerBinding(reviewer.payload.runtimeSessionId), "admin"),
    );
  }
  const arrange = (f: F, extra: Receipt = {}) =>
    f.run({ kind: "task-rework", taskId, ...cut(f), takeover: true, reason: "这一轮由我安排", ...extra });

  describe("task-execution-arrangement-core", { concurrency: 2 }, () => {
    test("owner first reserves only the returned round; duplicate takeover does not dispatch and the next submission restores automatic rework", async () => {
      const f = await fixture(false, true, false, false, false, { autoSubmit: false });
      try {
        await f.install();
        assert.equal((await f.submit()).outcome, "applied");
        const shown = await f.run({ kind: "task-show", taskId });
        const payload = JSON.parse(String(shown.evidence));
        assert.deepEqual(
          payload.reworkTargets,
          [cut(f)],
          "show provides the exact takeover cut without a probing write",
        );
        const reserved = await arrange(f);
        assert.equal(reserved.outcome, "applied", JSON.stringify(reserved));
        const returned = await changes(f, "owner-first");
        assert.equal(returned.outcome, "applied", JSON.stringify(returned));
        assert.equal(
          (returned as Receipt).continuation && ((returned as Receipt).continuation as Receipt).mode,
          "owner",
          JSON.stringify(returned),
        );
        assert.equal(workers(f).length, 0);
        const repeated = await arrange(f);
        assert.equal(repeated.outcome, "applied", JSON.stringify(repeated));
        assert.equal(workers(f).length, 0);
        assert.equal((await f.run({ kind: "task-start", taskId, executionId: "owner-round" })).outcome, "applied");
        assert.equal((await f.submit("owner-round")).outcome, "applied");
        const submittedShow = await f.run({ kind: "task-show", taskId });
        assert.deepEqual(
          JSON.parse(String(submittedShow.evidence)).reworkTargets,
          [cut(f)],
          "old returned cuts are no longer offered after resubmission",
        );
        const next = await changes(f, "automatic-next", "owner-round");
        assert.equal(next.outcome, "applied", JSON.stringify(next));
        assert.equal(workers(f).length, 1, JSON.stringify(next));
      } finally {
        await f.close();
      }
    });

    test("automatic first: owner replacement waits for old runtime outcome, duplicate requests reuse the dispatch, stale cut and fence cannot submit", async () => {
      const f = await fixture(false, true, false, false, false, { autoSubmit: false, autoProviderSession: true });
      try {
        await f.install();
        assert.equal((await f.submit()).outcome, "applied");
        assert.equal((await changes(f, "automatic-first")).outcome, "applied");
        const old = workers(f).at(-1)!;
        assert.equal(old.type, "runtime_dispatch_requested");
        const replaced = await arrange(f, { agentId: "closeout-reviewer" });
        assert.equal(replaced.outcome, "applied", JSON.stringify(replaced));
        assert.equal(((replaced as Receipt).continuation as Receipt)?.outcome, "applied", JSON.stringify(replaced));
        const events = f.events(),
          next = workers(f).at(-1)!;
        assert.equal(next.type, "runtime_dispatch_requested");
        const exit = events.findIndex(
          (event) =>
            event.type === "runtime_session_outcome_observed" &&
            event.payload.runtimeSessionId === old.payload.runtimeSessionId,
        );
        assert.ok(exit >= 0);
        assert.ok(events.findIndex((event) => event.eventId === next.eventId) > exit);
        assert.equal(workers(f).length, 2);
        assert.match(
          f.launches.at(-1)!.prompt,
          /review-automatic-first/u,
          "the replacement receives the verdict of its exact returned cut",
        );
        assert.doesNotMatch(f.launches.at(-1)!.prompt, /--path null/u);
        const repeat = await arrange(f, { agentId: "closeout-reviewer" });
        assert.equal(repeat.outcome, "applied", JSON.stringify(repeat));
        assert.equal(workers(f).length, 2, "no second continuation");
        assert.equal(
          f
            .events()
            .some(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === next.payload.runtimeSessionId,
            ),
          false,
          "a duplicate request must leave the replacement running",
        );
        const stale = await arrange(f, { submissionDigest: `sha256:${"f".repeat(64)}` });
        assert.equal(stale.outcome, "op_rejected", JSON.stringify(stale));
        const oldSubmit = await f
          .cell()
          .run(
            { kind: "task-submit", taskId, executionId: old.payload.executionId! },
            workerBinding(old.payload.runtimeSessionId),
          );
        assert.equal(oldSubmit.outcome, "op_rejected", JSON.stringify(oldSubmit));
        assert.equal(oldSubmit.code, "lease_required", JSON.stringify(oldSubmit));
        const staleCutSubmit = await f.run({
          kind: "task-submit",
          taskId,
          executionId: cut(f).executionId,
          amend: true,
          asOwner: true,
        });
        assert.equal(staleCutSubmit.outcome, "op_rejected", JSON.stringify(staleCutSubmit));
        assert.equal(staleCutSubmit.code, "invalid_transition", JSON.stringify(staleCutSubmit));
        assert.equal(workers(f).length, 2);
        await f.waitForProviderBinding(next.payload.dispatchId, "review-provider-session-new");
        assert.equal((await f.cancel(next.payload.runtimeSessionId)).outcome, "applied");
        const resumed = await f.cell().spawnRuntime(
          {
            taskId,
            agentId: "closeout-reviewer",
            dispatchId: next.payload.dispatchId,
            dispatchKey: "owner-arranged-resume",
            prompt: "Resume this same owner-arranged round.",
          },
          owner,
        );
        assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
        assert.equal(
          workers(f).length,
          3,
          "an explicit resume inherits the accepted arrangement rather than getting stranded",
        );
      } finally {
        await f.close();
      }
    });

    for (const code of ["runtime_process_group_unproven", "remote_disconnected"]) {
      test(`takeover preserves an incomplete handoff after ${code} and never launches a replacement`, async () => {
        const f = await fixture(false, true, false, false, false, {
          autoSubmit: false,
          beforeRuntimeStop: async () => {
            throw Object.assign(new Error(code), { code });
          },
        });
        try {
          await f.install();
          assert.equal((await f.submit()).outcome, "applied");
          assert.equal((await changes(f, `failed-${code}`)).outcome, "applied");
          assert.equal(workers(f).length, 1);
          for (let i = 0; i < 2; i += 1) {
            const failed = await arrange(f, { agentId: "closeout-reviewer" });
            assert.equal(failed.outcome, "applied", JSON.stringify(failed));
            const continuation = (failed as Receipt).continuation as Receipt;
            assert.equal(continuation.outcome, "op_rejected", JSON.stringify(failed));
            assert.equal(continuation.code, code, JSON.stringify(failed));
            assert.equal(workers(f).length, 1);
          }
          assert.equal((await f.run({ kind: "task-start", taskId })).outcome, "op_rejected");
        } finally {
          await f.close();
        }
      });
    }

    test("owner accepted during automatic cancellation fences that continuation, and cancellation does not hold the center queue", async () => {
      const stopReached = Promise.withResolvers<void>(),
        allowStop = Promise.withResolvers<void>();
      const f = await fixture(false, true, false, false, false, {
        autoSubmit: false,
        beforeRuntimeStop: async () => {
          stopReached.resolve();
          await allowStop.promise;
        },
      });
      try {
        await f.install();
        const source = await f.cell().spawnRuntime(
          {
            agentId: "closeout-reviewer",
            role: "worker",
            taskId,
            dispatchKey: "arrangement-race-source",
            prompt: "Implement the first cut.",
          },
          owner,
        );
        assert.equal(source.outcome, "applied", JSON.stringify(source));
        assert.equal((await f.submit(executionId, workerBinding(String(source.runtimeSessionId)))).outcome, "applied");
        const automatic = changes(f, "race");
        await stopReached.promise;
        const takeover = arrange(f, { agentId: "closeout-reviewer" });
        const interleaved = await f.run({
          kind: "task-amend",
          taskId,
          patches: [{ field: "reviewer", value: "closeout-reviewer" }],
        });
        assert.equal(interleaved.outcome, "applied", JSON.stringify(interleaved));
        assert.ok(
          f
            .events()
            .some(
              (event) =>
                event.type === "task_amended" && event.payload.mutation.fields.includes("executionArrangement"),
            ),
          "owner intent was accepted while automatic cancellation was pending",
        );
        allowStop.resolve();
        const [reviewed, arranged] = await Promise.all([automatic, takeover]);
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        assert.equal(arranged.outcome, "applied", JSON.stringify(arranged));
        assert.equal(workers(f).length, 2, "source plus exactly one owner replacement");
        assert.equal(((arranged as Receipt).continuation as Receipt)?.outcome, "applied", JSON.stringify(arranged));
      } finally {
        allowStop.resolve();
        await f.close();
      }
    });

    test("a changes_requested review recovered during runtime settlement uses the same return handoff", async () => {
      const f = await fixture(false, true, false, false, false, { autoSubmit: false, closeoutProfile: "standard" });
      try {
        await f.install();
        assert.equal((await f.submit()).outcome, "applied");
        const dispatch = f.events().find((event) => event.type === "runtime_dispatch_requested")!;
        assert.equal(dispatch.type, "runtime_dispatch_requested");
        const report = f.reportPath(dispatch.payload.dispatchId);
        mkdirSync(path.dirname(report), { recursive: true });
        writeFileSync(report, "# Review\n\nThe cut requires another implementation pass.\n");
        writeFileSync(
          report.replace(/\.md$/u, ".json"),
          JSON.stringify({
            verdict: "changes_requested",
            reason: "Fix the cut.",
            evidenceChecked: ["closeout.md"],
            findings: [{ findingId: "recovered", blocking: true, text: "Fix this." }],
            resolutions: [],
          }),
        );
        assert.equal(
          await f.settleReview(
            dispatch.payload.dispatchId,
            dispatch.payload.runtimeSessionId,
            "Review recorded in the task package.",
          ),
          "succeeded",
        );
        await f.waitForLaunches(2);
        await f.cell().settlePendingMaterialization("recovered rework dispatch");
        assert.equal(workers(f).length, 1);
        assert.equal(f.events().filter((event) => event.type === "review_recorded").length, 1);
      } finally {
        await f.close();
      }
    });

    test("a review-exempt low-risk takeover returns and hands over in one request", async () => {
      const f = await fixture(false, true, true, false, false, {
        autoSubmit: false,
        guiDelivery: true,
        create: { riskTier: "low" },
      });
      try {
        await f.install();
        assert.equal((await f.submit()).outcome, "applied");
        assert.equal(f.launches.length, 0);
        const result = await arrange(f);
        assert.equal(result.outcome, "applied", JSON.stringify(result));
        assert.equal(((result as Receipt).continuation as Receipt)?.mode, "owner", JSON.stringify(result));
        assert.equal(f.launches.length, 0);
        assert.equal((await f.run({ kind: "task-start", taskId, executionId: "lowrisk-owner" })).outcome, "applied");
      } finally {
        await f.close();
      }
    });

    for (const concurrent of [false, true]) {
      test(`${concurrent ? "concurrent manual contenders" : "manual dispatch"} cannot replace an automatic writer after its task lease is released`, async () => {
        const f = await fixture(false, true, false, false, false, { autoSubmit: false });
        try {
          await f.install();
          assert.equal((await f.submit()).outcome, "applied");
          assert.equal((await changes(f, `single-writer-${concurrent}`)).outcome, "applied");
          const automatic = workers(f).at(-1)!;
          assert.equal(automatic.type, "runtime_dispatch_requested");
          assert.equal(
            (
              await f
                .cell()
                .run(
                  { kind: "task-release", taskId, reason: "Lease release does not stop the process." },
                  workerBinding(automatic.payload.runtimeSessionId),
                )
            ).outcome,
            "applied",
          );
          const spawn = (key: string) =>
            f.cell().spawnRuntime(
              {
                agentId: "closeout-reviewer",
                role: "worker",
                taskId,
                dispatchKey: key,
                prompt: "Manual rework must not race an existing writer.",
              },
              owner,
            );
          const results = await Promise.allSettled(
            concurrent ? [spawn("manual-contender-a"), spawn("manual-contender-b")] : [spawn("manual-after-automatic")],
          );
          for (const result of results) {
            assert.equal(result.status, "rejected", JSON.stringify(result));
            if (result.status !== "rejected") continue;
            assert.equal(result.reason.code, "runtime_task_writer_conflict");
            assert.match(result.reason.message, new RegExp(automatic.payload.runtimeSessionId, "u"));
          }
          assert.equal(workers(f).length, 1, "only the automatic writer was admitted");
        } finally {
          await f.close();
        }
      });
    }

    test("manual rework during automatic cancellation is refused until the source stops", async () => {
      const stopReached = Promise.withResolvers<void>(),
        allowStop = Promise.withResolvers<void>();
      const f = await fixture(false, true, false, false, false, {
        autoSubmit: false,
        beforeRuntimeStop: async () => {
          stopReached.resolve();
          await allowStop.promise;
        },
      });
      try {
        await f.install();
        const source = await f.cell().spawnRuntime(
          {
            agentId: "closeout-reviewer",
            role: "worker",
            taskId,
            dispatchKey: "single-writer-source",
            prompt: "Implement the submitted cut.",
          },
          owner,
        );
        assert.equal(source.outcome, "applied", JSON.stringify(source));
        assert.equal((await f.submit(executionId, workerBinding(String(source.runtimeSessionId)))).outcome, "applied");
        const automatic = changes(f, "manual-before-automatic");
        await stopReached.promise;
        // The old process has not stopped yet: even the released submitted lease cannot admit a writer.
        await assert.rejects(
          f.cell().spawnRuntime(
            {
              agentId: "closeout-reviewer",
              role: "worker",
              taskId,
              dispatchKey: "manual-during-return",
              prompt: "Implement the returned cut.",
            },
            owner,
          ),
          { code: "runtime_task_writer_conflict", message: new RegExp(String(source.runtimeSessionId), "u") },
        );
        allowStop.resolve();
        const reviewed = await automatic;
        assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
        const continuation = (reviewed as Receipt).continuation as Receipt;
        assert.equal(continuation.outcome, "applied", JSON.stringify(reviewed));
        assert.equal(workers(f).length, 2, "submitted source then one automatic continuation");
        const next = workers(f).at(-1)!;
        assert.equal(next.type, "runtime_dispatch_requested");
        assert.equal(next.payload.agentId, "closeout-reviewer");
        const submittedSource = f
          .events()
          .find(
            (event) =>
              event.type === "runtime_dispatch_requested" && event.payload.runtimeSessionId === source.runtimeSessionId,
          )!;
        assert.equal(submittedSource.type, "runtime_dispatch_requested");
        assert.equal(next.payload.instanceId, submittedSource.payload.instanceId);
        assert.equal(next.payload.definitionSnapshot?.model, submittedSource.payload.definitionSnapshot?.model);
      } finally {
        allowStop.resolve();
        await f.close();
      }
    });

    test("concurrent automatic and manual rework requests admit one writer", async (t) => {
      const f = await fixture(false, true, false, false, false, { autoSubmit: false });
      try {
        await f.install();
        assert.equal((await f.submit()).outcome, "applied");
        const [automatic, manual] = await Promise.allSettled([
          changes(f, "simultaneous-return"),
          f.cell().spawnRuntime(
            {
              agentId: "closeout-reviewer",
              role: "worker",
              taskId,
              dispatchKey: "simultaneous-manual",
              prompt: "Implement the returned cut.",
            },
            owner,
          ),
        ]);
        assert.equal(automatic.status, "fulfilled");
        if (automatic.status === "fulfilled")
          assert.equal(automatic.value.outcome, "applied", JSON.stringify(automatic.value));
        if (manual.status === "rejected")
          assert.ok(
            ["runtime_task_writer_conflict", "execution_frozen"].includes(manual.reason.code),
            String(manual.reason),
          );
        const admitted = workers(f);
        assert.equal(admitted.length, 1, JSON.stringify(admitted));
        t.diagnostic(
          JSON.stringify({
            dogfood: "changes_requested + manual rework",
            writers: admitted.length,
            runtimeSessionIds: admitted.map((event) => event.payload.runtimeSessionId),
            manual: manual.status,
          }),
        );
      } finally {
        await f.close();
      }
    });

    test("center event ingress refuses a second task writer independently of spawn preflight", async () => {
      const f = await fixture(false, true, false, false, false, { autoSubmit: false });
      try {
        await f.install();
        assert.equal((await f.submit()).outcome, "applied");
        assert.equal((await changes(f, "center-writer-admission")).outcome, "applied");
        const automatic = workers(f).at(-1)!;
        assert.equal(automatic.type, "runtime_dispatch_requested");
        // A self-reported read-only role cannot bypass the task's actual implementation lease.
        for (const role of [undefined, "read-only"]) {
          const dispatchKey = `raw-second-writer:${role ?? "worker"}`;
          const [result] = await Promise.allSettled([
            f.cell().runtimeIngress(
              {
                kind: "event",
                type: "runtime_dispatch_requested",
                opId: dispatchKey,
                payload: {
                  ...automatic.payload,
                  ...runtimeDispatchIdentity("completion-review", dispatchKey),
                  dispatchKey,
                  role,
                  attemptGroupId: undefined,
                },
              },
              owner,
            ),
          ]);
          const refusal = result!.status === "rejected" ? result!.reason : result!.value;
          assert.equal(refusal.code, "runtime_task_writer_conflict", JSON.stringify(refusal));
          assert.match(
            String(refusal.message ?? refusal.rejectionExplanation),
            new RegExp(automatic.payload.runtimeSessionId, "u"),
          );
        }
        assert.equal(workers(f).length, 1);
        assert.equal(
          (
            await f.cell().run(
              {
                kind: "task-respond-review",
                taskId,
                executionId: String(automatic.payload.executionId),
                jsonInput: JSON.stringify({
                  responses: [
                    {
                      reviewId: "review-center-writer-admission",
                      findingId: "center-writer-admission",
                      disposition: "adopt",
                      rationale: "The worker addressed the returned finding before freezing its cut.",
                    },
                  ],
                }),
              },
              workerBinding(automatic.payload.runtimeSessionId),
            )
          ).outcome,
          "applied",
        );
        assert.equal(
          (await f.submit(String(automatic.payload.executionId), workerBinding(automatic.payload.runtimeSessionId)))
            .outcome,
          "applied",
        );
        assert.equal(
          f
            .events()
            .some(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === automatic.payload.runtimeSessionId,
            ),
          false,
          "the submitted writer is still running",
        );
        assert.equal(
          (
            await f.run({
              kind: "agent-install",
              declaration: {
                schema: "agent-declaration/v1",
                id: "frozen-scanner",
                name: "Frozen cut scanner",
                instructions: "Observe the frozen cut.",
                runtimes: [],
                permissionMode: "read-only",
              },
            })
          ).outcome,
          "applied",
        );
        const reader = await f.cell().spawnRuntime(
          {
            agentId: "frozen-scanner",
            runtimeInstanceId: "review-first",
            taskId,
            dispatchKey: "unleased-frozen-reader",
            prompt: "Inspect the frozen cut without an implementation lease.",
          },
          owner,
        );
        assert.equal(reader.outcome, "applied", JSON.stringify(reader));
        assert.equal(reader.ledgerAccess, "unavailable");
        await f.awaitRuntimeLiveness(String(reader.runtimeSessionId));
        const lifecycle = await f.cell().readDispatchLifecycle({
          by: "session",
          runtimeSessionId: String(reader.runtimeSessionId),
        });
        assert.equal(lifecycle.status, "ready", JSON.stringify(lifecycle));
        if (lifecycle.status === "ready")
          assert.equal(
            lifecycle.rows[0]?.attempt.task?.leaseVersion,
            null,
            "the reader reserves no implementation lease",
          );
      } finally {
        await f.close();
      }
    });

    describe("task-external-resolution", () => {
      function git(root: string, ...args: string[]): string {
        return execFileSync("git", ["-C", root, ...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      }

      // 2026-11-06 / PR #4354, #4351: a task whose goal an already-merged external contribution
      // satisfied had no completion path. `--resolved-by` now also names the immutable commit on the
      // published default branch; the external commit replaces the sibling's "done source" proof.
      test("a commit already on main resolves an open task; unmerged commits and PR URLs are refused", async () => {
        const f = await fixture(false, true, false, false, false, { autoSubmit: false });
        try {
          const merged = git(f.root, "rev-parse", "refs/remotes/origin/main"),
            unmerged = git(f.root, "rev-parse", "HEAD"),
            fact = f.events().find((event) => event.type === "fact_recorded");
          assert.ok(fact?.type === "fact_recorded");
          assert.notEqual(merged, unmerged, "the fixture publishes origin/main at the base commit");
          const resolutionFact = `fact/${fact.factId}`,
            rationale = "Upstream PR #4354 already merged the fix this task asked for",
            command = (target: string, commitSha: string) => ({
              kind: "task-complete" as const,
              taskId: target,
              resolvedBy: commitSha,
              resolutionRationale: rationale,
              resolutionFact,
            });

          await f.createPlannedTask("task-external-merged");
          await f.createPlannedTask("task-external-unmerged");
          await f.createPlannedTask("task-external-pr-url");

          const refused = await f.run(command("task-external-unmerged", unmerged));
          assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
          assert.match(JSON.stringify(refused), /ancestor of main|on main/u);
          assert.equal(
            f.events().filter((event) => event.taskId === "task-external-unmerged" && event.type === "task_completed")
              .length,
            0,
            "a refused external resolution records nothing",
          );

          // The original report passed a PR URL. A URL is mutable routing metadata, not the immutable
          // commit the ledger records, so the refusal must say to pass the merge commit instead.
          const prUrl = await f.run(command("task-external-pr-url", "https://github.com/example/repo/pull/4354"));
          assert.equal(prUrl.outcome, "op_rejected", JSON.stringify(prUrl));
          assert.match(JSON.stringify(prUrl), /commit sha/u);

          let accepted = await f.run(command("task-external-merged", merged));
          if (accepted.outcome === "pending") {
            await f.cell().settlePendingMaterialization("external completion publication");
            accepted = await f.run(command("task-external-merged", merged));
          }
          assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));

          const events = f.events().filter((event) => event.taskId === "task-external-merged"),
            completed = events.filter((event) => event.type === "task_completed");
          assert.equal(completed.length, 1);
          assert.equal(completed[0]!.type, "task_completed");
          if (completed[0]!.type !== "task_completed") throw new Error("unreachable");
          assert.equal(completed[0]!.payload.execution, undefined);
          assert.deepEqual(completed[0]!.payload.externalResolution, {
            commitSha: merged,
            rationale,
            factRef: resolutionFact,
          });
          assert.equal(
            events.filter((event) => event.type === "execution_started" || event.type === "review_recorded").length,
            0,
            "external completion invents no target execution or review",
          );

          const replay = await f.run(command("task-external-merged", merged));
          assert.equal(replay.outcome, "applied", JSON.stringify(replay));
          assert.equal(replay.opId, accepted.opId, "the same resolution replays one durable receipt");

          const shown = await f.run({ kind: "task-show", taskId: "task-external-merged" });
          assert.match(JSON.stringify(shown), /externalResolution/u, "the task snapshot carries the external resolver");
          assert.match(JSON.stringify(shown), new RegExp(merged, "u"));
        } finally {
          await f.close();
        }
      });
    });
  });
});

describe("task-review-dispatch.integration.test.ts", () => {
  describe("task-review-dispatch-concurrent", { concurrency: 2 }, () => {
    test(
      "a review dispatch runs in an immutable snapshot, so a relative workspace link cannot reach the canonical root",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesA.case_01,
    );
    test(
      "review dispatch starts over provider-sized evidence and reads every frozen anchor",
      taskReviewDispatchCasesA.case_02,
    );
    test(
      "a lost owner stream is settled from its stopped process group so review can be dispatched again",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesA.case_03,
    );
    test("expanded reviewer runtime publishes only its bound report atomically", taskReviewDispatchCasesA.case_04);
    test(
      "decision dispatch-review passes spawn admission and launches once for the current digest",
      taskReviewDispatchCasesA.case_05,
    );
    test(
      "decision dispatch-review --agent refuses instead of returning another agent's in-flight dispatch",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesA.case_06,
    );
    test(
      "a settled decision review dispatch publishes its report, packet, and dispatch record through the writer",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesA.case_07,
    );
    test(
      "submitted cuts reject explicit dispatch-review and generic reviewer runtime ingress before owner forward",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_08,
    );
    test(
      "task dispatch-review launches one reviewer bound to the submitted cut without touching the implementation iteration",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_09,
    );
    test(
      "reviewer runtime submission fences accept every current-cut key shape and reject both stale-cut shapes",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_10,
    );
    test(
      "task dispatch-review expands a batch into one independent review dispatch per task",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_11,
    );
    test(
      "dispatch-review --agent refuses instead of returning another agent's in-flight review dispatch",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_12,
    );
    test(
      "decision dispatch-review refuses an amended digest while the prior digest is still in flight",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_13,
    );
    test(
      "decision dispatch-review dispatches an amended digest once the prior digest's reviewer recorded its verdict",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_14,
    );
    test(
      "active cut review lookup skips historical reviewer rows without dispatchKey",
      taskReviewDispatchCasesB.case_15,
    );
    test(
      "a fresh dispatch-review step names the dispatched agent and its runtime instance",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_16,
    );
    test(
      "explicit task dispatch-review resolves a declared model to the instance catalog and reports the mapping",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_17,
    );
    test(
      "explicit task dispatch-review rejects an unavailable model before worktree setup",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_18,
    );
    test(
      "a re-review resumes the prior reviewer provider session for the same task lane",
      { timeout: process.platform === "win32" ? 120_000 : 60_000 },
      taskReviewDispatchCasesB.case_19,
    );
    test(
      "a rejected reviewer resume starts a fresh session with the previous registered report in its scope",
      { timeout: process.platform === "win32" ? 120_000 : 30_000 },
      taskReviewDispatchCasesB.case_20,
    );
    test(
      "a reviewer runtime may only record a review; lifecycle writes that would mutate the implementation iteration are denied",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_21,
    );
    test(
      "a registered review keeps the runtime settlement honest even when the archive collides",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_22,
    );
    test(
      "a configured path reviewer replaces the default seat instead of opening a second review gate",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_25,
    );
    test(
      "dispatch-review re-dispatches only the cut's one seat instead of a second reviewer",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_26,
    );
    test(
      "dispatch-review refuses a task with no submitted cut instead of binding the implementation execution",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_27,
    );
    test(
      "unmaterialized policy-none center dispatches and records decision reviews from canonical projection",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_28,
    );
    test(
      "unmaterialized Postgres center dispatches and records decision reviews from canonical projection",
      { timeout: process.platform === "win32" ? 120_000 : 60_000 },
      taskReviewDispatchCasesB.case_29,
    );
    test(
      "decisionReviewerArtifact packetRef falls back to projection when missing and prefers disk when present",
      taskReviewDispatchCasesB.case_30,
    );
  });
  describe("task-review-dispatch-rework-realm", () => {
    test(
      "an archive collision without a registered review still settles the reviewer dispatch as failed",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_23,
    );
    test(
      "the reviewer report lands under the reviewed task's own package reports directory",
      { timeout: taskReviewDispatchCasesA.reviewDispatchTimeoutMs },
      taskReviewDispatchCasesB.case_24,
    );
  });
});
