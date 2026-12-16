import type { TestContext } from "node:test";
type CaseFn = (t: TestContext) => void | Promise<void>;
import assert from "node:assert/strict";
import { activeCutReviewDispatches } from "../src/daemon-host/review-dispatch-state.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import {
  classifyTextualArtifactPath,
  resolveHarnessLayout,
  sha256Text,
  submissionDigest,
} from "@harness-anything/kernel";
import { type DaemonStorageConfig } from "@harness-anything/storage";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";
import { openDispatchStream, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { decisionReviewerArtifact } from "../src/daemon-host/reviewer-artifact-publication.ts";
import { realizedDecisionBody, realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { executionId, fixture, owner, taskId } from "./task-completion-review.fixture.ts";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import { openBootstrappedRepoCell, setFixtureAgentBinding } from "./repo-settings.fixture.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import {
  type DispatchStep,
  dispatchesOf,
  expectCoded,
  reviewerActor,
  requestChanges,
  writeOldDataCopyReceipt,
} from "./task-review-dispatch-a.cases.ts";

type TaskShow = {
  task: { iteration: number; status: string };
  executions: readonly { executionId: string; submission: unknown }[];
  lease: unknown;
};

const showTask = async (f: Awaited<ReturnType<typeof fixture>>, id: string): Promise<TaskShow> =>
  JSON.parse(String((await f.run({ kind: "task-show", taskId: id })).evidence)) as TaskShow;

const boundCuts = (f: Awaited<ReturnType<typeof fixture>>, runtimeSessionId: string): [string, string][] =>
  f
    .events()
    .filter(
      (event) =>
        event.type === "runtime_session_started" &&
        event.payload.runtimeSessionId === runtimeSessionId &&
        event.payload.taskBinding !== null &&
        event.payload.taskBinding !== undefined,
    )
    .map((event) => {
      const taskBinding = event.payload.taskBinding as { taskId: string; executionId: string };
      return [String(taskBinding.taskId), String(taskBinding.executionId)];
    });

async function spawnReviewerForKey(f: Awaited<ReturnType<typeof fixture>>, dispatchKey: string): Promise<string> {
  const receipt = await f.cell().spawnRuntime(
    {
      agentId: "closeout-reviewer",
      role: "reviewer",
      taskId,
      executionId,
      cwd: { scope: "repo-root" },
      dispatchKey,
      prompt: "Review the bound submission cut.",
    },
    owner,
  );
  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
  assert.equal(typeof receipt.runtimeSessionId, "string", JSON.stringify(receipt));
  return String(receipt.runtimeSessionId);
}

export const case_08: CaseFn = async () => {
  // A low-tier code delivery still needs an accepted artifact before submission.
  const f = await fixture(false, true, true, false, false, {
    autoSubmit: false,
    guiDelivery: true,
    closeoutProfile: "standard",
    create: { riskTier: "low" },
    uniqueCut: true,
  });
  try {
    await f.install();
    const submitted = await f.submit();
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId], executionId });
    assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
    assert.match(dispatchesOf(receipt)[0]?.error ?? "", /has no automatic review requirement/u);
    await expectCoded(
      f.cell().spawnRuntime(
        {
          agentId: "closeout-reviewer",
          role: "reviewer",
          taskId,
          executionId,
          cwd: { scope: "repo-root" },
          dispatchKey: "review-before-forward",
          prompt: "review",
        },
        owner,
      ),
      "review_admission_denied",
    );
    assert.equal(f.launches.length, 0);
  } finally {
    await f.close();
  }
};

export const case_09: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const before = await showTask(f, taskId);
    const startedBefore = f.events().filter((event) => event.type === "execution_started").length;
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const steps = dispatchesOf(receipt);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]!.outcome, "already_dispatched", JSON.stringify(steps[0]));
    assert.equal(steps[0]!.executionId, executionId);
    const dispatchId = steps[0]!.dispatchId!,
      runtimeSessionId = steps[0]!.runtimeSessionId!;
    assert.equal(f.launches.length, 1);
    assert.match(f.launches[0]!.prompt, new RegExp(`artifacts/reports/${dispatchId}\\.md`, "u"));
    assert.match(f.launches[0]!.prompt, /RecordReview/u);
    // The review dispatch did not start an implementation iteration and holds no lease.
    const after = await showTask(f, taskId);
    assert.equal(after.task.iteration, before.task.iteration, "implementation iteration must not move");
    assert.equal(after.executions.length, before.executions.length, "no new implementation execution may be opened");
    assert.equal(after.lease ?? null, null, "the reviewer holds no task lease");
    assert.equal(
      f.events().filter((event) => event.type === "execution_started").length,
      startedBefore,
      "the review dispatch opened no implementation execution",
    );
    assert.deepEqual(
      boundCuts(f, runtimeSessionId),
      [[taskId, executionId]],
      "one review execution binds exactly one task, at the submitted cut",
    );
  } finally {
    await f.close();
  }
};

export const case_10: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const initialDispatch = f.events().find((event) => event.type === "runtime_dispatch_requested");
    assert.ok(initialDispatch?.type === "runtime_dispatch_requested");
    const currentKey = initialDispatch.payload.dispatchKey,
      currentSession = initialDispatch.payload.runtimeSessionId,
      attemptSession = await spawnReviewerForKey(f, `${currentKey}:attempt1`),
      legacyKey = currentKey.replace(/^task-review:/u, "complete-review:"),
      legacySession = await spawnReviewerForKey(f, legacyKey),
      legacySuffixSession = await spawnReviewerForKey(f, `${legacyKey}:upgrade-in-flight`);

    for (const [sessionId, reviewId] of [
      [currentSession, "review-current-cut"],
      [attemptSession, "review-current-cut-attempt1"],
      [legacySession, "review-current-cut-legacy"],
      [legacySuffixSession, "review-current-cut-legacy-suffix"],
    ] as const) {
      const reviewed = await f.review(sessionId, reviewId);
      assert.equal(reviewed.outcome, "applied", `${reviewId}: ${JSON.stringify(reviewed)}`);
    }

    const staleCurrentSession = await spawnReviewerForKey(f, `${currentKey}:stale`),
      staleLegacySession = await spawnReviewerForKey(f, `${legacyKey}:stale`),
      closeoutPath = path.join(f.root, "harness", f.packagePath, "closeout.md");
    await f.cell().settlePendingMaterialization("amend closeout preparation");
    writeFileSync(closeoutPath, `${readFileSync(closeoutPath, "utf8")}\nAmended verification evidence.\n`);
    const amended = await f.run({ kind: "task-submit", taskId, executionId, amend: true });
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));

    for (const [sessionId, reviewId] of [
      [staleCurrentSession, "review-stale-current-key"],
      [staleLegacySession, "review-stale-legacy-key"],
    ] as const) {
      const rejected = await f.review(sessionId, reviewId);
      assert.equal(rejected.outcome, "op_rejected", `${reviewId}: ${JSON.stringify(rejected)}`);
      assert.equal(rejected.code, "invalid_proof", `${reviewId}: ${JSON.stringify(rejected)}`);
    }
  } finally {
    await f.close();
  }
};

export const case_11: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const task2 = "task-completion-review-batch",
      execution2 = "execution-completion-review-batch";
    await f.submitExtraTask(task2, execution2);
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId, task2] });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const steps = dispatchesOf(receipt);
    assert.equal(steps.length, 2);
    assert.deepEqual(
      steps.map((step) => [step.taskId, step.outcome]),
      [
        [taskId, "already_dispatched"],
        [task2, "already_dispatched"],
      ],
    );
    assert.notEqual(steps[0]!.dispatchId, steps[1]!.dispatchId, "each task gets its own review dispatch");
    assert.notEqual(steps[0]!.runtimeSessionId, steps[1]!.runtimeSessionId);
    assert.equal(f.launches.length, 2);
    for (const [index, expected] of [
      [0, [taskId, executionId]],
      [1, [task2, execution2]],
    ] as const) {
      assert.deepEqual(
        boundCuts(f, steps[index]!.runtimeSessionId!),
        [expected],
        "each review execution binds exactly one task and its submitted cut",
      );
      assert.match(f.launches[index]!.prompt, new RegExp(`artifacts/reports/${steps[index]!.dispatchId}\\.md`, "u"));
    }
    // Duplicate task ids in one invocation are rejected: one review execution never covers two tasks.
    await expectCoded(f.run({ kind: "task-dispatch-review", taskIds: [taskId, taskId] }), "invalid_command");
  } finally {
    await f.close();
  }
};

export const case_12: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, {
    closeoutProfile: "standard",
    uniqueCut: true,
  });
  try {
    await f.install();
    const second = await f.run({
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "second-reviewer",
        name: "Second reviewer",
        instructions: "Inspect submitted bytes and record your independent verdict.",
        runtimes: [{ type: "codex", model: "review-model" }],
        role: "reviewer",
      },
    });
    assert.equal(second.outcome, "applied", JSON.stringify(second));
    // The fixture's submit dispatched the default reviewer automatically; its session stays in flight.
    assert.equal(f.launches.length, 1);
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId], agentId: "second-reviewer" });
    assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
    assert.equal(receipt.code, "review_dispatch_failed", JSON.stringify(receipt));
    const steps = dispatchesOf(receipt);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]!.outcome, "failed");
    assert.equal(steps[0]!.agentId, "second-reviewer");
    assert.match(
      steps[0]!.error ?? "",
      /already holds review dispatch \S+ by agent closeout-reviewer .*--agent second-reviewer was not dispatched/u,
      JSON.stringify(steps[0]),
    );
    assert.equal(f.launches.length, 1, "the refusal must not launch the requested reviewer");
    // Without --agent the idempotent path remains, now naming the holding agent and its instance.
    const plain = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
    assert.equal(plain.outcome, "applied", JSON.stringify(plain));
    const plainStep = dispatchesOf(plain)[0]!;
    assert.equal(plainStep.outcome, "already_dispatched");
    assert.equal(plainStep.agentId, "closeout-reviewer");
    const heldDispatch = f
      .events()
      .find(
        (event) => event.type === "runtime_dispatch_requested" && event.payload.dispatchId === plainStep.dispatchId,
      );
    assert.ok(heldDispatch?.type === "runtime_dispatch_requested");
    assert.equal(plainStep.runtimeSessionId, heldDispatch.payload.runtimeSessionId);
    assert.equal(plainStep.instanceId, heldDispatch.payload.instanceId);
    // The holding agent's own explicit --agent stays idempotent.
    const same = await f.run({ kind: "task-dispatch-review", taskIds: [taskId], agentId: "closeout-reviewer" });
    assert.equal(same.outcome, "applied", JSON.stringify(same));
    assert.equal(dispatchesOf(same)[0]!.outcome, "already_dispatched");
    assert.equal(dispatchesOf(same)[0]!.agentId, "closeout-reviewer");
    assert.equal(f.launches.length, 1);
  } finally {
    await f.close();
  }
};

export const case_13: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { autoSubmit: false, uniqueCut: true });
  const runDecision = (action: Parameters<typeof f.run>[0]) => f.cell().run(action, withPolicyGroup(owner, "admin"));
  try {
    await f.install();
    const proposed = await runDecision({
      kind: "decision-propose",
      body: realizedDecisionBody("Cross digest dispatch exclusion"),
      jsonInput: JSON.stringify({
        title: "Cross digest dispatch exclusion",
        question: "Should an amended Decision wait for its prior review?",
        riskTier: "high",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "Keep one review in flight per Decision." }],
        rejected: [
          { id: "RJ1", text: "Dispatch both digests", whyNot: "It permits concurrent verdicts for one Decision." },
        ],
        claims: [{ id: "C1", text: "An amended cut must wait for the prior review.", loadBearing: true }],
        fulfillments: [],
      }),
    });
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = JSON.parse(String(proposed.evidence)).decisionId as string,
      first = await runDecision({ kind: "decision-dispatch-review", decisionId });
    assert.equal(first.outcome, "applied", JSON.stringify(first));
    assert.equal(f.launches.length, 1);

    const amended = await runDecision({
      kind: "decision-amend",
      decisionId,
      reason: "Clarify the reviewed content while retaining the active review dispatch.",
      standingPolicy: false,
      fulfillments: [],
      sets: [],
      appends: [],
      body: realizedDecisionBody("Cross digest dispatch exclusion amended"),
    });
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));
    const shown = await runDecision({ kind: "decision-show", decisionId, includeBody: true }),
      amendedDigest = JSON.parse(String(shown.evidence)).decision.currentReviewContentDigest as string;
    const refused = await runDecision({
      kind: "decision-dispatch-review",
      decisionId,
      expectedDigest: amendedDigest,
    });
    await expectCoded(Promise.resolve(refused), "review_dispatch_failed");
    assert.match(
      (refused as { rejectionExplanation?: string }).rejectionExplanation ?? JSON.stringify(refused),
      /already has an unfinished review dispatch for digest/u,
    );
    assert.equal(f.launches.length, 1, "amending the Decision must not launch a second digest review");
    assert.equal(
      f.events().filter((event) => event.type === "runtime_dispatch_requested").length,
      1,
      "the old digest remains the sole in-flight dispatch",
    );
  } finally {
    await f.close();
  }
};

export const case_14: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { autoSubmit: false, uniqueCut: true });
  const runDecision = (action: Parameters<typeof f.run>[0]) => f.cell().run(action, withPolicyGroup(owner, "admin"));
  try {
    await f.install();
    const proposed = await runDecision({
      kind: "decision-propose",
      body: realizedDecisionBody("Recorded review releases the amended digest"),
      jsonInput: JSON.stringify({
        title: "Recorded review releases the amended digest",
        question: "Should a recorded verdict release the amended Decision for review?",
        riskTier: "high",
        urgency: "high",
        vertical: "software/coding",
        preset: "standard-task",
        decisionClass: "ordinary",
        appliesTo: { modules: ["daemon"], productLines: [] },
        chosen: [{ id: "CH1", text: "A recorded verdict finishes its review dispatch." }],
        rejected: [{ id: "RJ1", text: "Wait for the runtime exit", whyNot: "A lost exit would block every revision." }],
        claims: [{ id: "C1", text: "The amended cut is reviewed after the prior verdict.", loadBearing: true }],
        fulfillments: [],
      }),
    });
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = JSON.parse(String(proposed.evidence)).decisionId as string,
      digest = JSON.parse(String((await runDecision({ kind: "decision-show", decisionId })).evidence)).decision
        .currentReviewContentDigest as string,
      first = await runDecision({ kind: "decision-dispatch-review", decisionId }),
      step = dispatchesOf(first)[0]!,
      reportRef = `decisions/decision-${decisionId}/artifacts/reports/${step.dispatchId}.md`,
      packetRef = `decisions/decision-${decisionId}/artifacts/reports/${step.dispatchId}.json`;
    assert.equal(first.outcome, "applied", JSON.stringify(first));
    assert.equal(f.launches.length, 1);
    mkdirSync(path.dirname(path.join(f.root, "harness", packetRef)), { recursive: true });
    writeFileSync(path.join(f.root, "harness", reportRef), "# Review\n\nThe Decision needs a named correction.\n");
    writeFileSync(
      path.join(f.root, "harness", packetRef),
      JSON.stringify({
        reviewId: `review-${step.dispatchId}`,
        reviewContentDigest: digest,
        verdict: "changes_requested",
        reason: "The proposal needs a named correction.",
        findings: [{ findingId: "finding-1", text: "Name the correction before acceptance." }],
        evidenceChecked: ["decision.md"],
        reportRef,
      }),
    );
    const reviewed = await runDecision({
      kind: "decision-review",
      decisionId,
      fromFile: `harness/${packetRef}`,
      executor: { kind: "agent", id: `runtime-session:${step.runtimeSessionId}` },
    });
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    // The reviewer's runtime exit is never observed, as when it was lost across a daemon upgrade.
    assert.equal(
      f
        .events()
        .some(
          (event) =>
            (event.type === "runtime_session_exited" || event.type === "runtime_session_outcome_observed") &&
            event.payload.runtimeSessionId === step.runtimeSessionId,
        ),
      false,
    );
    const amended = await runDecision({
      kind: "decision-amend",
      decisionId,
      reason: "Name the correction the recorded review requested.",
      standingPolicy: false,
      fulfillments: [],
      sets: [],
      appends: [],
      body: realizedDecisionBody("Recorded review releases the amended digest, corrected"),
    });
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));
    const amendedDigest = JSON.parse(String((await runDecision({ kind: "decision-show", decisionId })).evidence))
      .decision.currentReviewContentDigest as string;
    assert.notEqual(amendedDigest, digest);
    const second = await runDecision({ kind: "decision-dispatch-review", decisionId, expectedDigest: amendedDigest });
    assert.equal(second.outcome, "applied", JSON.stringify(second));
    assert.equal(dispatchesOf(second)[0]!.outcome, "dispatched", JSON.stringify(second));
    assert.equal(f.launches.length, 2, "the amended digest receives its own review");
    const requested = f.events().filter((event) => event.type === "runtime_dispatch_requested");
    assert.deepEqual(requested.at(-1)!.payload.reviewTarget, { kind: "decision", decisionId, digest: amendedDigest });
  } finally {
    await f.close();
  }
};

export const case_15: CaseFn = () => {
  const cell = {
      projection: {
        readRuntimeDispatchesByTaskExecution: () => [
          { event: { payload: { role: "reviewer", dispatchKey: undefined } } },
        ],
      },
    } as unknown as Parameters<typeof activeCutReviewDispatches>[0],
    execution = {
      taskId,
      executionId,
      iteration: 0,
      submission: {
        commitSha: null,
        artifacts: [],
        completionClaim: "test",
        deliverables: [],
        outputs: [],
        verificationNotes: [],
        knownGaps: [],
        residualRisks: [],
      },
    } as unknown as Parameters<typeof activeCutReviewDispatches>[2];
  assert.deepEqual(activeCutReviewDispatches(cell, taskId, execution), []);
};

export const case_16: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, {
    closeoutProfile: "standard",
    uniqueCut: true,
  });
  try {
    await f.install();
    // The fixture's submit already dispatched the bundled default reviewer; ending that
    // session lets the retry lane dispatch the installed declaration.
    const first = f.events().find((event) => event.type === "runtime_dispatch_requested");
    assert.ok(first?.type === "runtime_dispatch_requested");
    f.endPending();
    await f.awaitOutcome(first.payload.runtimeSessionId);
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const step = dispatchesOf(receipt)[0]!;
    assert.equal(step.outcome, "dispatched", JSON.stringify(step));
    assert.equal(step.agentId, "closeout-reviewer");
    assert.equal(step.instanceId, "review-first");
    assert.notEqual(step.runtimeSessionId, first.payload.runtimeSessionId);
    assert.equal(f.launches.length, 2);
  } finally {
    await f.close();
  }
};

export const case_17: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, {
    autoSubmit: false,
    closeoutProfile: "standard",
    catalogModel: "Deepseek-V4.1-Flash",
    agentModel: "deepseek-v4.1-flash",
    uniqueCut: true,
  });
  try {
    await f.install("review-first");
    assert.equal((await f.submit()).outcome, "applied");
    const first = f.events().find((event) => event.type === "runtime_dispatch_requested");
    assert.ok(first?.type === "runtime_dispatch_requested");
    f.endPending();
    await f.awaitOutcome(first.payload.runtimeSessionId);

    const receipt = await f.run({
      kind: "task-dispatch-review",
      taskIds: [taskId],
      runtimeInstanceId: "review-second",
    });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(dispatchesOf(receipt)[0]?.instanceId, "review-second");
    assert.equal(f.launches.at(-1)?.model, "Deepseek-V4.1-Flash");
    assert.ok(
      receipt.warnings?.some((warning) =>
        /declares model deepseek-v4\.1-flash, which resolves to Deepseek-V4\.1-Flash on instance review-second/u.test(
          warning,
        ),
      ),
      JSON.stringify(receipt.warnings),
    );
  } finally {
    await f.close();
  }
};

export const case_18: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, {
    autoSubmit: false,
    closeoutProfile: "standard",
    catalogModel: "Deepseek-V4.1-Flash",
    agentModel: "deepseek-v4.1-flash",
    uniqueCut: true,
  });
  try {
    await f.install("review-first");
    assert.equal((await f.submit()).outcome, "applied");
    const first = f.events().find((event) => event.type === "runtime_dispatch_requested");
    assert.ok(first?.type === "runtime_dispatch_requested");
    f.endPending();
    await f.awaitOutcome(first.payload.runtimeSessionId);
    await f.setWorktreeSetup(["run: exit 29"]);

    const receipt = await f.run({
      kind: "task-dispatch-review",
      taskIds: [taskId],
      runtimeInstanceId: "review-second",
      model: "claude-sonnet",
    });
    assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
    assert.equal(receipt.code, "review_dispatch_failed");
    const step = dispatchesOf(receipt)[0]!;
    assert.equal(step.outcome, "failed", JSON.stringify(step));
    assert.match(step.error ?? "", /Model claude-sonnet is not available on runtime instance review-second/u);
    assert.match(step.error ?? "", /Supported models: Deepseek-V4\.1-Flash/u);
    assert.doesNotMatch(step.error ?? "", /worktree_setup_failed/u);
    assert.equal(f.launches.length, 1, "invalid model rejection must not launch a provider");
  } finally {
    await f.close();
  }
};

export const case_19: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, {
    closeoutProfile: "standard",
    autoSubmit: false,
    autoProviderSession: true,
    uniqueCut: true,
  });
  try {
    await f.install();
    const parent = await f.run({ kind: "task-create", taskId: "task_review_parent", title: "Review Work" });
    assert.equal(parent.outcome, "applied", JSON.stringify(parent));
    const parentPackage = String((parent as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(
      f.root,
      parentPackage,
      (planPath) => f.run({ kind: "doc-submit", paths: [planPath] }),
      "Review Work",
    );
    const parentPlan = `${parentPackage}/task_plan.md`,
      file = path.join(f.root, "harness", parentPlan);
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "## Constraints",
        "## Constraints\n\nReviewers must see the publication restriction.",
      ),
    );
    assert.equal((await f.run({ kind: "doc-submit", paths: [parentPlan] })).outcome, "applied");
    assert.equal(
      (await f.run({ kind: "task-amend", taskId, patches: [{ field: "parentTaskId", value: "task_review_parent" }] }))
        .outcome,
      "applied",
    );
    assert.equal((await f.submit()).outcome, "applied");
    const firstPrompt = f.launches.at(-1)!.prompt;
    assert.match(firstPrompt, /Reviewers must see the publication restriction\./u);
    const parentVersion = /task\/task_review_parent — [^\n]+revision=(\d+); sha256=([a-f0-9]{64})/u.exec(firstPrompt);
    assert.ok(parentVersion);
    const first = f.events().find((event) => event.type === "runtime_dispatch_requested");
    assert.ok(first?.type === "runtime_dispatch_requested");
    const reviewId = `review-${first.payload.dispatchId}`;
    await f.waitForProviderBinding(first.payload.dispatchId, "review-provider-session");
    f.failPending();
    await f.awaitOutcome(first.payload.runtimeSessionId);
    // Below the budget the changes_requested verdict reopens the round itself.
    const reviewed = await requestChanges(f, first.payload.runtimeSessionId, reviewId);
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    const nextExecution = "execution-review-resume-next";
    assert.equal((await f.run({ kind: "task-start", taskId, executionId: nextExecution })).outcome, "applied");
    assert.equal((await f.submit(nextExecution)).outcome, "applied");
    const dispatches = f.events().filter((event) => event.type === "runtime_dispatch_requested");
    const second = dispatches.at(-1)!;
    assert.equal(second.type, "runtime_dispatch_requested");
    assert.equal(second.payload.resumedFromDispatchId, first.payload.dispatchId);
    await f.waitForProviderBinding(second.payload.dispatchId, "review-provider-session");
    const firstProvider = readDispatchStream(f.root, first.payload.dispatchId),
      secondProvider = readDispatchStream(f.root, second.payload.dispatchId);
    assert.equal(firstProvider?.providerSessionId, "review-provider-session");
    assert.equal(secondProvider?.providerSessionId, firstProvider?.providerSessionId);
    const resumedPrompt = f.launches.at(-1)!.prompt;
    assert.match(resumedPrompt, /Reviewers must see the publication restriction\./u);
    assert.ok(resumedPrompt.includes(`revision=${parentVersion[1]}; sha256=${parentVersion[2]}`));
    assert.ok(
      f.launches.at(-1)!.args.includes("review-provider-session"),
      "the provider argv resumes the same session",
    );
    // A resumed dispatch settles a provider-side failure like a fresh one, so it must carry the
    // same fallback chain. Measured 2026-10-28 in deli-ai-lab: the fresh reviewer dispatch that hit
    // `DeepSeek Messages SSE event type mismatch` switched to its second instance, while the
    // resumed one had no chain and needed a manual re-dispatch.
    assert.deepEqual(
      secondProvider?.header.fallbackAttempt?.candidates.map(({ instance }) => instance),
      ["review-first", "review-second"],
      `a resumed dispatch has no provider fallback chain: ${JSON.stringify(secondProvider?.header)}`,
    );
    assert.equal(secondProvider?.header.fallbackAttempt?.attemptIndex, 0);
  } finally {
    await f.close();
  }
};

export const case_20: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, {
    closeoutProfile: "standard",
    autoSubmit: false,
    autoProviderSession: true,
    failProviderResume: true,
    uniqueCut: true,
  });
  try {
    await f.install();
    assert.equal((await f.submit()).outcome, "applied");
    const first = f.events().find((event) => event.type === "runtime_dispatch_requested");
    assert.ok(first?.type === "runtime_dispatch_requested");
    const reviewId = `review-${first.payload.dispatchId}`;
    await f.waitForProviderBinding(first.payload.dispatchId, "review-provider-session");
    f.failPending();
    await f.awaitOutcome(first.payload.runtimeSessionId);
    // The verdict itself returns the cut; the rework submit's automatic dispatch then tries
    // the rejected resume and falls back to a fresh reviewer session.
    assert.equal((await requestChanges(f, first.payload.runtimeSessionId, reviewId)).outcome, "applied");
    const nextExecution = "execution-review-fallback-next";
    assert.equal((await f.run({ kind: "task-start", taskId, executionId: nextExecution })).outcome, "applied");
    const secondReceipt = await f.submit(nextExecution);
    assert.equal(secondReceipt.outcome, "applied", JSON.stringify(secondReceipt));
    const dispatches = f.events().filter((event) => event.type === "runtime_dispatch_requested"),
      second = dispatches.at(-1)!;
    assert.equal(second.type, "runtime_dispatch_requested");
    const nextCut = (await showTask(f, taskId)).executions.find((execution) => execution.executionId === nextExecution);
    assert.ok(nextCut?.submission, "the resubmitted rework execution freezes its submission");
    assert.equal(
      second.payload.reviewTarget?.digest,
      submissionDigest(nextCut.submission as Parameters<typeof submissionDigest>[0]),
      "the rework dispatch target binds the exact submission shown for its execution",
    );
    // The submit receipt carries its review dispatch as a step; the step must name the fresh
    // fallback identity, not the rejected resume.
    const dispatchStep = ((secondReceipt.steps as readonly Record<string, unknown>[] | undefined) ?? []).find(
      (step) => typeof step.dispatchId === "string",
    );
    assert.ok(dispatchStep, `submit carries no dispatch step: ${JSON.stringify(secondReceipt)}`);
    assert.equal(
      dispatchStep.dispatchId,
      second.payload.dispatchId,
      `receipt must name the fresh fallback dispatch: ${JSON.stringify(secondReceipt)}`,
    );
    assert.equal(dispatchStep.runtimeSessionId, second.payload.runtimeSessionId);
    assert.equal(second.payload.resumedFromDispatchId, undefined, "fallback must own a fresh dispatch");
    assert.match(second.payload.dispatchKey, /execution-review-fallback-next/u);
    await f.waitForProviderBinding(first.payload.dispatchId, "review-provider-session");
    await f.waitForProviderBinding(second.payload.dispatchId, "review-provider-session-new");
    assert.equal(f.launches.length, 3, "initial launch, rejected resume, then fresh fallback");
    const fallback = f.launches.at(-1)!;
    assert.ok(!fallback.args.includes("review-provider-session"), "fallback argv must not resume the rejected session");
    assert.ok(fallback.prompt.includes("harness/tasks/") && fallback.prompt.includes("ha doc show --path"));
    assert.ok(fallback.prompt.includes(`${first.payload.dispatchId}.md`), "fallback must name the prior report");
    // The fallback owns a new dispatch identity, so its mission must name that identity's
    // registration id and report paths; the previous dispatch's report stays read-only input.
    const fallbackReport = `${f.packagePath}/artifacts/reports/${second.payload.dispatchId}.md`,
      fallbackFromFile = [...fallback.prompt.matchAll(/--from-file (\S+)/gu)].at(-1)?.[1]?.replace(/[.,;:]+$/u, "");
    assert.ok(
      fallback.prompt.includes(`--review-id review-${second.payload.dispatchId}`) &&
        fallbackFromFile !== undefined &&
        path.resolve(fallbackFromFile) ===
          path.join(fallback.cwd, "harness", ...fallbackReport.replace(/\.md$/u, ".json").split("/")),
      `fallback must register under its own dispatch identity: ${fallback.prompt}`,
    );
    assert.ok(
      fallback.prompt.includes("verify each previous finding") &&
        fallback.prompt.includes("new diff relative to the previous report's cut"),
      "fallback keeps the re-review scope bounded",
    );
    assert.ok(
      fallback.prompt.includes("breaks a current invariant or the production path is blocking") &&
        !fallback.prompt.includes("Do not reopen"),
      "a re-review keeps a newly found invariant or production-path defect blocking",
    );
    const registered = await f.reviewDispatchedArtifacts(
      second.payload.runtimeSessionId,
      second.payload.dispatchId,
      nextExecution,
    );
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    const stream = readDispatchStream(f.root, second.payload.dispatchId);
    assert.equal(stream?.providerSessionId, "review-provider-session-new");
  } finally {
    await f.close();
  }
};

export const case_21: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const runtimeSessionId = dispatchesOf(receipt)[0]!.runtimeSessionId!;
    const before = await showTask(f, taskId),
      startedBefore = f.events().filter((event) => event.type === "execution_started").length,
      denied = await f
        .cell()
        .run({ kind: "task-start", taskId, executionId: "execution-reviewer-escape" }, reviewerActor(runtimeSessionId));
    assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
    assert.equal(denied.code, "runtime_reviewer_lifecycle_forbidden", JSON.stringify(denied));
    const after = await showTask(f, taskId);
    assert.equal(after.task.iteration, before.task.iteration, "the implementation iteration must not move");
    assert.equal(
      f.events().filter((event) => event.type === "execution_started").length,
      startedBefore,
      "the reviewer could not open an implementation execution",
    );
    const transition = await f
      .cell()
      .run(
        { kind: "task-transition", taskId, status: "cancelled", reason: "reviewer must not cancel tasks" },
        reviewerActor(runtimeSessionId),
      );
    assert.equal(transition.outcome, "op_rejected", JSON.stringify(transition));
    assert.equal(transition.code, "runtime_reviewer_lifecycle_forbidden", JSON.stringify(transition));
    // A reviewer cannot aim its review packet at another task's package either.
    const task2 = "task-completion-review-cross",
      execution2 = "execution-completion-review-cross";
    await f.submitExtraTask(task2, execution2);
    const crossTask = await f.cell().run(
      {
        kind: "task-review-execution",
        taskId: task2,
        executionId: execution2,
        reviewId: "review-cross-task",
        fromFile: "harness/missing.json",
        executor: { kind: "agent", id: `runtime-session:${runtimeSessionId}` },
      },
      reviewerActor(runtimeSessionId),
    );
    assert.equal(crossTask.outcome, "op_rejected", JSON.stringify(crossTask));
    assert.equal(crossTask.code, "executor_binding_invalid", JSON.stringify(crossTask));
  } finally {
    await f.close();
  }
};

export const case_22: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const { dispatchId, runtimeSessionId } = dispatchesOf(receipt)[0]! as Required<DispatchStep>;
    const review = await f.reviewDispatchedArtifacts(runtimeSessionId, dispatchId);
    assert.equal(review.outcome, "applied", JSON.stringify(review));
    // Force a divergent archive collision: the mission path the archive would write already
    // exists with different content. The review is registered, so settlement stays honest.
    const mission = path.join(f.root, "harness", f.packagePath, "artifacts", "missions", `${dispatchId}.md`);
    mkdirSync(path.dirname(mission), { recursive: true });
    writeFileSync(mission, "divergent pre-existing mission artifact\n");
    const outcome = await f.settleReview(dispatchId, runtimeSessionId, "Reviewed and recorded.");
    assert.equal(outcome, "succeeded", "a registered review must not settle as a failed dispatch");
  } finally {
    await f.close();
  }
};

export const case_23: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const { dispatchId, runtimeSessionId } = dispatchesOf(receipt)[0]! as Required<DispatchStep>;
    const mission = path.join(f.root, "harness", f.packagePath, "artifacts", "missions", `${dispatchId}.md`);
    mkdirSync(path.dirname(mission), { recursive: true });
    writeFileSync(mission, "divergent pre-existing mission artifact\n");
    const outcome = await f.settleReview(dispatchId, runtimeSessionId, "Reviewed without registering.");
    assert.equal(outcome, "failed", "an unregistered review still fails archive settlement honestly");
  } finally {
    await f.close();
  }
};

export const case_24: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [taskId] });
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    const { dispatchId, runtimeSessionId } = dispatchesOf(receipt)[0]! as Required<DispatchStep>;
    const outcome = await f.settleReview(dispatchId, runtimeSessionId, "done", "# Review\n\nApproved.\n");
    assert.equal(outcome, "failed", "a report file alone is not a registered review witness");
    const report = path.join(f.root, "harness", f.packagePath, "artifacts", "reports", `${dispatchId}.md`);
    assert.ok(existsSync(report), `expected the authored report at ${report}`);
    const packet = report.replace(/\.md$/u, ".json");
    assert.equal(existsSync(packet), false, "no stray packet file is fabricated by the archive");
  } finally {
    await f.close();
  }
};

export const case_25: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, {
    closeoutProfile: "standard",
    create: { presetId: "standard-task", riskTier: "high" },
    uniqueCut: true,
  });
  try {
    await f.install();
    const laneAgent = await f.run({
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "data-migration",
        name: "Data migration reviewer",
        instructions:
          "Report the affected persisted data, the attach-migration registration, and the old-copy evidence.",
        runtimes: [{ type: "codex", model: "review-model" }],
        role: "reviewer",
      },
    });
    assert.equal(laneAgent.outcome, "applied", JSON.stringify(laneAgent));
    await f.cell().settlePendingMaterialization("path seat fixture delivery");
    const worktreePaths = execFileSync("git", ["-C", f.root, "worktree", "list", "--porcelain"], {
        encoding: "utf8",
      })
        .trim()
        .split("\n\n")
        .map((entry) => entry.split("\n").find((line) => line.startsWith("worktree ")))
        .filter((line): line is string => line !== undefined)
        .map((line) => realpathSync.native(line.slice("worktree ".length).trim())),
      checkout = worktreePaths.find((entry) => entry !== realpathSync.native(f.root));
    assert.ok(checkout, `expected the bound task worktree beside ${f.root}`);
    const surface = "packages/kernel/src/domain/settings.ts",
      commitSchemaSurface = (body: string) => {
        mkdirSync(path.dirname(path.join(checkout, surface)), { recursive: true });
        writeFileSync(path.join(checkout, surface), body);
        execFileSync("git", ["-C", checkout, "add", surface]);
        execFileSync("git", ["-C", checkout, "commit", "-qm", "feat: narrow a persisted field"]);
        return execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      };
    // The mechanism is off by default: with no configured rule the cut still dispatches exactly
    // one default-seat reviewer, never an extra professional one.
    const launchesBefore = f.launches.length;
    commitSchemaSurface("// first schema surface\n");
    const unconfigured = await f.run({ kind: "task-submit", taskId, executionId, amend: true });
    assert.equal(unconfigured.outcome, "applied", JSON.stringify(unconfigured));
    assert.ok(
      f
        .events()
        .some(
          (event) =>
            event.type === "runtime_dispatch_requested" &&
            event.payload.dispatchKey?.startsWith(`task-review:${taskId}:`),
        ),
      "the unconfigured cut still dispatches its default seat",
    );
    assert.equal(
      f
        .events()
        .some(
          (event) =>
            event.type === "runtime_dispatch_requested" && event.payload.dispatchKey?.startsWith("task-review-lane:"),
        ),
      false,
      "no separate path-review lane may be dispatched",
    );
    assert.equal(f.launches.length, launchesBefore + 1, "one default seat, never a parallel professional seat");
    const settings = await f.run({ kind: "settings-read" });
    const configured = await f.runPrincipal({
      kind: "settings-update",
      reviewPathReviewers: ["data-migration packages/kernel/src/domain/"],
      expectedVersion: settings.revision,
    });
    assert.equal(configured.outcome, "applied", JSON.stringify(configured));
    // The amended cut's frozen manifest now hits the configured path: its one seat is the
    // professional reviewer, and the default reviewer is not dispatched beside it.
    const beforeSeat = f.launches.length;
    // The second cut now seats data-migration, so the real flow would have run the copy tool and
    // landed its receipt in the task package before submit. Bind it to this cut, not the first.
    const seatCut = commitSchemaSurface("// second schema surface\n");
    await f.cell().settlePendingMaterialization("old data copy receipt preparation");
    writeOldDataCopyReceipt(f.root, f.packagePath, seatCut);
    const amended = await f.run({ kind: "task-submit", taskId, executionId, amend: true });
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));
    const seatDispatches = f
      .events()
      .filter(
        (event) =>
          event.type === "runtime_dispatch_requested" &&
          event.payload.role === "reviewer" &&
          event.payload.taskId === taskId,
      )
      .slice(-1);
    const seatDispatch = seatDispatches[0];
    assert.ok(seatDispatch?.type === "runtime_dispatch_requested", "the amended cut dispatched no reviewer");
    assert.equal(seatDispatch.payload.agentId, "data-migration", "the professional reviewer took the one seat");
    assert.equal(seatDispatch.payload.role, "reviewer");
    assert.equal(seatDispatch.payload.executionId, executionId);
    const seatLaunch = f.launches.find((launch) => launch.prompt.includes(seatDispatch.payload.dispatchId!));
    assert.ok(seatLaunch, `no provider launch carried the seat dispatch ${seatDispatch.payload.dispatchId!}`);
    assert.match(seatLaunch.prompt, /professional reviewer data-migration/u);
    assert.ok(seatLaunch.prompt.includes(JSON.stringify(surface)), seatLaunch.prompt);
    assert.match(seatLaunch.prompt, /grants no separate approval/u);
    assert.equal(f.launches.length, beforeSeat + 1, "replacing the seat still costs exactly one reviewer");
  } finally {
    await f.close();
  }
};

export const case_26: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const second = await f.run({
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "second-reviewer",
        name: "Second reviewer",
        instructions: "Inspect submitted bytes and record your independent verdict.",
        runtimes: [{ type: "codex", model: "review-model" }],
        role: "reviewer",
      },
    });
    assert.equal(second.outcome, "applied", JSON.stringify(second));
    // The automatic submit dispatch and the manual retry name the same single seat.
    assert.equal(f.launches.length, 1);
    const held = dispatchesOf(await f.run({ kind: "task-dispatch-review", taskIds: [taskId] }))[0]!;
    assert.equal(held.outcome, "already_dispatched");
    assert.equal(held.agentId, "closeout-reviewer");
    const refused = await f.run({ kind: "task-dispatch-review", taskIds: [taskId], agentId: "second-reviewer" });
    assert.equal(refused.outcome, "op_rejected", JSON.stringify(refused));
    assert.match(
      dispatchesOf(refused)[0]!.error ?? "",
      /already holds review dispatch \S+ by agent closeout-reviewer .*--agent second-reviewer was not dispatched/u,
    );
    assert.equal(f.launches.length, 1, "a held seat never adds a parallel reviewer");
  } finally {
    await f.close();
  }
};

export const case_27: CaseFn = async () => {
  const f = await fixture(false, true, false, false, false, { closeoutProfile: "standard", uniqueCut: true });
  try {
    await f.install();
    const planned = "task-completion-review-planned";
    await f.createPlannedTask(planned);
    assert.equal(
      (await f.run({ kind: "task-start", taskId: planned, executionId: "execution-planned" })).outcome,
      "applied",
    );
    const receipt = await f.run({ kind: "task-dispatch-review", taskIds: [planned] });
    assert.equal(receipt.outcome, "op_rejected", JSON.stringify(receipt));
    const steps = dispatchesOf(receipt);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]!.outcome, "failed");
    assert.match(steps[0]!.error ?? "", /not at the in-review gate/u);
    assert.equal(f.launches.length, 1, "the planned task must not add a reviewer launch");
    // The internal spawn path enforces the same invariant.
    await expectCoded(
      f.cell().spawnRuntime(
        {
          agentId: "closeout-reviewer",
          role: "reviewer",
          taskId: planned,
          cwd: { scope: "repo-root" },
          dispatchKey: "review-planned-target",
          prompt: "review",
        },
        owner,
      ),
      "review_admission_denied",
    );
  } finally {
    await f.close();
  }
};

async function assertUnmaterializedDecisionReviewLoop(
  t: test.TestContext,
  rootDir: string,
  repoName: string,
  storage: DaemonStorageConfig,
) {
  const repoId = workspaceId(repoName),
    launches: { cwd: string; prompt: string }[] = [],
    adminOwner = withPolicyGroup(
      { actor: { principal: owner.actor.principal, executor: null }, source: "local" as const },
      "admin",
    ),
    humanReviewer = withPolicyGroup(
      { actor: { principal: { personId: "person-human-reviewer" }, executor: null }, source: "local" as const },
      "admin",
    ),
    nodeSubmitter = withPolicyGroup(
      {
        actor: { principal: { personId: "person-node-reviewer" }, executor: null },
        source: { kind: "node", nodeId: "edge-reviewer" },
      },
      "admin",
    );
  mkdirSync(rootDir, { recursive: true });
  setFixtureAgentBinding(rootDir, "closeout-reviewer", "review-first");
  const cell = await openBootstrappedRepoCell({
    repoId,
    rootDir: canonicalRoot(rootDir),
    ownerId: repoName,
    storage,
    runtimeDaemonRoute: {
      userRoot: path.join(rootDir, "user"),
      daemonId: "fixture",
      endpoint: path.join(rootDir, "user.sock"),
    },
    runtimeInstances: () => [
      {
        schemaVersion: 2,
        instanceId: "review-first",
        name: "review-first",
        kindId: "codex",
        installationId: "installation-review",
        providerId: "openai",
        models: ["review-model"],
        defaultModel: "review-model",
        enabled: true,
        permissionMode: "read-only",
        codex: {
          reasoningEffort: null,
          fast: false,
          baseUrl: null,
          baseUrlConfigured: false,
          wire_api: null,
          requires_openai_auth: null,
          http_headers: null,
        },
        authMode: "subscription",
        authState: "configured",
        authReadiness: { status: "ready", code: null, hint: null },
        isolationState: "enforced",
      },
    ],
    prepareRuntimeLaunch: (instanceId, request) => ({
      definition: {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId,
        installationId: "installation-review",
        kindId: "codex",
        providerId: "openai",
        model: request.model ?? "review-model",
        reasoningEffort: null,
        fast: false,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      } satisfies AgentDefinitionSnapshot,
      installation: {
        installationId: "installation-review",
        kindId: "codex",
        executablePath: "/fixture/reviewer",
        version: "1.0.0",
        observedAt: "2026-09-12T00:00:00.000Z",
      },
      executablePath: "/fixture/reviewer",
      args: ["exec", "-"],
      env: {},
      cwd: request.cwd,
      prompt: request.prompt,
    }),
    runtimeLaunch: (prepared, persistence) => {
      launches.push({ cwd: prepared.cwd, prompt: prepared.prompt });
      const runtime = fixtureRuntimeProcess(t, persistence);
      return {
        pid: runtime.pid,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        terminate: runtime.terminate,
        terminateTree: runtime.terminateTree,
        onExit: () => undefined,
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
              id: "closeout-reviewer",
              name: "Reviewer",
              instructions: "Review.",
              runtimes: [{ type: "codex", model: "review-model" }],
              role: "reviewer",
            },
          },
          adminOwner,
        )
      ).outcome,
      "applied",
    );
    const proposed = await cell.run(
      {
        kind: "decision-propose",
        body: realizedDecisionBody("Unmaterialized PG decision review"),
        jsonInput: JSON.stringify({
          title: "Unmaterialized PG decision review",
          question: "Does review work without disk checkout?",
          riskTier: "high",
          urgency: "high",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: [] },
          chosen: [{ id: "CH1", text: "Read from projection" }],
          rejected: [{ id: "RJ1", text: "Require disk directory", whyNot: "Pure PG centers have no checkout" }],
          claims: [{ id: "C1", text: "Decision review closes without disk checkout.", loadBearing: true }],
          fulfillments: [],
        }),
      },
      adminOwner,
    );
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const decisionId = JSON.parse(String(proposed.evidence)).decisionId as string,
      digest = JSON.parse(String((await cell.run({ kind: "decision-show", decisionId }, adminOwner)).evidence)).decision
        .currentReviewContentDigest as string,
      decisionDir = path.join(rootDir, "harness", "decisions", `decision-${decisionId}`);
    assert.equal(existsSync(decisionDir), false, "unmaterialized center must not create decision directory on disk");
    const dispatched = await cell.run(
      { kind: "decision-dispatch-review", decisionId, expectedDigest: digest },
      adminOwner,
    );
    assert.equal(dispatched.outcome, "applied", JSON.stringify(dispatched));
    const step = dispatchesOf(dispatched)[0]!;
    assert.equal(step.outcome, "dispatched");
    assert.equal(launches.length, 1);
    assert.equal(path.resolve(launches[0]!.cwd), path.resolve(rootDir));
    const submitDoc = async (logicalPath: string, body: string) => {
      const ref = `doc-sync-claims/${sha256Text(logicalPath).slice(0, 32)}`,
        claim = path.join(resolveHarnessLayout(canonicalRoot(rootDir)).localRoot, ...ref.split("/")),
        classification = classifyTextualArtifactPath(logicalPath)!;
      mkdirSync(path.dirname(claim), { recursive: true });
      writeFileSync(claim, body);
      const res = await cell.run(
        {
          kind: "doc-submit",
          executionId: null,
          baseLedgerSha: cell.replica.ledgerCut()!,
          changes: [
            {
              path: logicalPath,
              baseBlobSha256: null,
              policyId: classification.policyId,
              candidate: {
                ref,
                sha256: sha256Text(body),
                size: Buffer.byteLength(body),
                mediaType: classification.mediaType,
              },
            },
          ],
        },
        nodeSubmitter,
      );
      assert.equal(res.outcome, "applied", JSON.stringify(res));
    };
    const reportRef = `decisions/decision-${decisionId}/artifacts/reports/${step.dispatchId}.md`,
      humanReportRef = `decisions/decision-${decisionId}/artifacts/reports/human-canonical.md`;
    await expectCoded(
      cell.run(
        {
          kind: "decision-review",
          decisionId,
          reviewId: `review-${step.dispatchId}`,
          reviewContentDigest: digest,
          verdict: "approved",
          reason: "Missing report must still fail.",
          findings: [],
          evidenceChecked: [],
          reportRef,
        },
        reviewerActor(step.runtimeSessionId!),
      ),
      "review_report_missing",
    );
    await submitDoc(reportRef, "# Dispatched review\n\nApproved from canonical projection.\n");
    await submitDoc(humanReportRef, "# Human review\n\nApproved from canonical projection.\n");
    assert.equal(existsSync(decisionDir), false, "doc-submit on unmaterialized center must not write disk directory");
    const r1 = await cell.run(
      {
        kind: "decision-review",
        decisionId,
        reviewId: `review-${step.dispatchId}`,
        reviewContentDigest: digest,
        verdict: "approved",
        reason: "Dispatched review reads canonical report.",
        findings: [],
        evidenceChecked: ["decision.md"],
        reportRef,
      },
      reviewerActor(step.runtimeSessionId!),
    );
    assert.equal(r1.outcome, "applied", JSON.stringify(r1));
    const r2 = await cell.run(
      {
        kind: "decision-review",
        decisionId,
        reviewId: "review-human-canonical",
        reviewContentDigest: digest,
        verdict: "approved",
        reason: "Human review reads canonical report.",
        findings: [],
        evidenceChecked: ["decision.md"],
        reportRef: humanReportRef,
      },
      humanReviewer,
    );
    assert.equal(r2.outcome, "applied", JSON.stringify(r2));
    const acc = await cell.run(
      {
        kind: "decision-accept",
        decisionId,
        reviewId: `review-${step.dispatchId}`,
        expectedDigest: digest,
        rationale: "Approved from canonical projection.",
        judgmentOnlyRationale: "Verified unmaterialized lifecycle.",
      },
      adminOwner,
    );
    assert.equal(acc.outcome, "applied", JSON.stringify(acc));
  } finally {
    await cell.close();
  }
}

export const case_28: CaseFn = async (t) => {
  const policyRoot = mkdtempSync(path.join(tmpdir(), "ha-decision-none-"));
  try {
    initRepo(policyRoot);
    await assertUnmaterializedDecisionReviewLoop(t, policyRoot, "decision-none-policy", {
      nodeTaskMaterializationPolicy: "none",
    });
  } finally {
    removeTempRepository(policyRoot);
  }
};

export const case_29: CaseFn = async (t) => {
  const pg = await pgRuntimeFixture();
  try {
    await assertUnmaterializedDecisionReviewLoop(t, path.join(pg.root, "repo"), "decision-pg-unmaterialized", {
      backend: "postgres",
      connectionString: pg.connectionString,
      authorityConnectionString: pg.managementConnectionString,
      materialize: false,
      scope: { tenantId: "t", projectId: "p", readers: [], policyEpoch: 1 },
    });
  } finally {
    await pg.pool.end();
    await pg.close();
  }
};

export const case_30: CaseFn = () => {
  const packetRoot = mkdtempSync(path.join(tmpdir(), "ha-decision-packet-fallback-")),
    decisionId = "dec_packet_fallback",
    dispatchId = `dispatch_${"a".repeat(24)}`,
    reportRef = `decisions/decision-${decisionId}/artifacts/reports/${dispatchId}.md`,
    packetRef = `decisions/decision-${decisionId}/artifacts/reports/${dispatchId}.json`,
    reportBody = "# Packet fallback review\n\nVerified.\n",
    packetBody = JSON.stringify({ reviewId: `review-${dispatchId}`, verdict: "approved" }),
    docs = new Map([[reportRef, { body: reportBody, blobSha256: sha256Text(reportBody) }]]),
    projection = {
      readRuntimeSession: () => ({ definitionSnapshotRef: "snap" }),
      readRuntimeDispatch: () => ({ payload: { dispatchId } }),
      readDocument: (target: string) => ({
        status: "ready",
        watermark: 1,
        sourceRevision: 1,
        document: docs.get(target) ?? null,
      }),
    } as never;
  try {
    openDispatchStream(packetRoot, {
      dispatchId,
      taskId: null,
      executionId: null,
      reviewTarget: { kind: "decision", decisionId, digest: "sha256:abc" },
      runtimeSessionId: "rs-1",
      instanceId: "review-first",
      startedAt: "2026-12-01T00:00:00.000Z",
    });
    const baseInput = {
      rootDir: packetRoot,
      projection,
      binding: {
        actor: { principal: owner.actor.principal, executor: { kind: "agent" as const, id: "runtime-session:rs-1" } },
        source: "local" as const,
      },
      action: {
        kind: "decision-review",
        decisionId,
        reviewId: `review-${dispatchId}`,
        reviewContentDigest: "sha256:abc",
        reportRef,
        fromFile: `harness/${packetRef}`,
      },
    };
    assert.throws(
      () => decisionReviewerArtifact(baseInput),
      (err: { code?: string }) => err.code === "review_report_missing",
    );
    docs.set(packetRef, { body: packetBody, blobSha256: sha256Text(packetBody) });
    assert.equal(decisionReviewerArtifact(baseInput)?.blobs[1]?.body, packetBody);
    const diskPacket = path.join(packetRoot, "harness", packetRef);
    mkdirSync(path.dirname(diskPacket), { recursive: true });
    writeFileSync(diskPacket, "   ");
    assert.throws(
      () => decisionReviewerArtifact(baseInput),
      (err: { code?: string }) => err.code === "review_report_invalid",
    );
  } finally {
    removeTempRepository(packetRoot);
  }
};
