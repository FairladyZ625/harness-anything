// harness-test-tier: integration
import test, { describe, after, before } from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeTaskEventReader, makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { REPLAY_TASK_GRAPH, taskLifecycleWritePlan, type TaskEventV1 } from "@harness-anything/kernel";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { acceptedWorkDecision, seedSettingsEvent, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { openGoldenBootstrappedRepoCell as openRepoCell } from "./fixtures/task-golden-cell.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { actor, git, initRepo } from "./task-surface.fixtures.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";

const ciBin = mkdtempSync(path.join(tmpdir(), "ha-submit-ci-bin-"));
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

test("work owner appends without a lease while outsider and ordinary task require one, including cold replay", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-work-progress-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  t.after(async () => {
    await cell?.close();
    removeTempRepository(rootDir);
  });
  initRepo(rootDir);
  cell = await openRepoCell({
    repoId: workspaceId("work-progress"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "work-progress",
  });
  const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  const decisionRef = await acceptedWorkDecision(cell, binding, "work-progress");
  for (const [taskId, presetId, taskClass] of [
    ["task_work_progress", "create-work", "work"],
    ["task_leaf_progress", "standard-task", "standard"],
  ] as const) {
    const created = await cell.run(
      {
        kind: "task-create",
        taskId,
        title: taskId,
        presetId,
        taskClass,
        ...(taskClass === "work" ? { decisionRef } : {}),
      },
      binding,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
  }
  const append = { kind: "task-progress-append", taskId: "task_work_progress", text: "Owner inspection", evidence: [] };
  const outsider = await cell.run(
    append,
    withPolicyGroup({ actor: { principal: { personId: "outsider" }, executor: null }, source: "local" }, "admin"),
  );
  assert.equal(outsider.code, "progress_lease_required", JSON.stringify(outsider));
  const leaf = await cell.run({ ...append, taskId: "task_leaf_progress" }, binding);
  assert.equal(leaf.code, "progress_lease_required", JSON.stringify(leaf));
  const accepted = await cell.run(append, binding);
  assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
  assert.equal(accepted.executionId, "");
  const delegated = await cell.run(
    { ...append, text: "CEO inspection" },
    withPolicyGroup({ actor: { ...actor, executor: { kind: "agent", id: "ceo-session" } }, source: "local" }, "admin"),
  );
  assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
  await waitForFixturePublication(cell, delegated.opId, binding);
  await cell.close();
  cell = undefined;
  const store = makeTaskEventStore({ repoId: "work-progress", rootDir });
  const projection = makeTaskProjection({ rootDir, eventStore: store });
  try {
    projection.rebuild();
    const rows = projection.readProgress("task_work_progress").rows;
    assert.deepEqual(
      rows.map(({ payload }) => payload.text),
      ["Owner inspection", "CEO inspection"],
    );
    assert.equal(projection.read("task_work_progress").snapshot.executions.length, 0);
  } finally {
    projection.close();
  }
});

test("task create rejects ids that cannot form task entity references", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-id-ref-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("task-id-ref"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "task-id-ref-create",
  });
  t.after(async () => {
    await cell.close();
    removeTempRepository(rootDir);
  });
  const rejected = await cell.run(
    { kind: "task-create", taskId: "t0", title: "Invalid id" },
    withPolicyGroup({ actor, source: "local" }, "admin"),
  );
  assert.equal(rejected.outcome, "op_rejected");
  assert.equal(rejected.code, "invalid_field");
  const accepted = await cell.run(
    { kind: "task-create", taskId: "task-t0", title: "Valid id" },
    withPolicyGroup({ actor, source: "local" }, "admin"),
  );
  assert.equal(accepted.outcome, "applied");
  // Bench F7: the same admission guard covers every lifecycle identity, not only task create.
  const proposed = await cell.run(
      {
        kind: "decision-propose",
        body: "# Reckon target\n\n## 背景\n\nA decision needs a delivery task.\n\n## 权衡\n\nCompare delivery with skipping the work.\n\n## 结论\n\nDeliver through the task.\n",
        jsonInput: JSON.stringify({
          title: "Reckon target",
          question: "Which task delivers it?",
          riskTier: "low",
          urgency: "low",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon"], productLines: ["harness-anything"] },
          chosen: [{ id: "CH1", text: "Deliver it" }],
          rejected: [{ id: "RJ1", text: "Skip it", whyNot: "It is needed" }],
          claims: [{ id: "C1", text: "It is needed", loadBearing: false }],
        }),
      },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    ),
    decisionId = (JSON.parse(String(proposed.evidence)) as { readonly decisionId: string }).decisionId;
  for (const action of [
    { kind: "decision-reckon", decisionId, taskId: "t0" },
    { kind: "task-start", commandType: "StartExecution", taskId: "task-t0", executionId: "exec.1" },
    { kind: "task-review-execution", commandType: "RecordReview", taskId: "task-t0", reviewId: "review.1" },
  ]) {
    const refused = await cell.run(action, withPolicyGroup({ actor, source: "local" }, "admin"));
    assert.deepEqual([refused.outcome, refused.code], ["op_rejected", "invalid_field"], JSON.stringify(refused));
  }
  const listed = await cell.run({ kind: "task-list" }, withPolicyGroup({ actor, source: "local" }, "admin"));
  assert.match(String(listed.evidence), /task-t0/u);
});

test("task create publishes complete metadata and first-class relations survive cold rebuild", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-surface-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-surface"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-surface-create",
      now: () => "2026-08-15T00:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-create",
            taskId: "task_dependency",
            title: "Dependency",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const created = (await cell.run(
      {
        kind: "task-create",
        taskId: "task_surface",
        title: "Surface",
        idempotencyKey: "surface-once",
        parentTaskId: "task_dependency",
        workKind: "feat",
        riskTier: "high",
        urgency: "medium",
        verticalId: "software/coding",
        presetId: "standard-task",
        profileId: "baseline",
        slug: "surface",
        surfaces: ["ha task create", "packages/kernel"],
        locale: "zh-CN",
      },
      binding,
    )) as Record<string, unknown>;
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    assert.equal(created.packagePath, "tasks/task_surface-surface");
    const event = makeTaskEventReader({ repoId: "task-surface", rootDir })
      .read()
      .events.find(
        (candidate) => candidate.schema === "task-bootstrap-event/v1" && candidate.taskId === "task_surface",
      );
    assert.ok(event && event.schema === "task-bootstrap-event/v1");
    assert.deepEqual(event.payload.task.metadata, {
      idempotencyKey: "surface-once",
      parentTaskId: "task_dependency",
      workKind: "feat",
      riskTier: "high",
      riskTierFlowVersion: 1,
      urgency: "medium",
      verticalId: "software/coding",
      presetId: "standard-task",
      profileId: "baseline",
      moduleKey: null,
      slug: "surface",
      surfaces: ["ha task create", "packages/kernel"],
      fromLegacyId: null,
    });
    const surfaceGrant = await cell.run(
      {
        kind: "task-amend",
        taskId: "task_surface",
        patches: [{ field: "surfaces", value: '["harness/skills/test-isolation/**"]' }],
      },
      binding,
    );
    assert.equal(surfaceGrant.outcome, "applied", JSON.stringify(surfaceGrant));
    const grantEvent = makeTaskEventReader({ repoId: "task-surface", rootDir })
      .read()
      .events.find(
        (candidate) =>
          candidate.schema === "task-event/v1" &&
          candidate.type === "task_amended" &&
          candidate.taskId === "task_surface",
      );
    assert.ok(grantEvent && grantEvent.schema === "task-event/v1" && grantEvent.type === "task_amended");
    assert.deepEqual(grantEvent.payload.task.metadata?.surfaces, ["harness/skills/test-isolation/**"]);
    const invalidSurfaceGrant = await cell.run(
      { kind: "task-amend", taskId: "task_surface", patches: [{ field: "surfaces", value: "not-json" }] },
      binding,
    );
    assert.equal(invalidSurfaceGrant.outcome, "op_rejected", JSON.stringify(invalidSurfaceGrant));
    assert.equal(invalidSurfaceGrant.code, "invalid_amend");
    const runtimeContext = await cell.read("repo.tasks.runtimeContext.read", { taskId: "task_surface" }, binding);
    assert.equal(runtimeContext.schema, "task-runtime-context-read/v3");
    assert.equal(runtimeContext.riskTierFlowVersion, 1);
    assert.match(runtimeContext.reviewerNote, /closeout-reviewer/u);
    assert.equal("relations" in event.payload.task, false);
    const related = await cell.run(
      {
        kind: "relation-relate",
        sourceRef: "task/task_surface",
        targetRef: "task/task_dependency",
        relationType: "depends-on",
        rationale: "Dependency must land first",
        expectedVersion: 0,
      },
      binding,
    );
    assert.equal(related.outcome, "applied", JSON.stringify(related));
    // Writes return at acceptance; the worktree follower settles afterwards, so wait before reading the package.
    await waitForFixturePublication(cell, related.opId, binding);
    const index = readFileSync(path.join(rootDir, "harness/tasks/task_surface-surface/INDEX.md"), "utf8"),
      contract = JSON.parse(
        readFileSync(path.join(rootDir, "harness/tasks/task_surface-surface/task-contract.json"), "utf8"),
      ) as Record<string, unknown>;
    assert.doesNotMatch(index, /relations:/u);
    assert.equal((contract.metadata as { moduleKey: string | null }).moduleKey, null);
    const replay = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId: "task-surface", rootDir }),
      }),
      task = replay.read("task_surface").snapshot.task,
      edge = replay.readRelationQuery({}).rows.find((candidate) => candidate.sourceRef === "task/task_surface");
    replay.close();
    assert.equal(task?.metadata.parentTaskId, "task_dependency");
    assert.equal(task?.metadata.moduleKey, null);
    assert.equal(task?.metadata.riskTier, "high");
    assert.equal(edge?.targetRef, "task/task_dependency");
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("task lifecycle mutations publish L1 events, exact documents, and replayable dispositions", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-lifecycle-surface-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-lifecycle-surface"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-lifecycle-surface",
      now: () => "2026-08-15T01:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    for (const [taskId, title] of [
      ["task_lifecycle", "Lifecycle"],
      ["task_replacement", "Replacement"],
      ["task_reviewing", "Reviewing"],
    ] as const) {
      const created = await cell.run({ kind: "task-create", taskId, title, profileId: "baseline" }, binding);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
    }
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-start",
            taskId: "task_lifecycle",
            executionId: "exe_surface",
            ttlMs: 60_000,
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-release",
            taskId: "task_lifecycle",
            reason: "Pause before changing scope",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-transition",
            taskId: "task_lifecycle",
            status: "blocked",
            reason: "Waiting on scope",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const unblocked = await cell.run({ kind: "task-transition", taskId: "task_lifecycle", status: "active" }, binding);
    assert.equal(unblocked.outcome, "applied");
    const plannedActivation = await cell.run(
      {
        kind: "task-transition",
        taskId: "task_replacement",
        status: "active",
        reason: "Bypass task start",
      },
      binding,
    );
    assert.equal(plannedActivation.outcome, "op_rejected");
    assert.equal(plannedActivation.code, "invalid_transition");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-start",
            taskId: "task_reviewing",
            executionId: "exe_reviewing",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const deliveryRoot = path.join(rootDir, ".worktrees", "task_reviewing");
    writeFileSync(path.join(deliveryRoot, "README.md"), "# Task lifecycle fixture delivery\n");
    git(deliveryRoot, "add", "README.md");
    git(deliveryRoot, "commit", "-qm", "fixture delivery");
    writeFileSync(
      path.join(rootDir, "harness/tasks/task_reviewing-reviewing/closeout.md"),
      "# Closeout\n\n## Summary\n\nStatus routing delivery is ready for review.\n\n## Verification\n\nDaemon integration assertions exercise lifecycle events and dispositions.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nAll task status routes consume the canonical projection.\n",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-submit",
            taskId: "task_reviewing",
            executionId: "exe_reviewing",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const submittedProgress = await cell.run(
      {
        kind: "task-progress-append",
        taskId: "task_reviewing",
        text: "Late review judgment",
        evidence: [],
      },
      binding,
    );
    assert.equal(submittedProgress.outcome, "op_rejected");
    assert.equal(submittedProgress.code, "progress_lease_required");
    // Post-release backfill: only the task creator may append with --as-owner, and the entry is marked.
    const outsiderBackfill = await cell.run(
      {
        kind: "task-progress-append",
        taskId: "task_reviewing",
        text: "Outsider backfill",
        evidence: [],
        asOwner: true,
      },
      withPolicyGroup(
        { actor: { principal: { personId: "person-outsider" }, executor: null }, source: "local" as const },
        "admin",
      ),
    );
    assert.equal(outsiderBackfill.outcome, "op_rejected");
    assert.equal(outsiderBackfill.code, "progress_lease_required");
    const ownerBackfill = await cell.run(
      {
        kind: "task-progress-append",
        taskId: "task_reviewing",
        text: "Owner handoff after submit",
        evidence: [],
        asOwner: true,
      },
      binding,
    );
    assert.equal(ownerBackfill.outcome, "applied", JSON.stringify(ownerBackfill));
    await waitForFixturePublication(cell, ownerBackfill.opId, binding);
    const backfilledBody = readFileSync(
      path.join(rootDir, "harness/tasks/task_reviewing-reviewing/progress.md"),
      "utf8",
    );
    assert.match(backfilledBody, /\(owner backfill\)/u);
    assert.match(backfilledBody, /Owner handoff after submit/u);
    const submittedRestart = await cell.run(
      {
        kind: "task-start",
        taskId: "task_reviewing",
        executionId: "exe_reviewing",
      },
      binding,
    );
    assert.equal(submittedRestart.outcome, "op_rejected");
    assert.equal(submittedRestart.code, "invalid_transition");
    const reviewActivation = await cell.run(
      {
        kind: "task-transition",
        taskId: "task_reviewing",
        status: "active",
        reason: "Bypass review outcome",
      },
      binding,
    );
    assert.equal(reviewActivation.outcome, "op_rejected");
    assert.equal(reviewActivation.code, "invalid_transition");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-transition",
            taskId: "task_lifecycle",
            status: "done",
            reason: "bypass",
          },
          binding,
        )
      ).outcome,
      "op_rejected",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-amend",
            taskId: "task_lifecycle",
            patches: [
              { field: "title", value: "Lifecycle amended" },
              { field: "taskClass", value: "work" },
            ],
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const riskTierAmend = await cell.run(
      { kind: "task-amend", taskId: "task_lifecycle", patches: [{ field: "riskTier", value: "high" }] },
      binding,
    );
    assert.equal(riskTierAmend.outcome, "op_rejected", JSON.stringify(riskTierAmend));
    // dec_5F7E74F1: the retired module grouping and milestone class are no longer amendable.
    for (const patch of [
      { field: "taskClass", value: "container" },
      { field: "taskClass", value: "milestone" },
      { field: "moduleKey", value: "daemon" },
    ])
      assert.equal(
        (await cell.run({ kind: "task-amend", taskId: "task_lifecycle", patches: [patch] }, binding)).outcome,
        "op_rejected",
        JSON.stringify(patch),
      );
    const related = await cell.run(
      {
        kind: "relation-relate",
        sourceRef: "task/task_lifecycle",
        targetRef: "task/task_replacement",
        relationType: "depends-on",
        rationale: "Replacement establishes the new contract",
        expectedVersion: 0,
      },
      binding,
    );
    assert.equal(related.outcome, "applied", JSON.stringify(related));
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-archive",
            taskId: "task_lifecycle",
            reason: "Scope retired",
            archivedBy: "person-surface",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-reopen",
            taskId: "task_lifecycle",
            reason: "Scope restored",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-supersede",
            oldTaskId: "task_lifecycle",
            byTaskId: "task_replacement",
            confirm: "task_lifecycle",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-delete",
            taskId: "task_replacement",
            mode: "hard",
            confirm: "task_replacement",
            reason: "destructive",
          },
          binding,
        )
      ).outcome,
      "op_rejected",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-delete",
            taskId: "task_replacement",
            mode: "soft",
            reason: "Duplicate",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-reopen",
            taskId: "task_replacement",
            reason: "Not a duplicate",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const taskRead = (await cell.run({ kind: "task-show", taskId: "task_lifecycle" }, binding)) as Record<
        string,
        unknown
      >,
      replacementRead = (await cell.run({ kind: "task-show", taskId: "task_replacement" }, binding)) as Record<
        string,
        unknown
      >;
    assert.match(String(taskRead.evidence), /"taskClass":"work"/u);
    assert.match(String(taskRead.evidence), /"packageDisposition":"archived"/u);
    assert.match(String(taskRead.evidence), /"supersededBy":"task_replacement"/u);
    assert.match(String(replacementRead.evidence), /"packageDisposition":"active"/u);
    const events = makeTaskEventReader({
      repoId: "task-lifecycle-surface",
      rootDir,
    })
      .read()
      .events.filter((event) => event.schema === "task-event/v1")
      .map((event) => event.type);
    for (const type of [
      "lease_released",
      "task_transitioned",
      "task_amended",
      "task_archived",
      "task_reopened",
      "task_superseded",
      "task_deleted",
    ])
      assert.ok(events.includes(type as never), `${type} missing from ${events.join(",")}`);
    assert.equal(
      makeTaskEventReader({ repoId: "task-lifecycle-surface", rootDir })
        .read()
        .events.some((event) => event.schema === "relation-event/v1" && event.type === "relation_created"),
      true,
    );
    const replay = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId: "task-lifecycle-surface", rootDir }),
      }),
      lifecycle = replay.read("task_lifecycle").snapshot.task,
      replacement = replay.read("task_replacement").snapshot.task,
      edge = replay
        .readRelationQuery({})
        .rows.find((row) => row.sourceRef === "task/task_lifecycle" && row.targetRef === "task/task_replacement");
    replay.close();
    assert.equal(lifecycle?.title, "Lifecycle amended");
    assert.equal(lifecycle?.metadata.riskTier, "medium");
    assert.equal(lifecycle?.metadata.moduleKey, null);
    assert.equal(lifecycle?.packageDisposition, "archived");
    assert.equal(replacement?.packageDisposition, "active");
    assert.equal(edge?.relationType, "depends-on");
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("a lifecycle rejection bound to a declared criterion reports the guard's own reason", async (t) => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-rejection-reason-"));
  initRepo(rootDir);
  const cell = await openRepoCell({
    repoId: workspaceId("task-rejection-reason"),
    rootDir: canonicalRoot(rootDir),
    ownerId: "task-rejection-reason",
  });
  t.after(async () => {
    await cell.close();
    removeTempRepository(rootDir);
  });
  await cell.run(
    { kind: "task-create", taskId: "task-reason", title: "Reason" },
    withPolicyGroup({ actor, source: "local" }, "admin"),
  );
  const refused = await cell.run(
    {
      kind: "task-review-execution",
      commandType: "RecordReview",
      taskId: "task-reason",
      reviewId: "review-reason",
      jsonInput: JSON.stringify({
        verdict: "approved",
        reason: "Looks done.",
        evidenceChecked: ["read"],
        findings: [],
        resolutions: [],
      }),
    },
    withPolicyGroup({ actor, source: "local" }, "admin"),
  );
  assert.equal(refused.unmetCriteria?.[0]?.ref, "task-lifecycle-review-transitions/review.validate");
  assert.match(String(refused.rejectionExplanation), /Current submitted execution candidates: none/u);
  assert.notEqual(refused.rejectionExplanation, refused.unmetCriteria?.[0]?.explain);
});

test("cancellation and reinstatement are audited and terminal tasks require supersede instead of reopen", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-terminal-surface-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-terminal-surface"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-terminal-surface",
      now: () => "2026-08-15T02:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    await cell.run(
      {
        kind: "task-create",
        taskId: "task_terminal",
        title: "Terminal",
        profileId: "baseline",
      },
      binding,
    );
    const bareCancellation = await cell.run(
      {
        kind: "task-transition",
        taskId: "task_terminal",
        status: "cancelled",
      },
      binding,
    );
    assert.equal(bareCancellation.outcome, "op_rejected");
    assert.equal(bareCancellation.code, "missing_field");
    assert.deepEqual(bareCancellation.diagnostic, {
      kind: "validation",
      entity: "task-transition",
      field: "reason",
      actual: "missing",
      expectation: "a non-empty cancellation reason",
    });
    const cancelled = await cell.run(
      {
        kind: "task-transition",
        taskId: "task_terminal",
        status: "cancelled",
        reason: "Audited cancellation after invalid scope",
      },
      binding,
    );
    assert.equal(cancelled.outcome, "applied");
    const bareReinstate = await cell.run(
      { kind: "task-transition", taskId: "task_terminal", status: "planned" },
      binding,
    );
    assert.equal(bareReinstate.outcome, "op_rejected");
    assert.equal(bareReinstate.code, "missing_field");
    const expectedVersion = cancelled.revision,
      [reinstated, staleReinstate] = await Promise.all([
        cell.run(
          {
            kind: "task-transition",
            taskId: "task_terminal",
            status: "planned",
            reason: "Owner adjudicated rollback",
            expectedVersion,
          },
          binding,
        ),
        cell.run(
          {
            kind: "task-transition",
            taskId: "task_terminal",
            status: "planned",
            reason: "Concurrent rollback",
            expectedVersion,
          },
          binding,
        ),
      ]);
    assert.equal(reinstated.outcome, "applied");
    assert.equal(staleReinstate.outcome, "op_rejected");
    assert.equal(staleReinstate.code, "invalid_transition");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-transition",
            taskId: "task_terminal",
            status: "cancelled",
            force: true,
            reason: "Scope remains withdrawn",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const leased = await cell.run(
      {
        kind: "task-create",
        taskId: "task_leased",
        title: "Leased terminal",
        profileId: "baseline",
      },
      binding,
    );
    await waitForWorktree(cell, leased);
    await realizeTaskPlanFixture(rootDir, String(leased.packagePath), (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
    );
    assert.equal(
      (await cell.run({ kind: "task-start", taskId: "task_leased", executionId: "execution_leased" }, binding)).outcome,
      "applied",
    );
    const leasedCancellation = await cell.run(
      {
        kind: "task-transition",
        taskId: "task_leased",
        status: "cancelled",
        reason: "Cancellation requires execution confirmation",
      },
      binding,
    );
    assert.equal(leasedCancellation.outcome, "op_rejected");
    assert.equal(leasedCancellation.code, "missing_field");
    assert.deepEqual(leasedCancellation.diagnostic, {
      kind: "validation",
      entity: "task-transition",
      field: "force",
      actual: "missing",
      expectation: "--force after execution has started",
    });
    await cell.run(
      {
        kind: "task-archive",
        taskId: "task_terminal",
        reason: "Retain cancellation audit",
      },
      binding,
    );
    const reopen = await cell.run({ kind: "task-reopen", taskId: "task_terminal", reason: "More work" }, binding);
    assert.equal(reopen.outcome, "op_rejected");
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("aggregate-authored status events rebuild to the exact hot snapshot", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-status-replay-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-status-replay"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-status-replay",
      now: () => "2026-08-15T02:15:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-create",
            taskId: "task_status_replay",
            title: "Status replay",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-transition",
            taskId: "task_status_replay",
            status: "blocked",
            reason: "Waiting for a dependency",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-transition",
            taskId: "task_status_replay",
            status: "active",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-transition",
            taskId: "task_status_replay",
            status: "blocked",
            reason: "Dependency regressed",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-transition",
            taskId: "task_status_replay",
            status: "cancelled",
            force: true,
            reason: "Scope withdrawn",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const taskList = await cell.read("repo.tasks.list"),
      hot = taskList.rows.find((row) => row.taskId === "task_status_replay")?.snapshot;
    assert.ok(hot, JSON.stringify(taskList));
    await cell.close();
    cell = undefined;
    const store = makeTaskEventReader({ repoId: "task-status-replay", rootDir }),
      replay = makeTaskProjection({ rootDir, eventStore: store });
    assert.deepEqual(
      store
        .read()
        .events.filter((event) => event.schema === "task-event/v1")
        .map((event) => event.type),
      ["task_transitioned", "task_transitioned", "task_transitioned", "task_transitioned"],
    );
    replay.close();
    rmSync(replay.path, { force: true });
    const rebuilt = replay.rebuild(),
      cold = replay.read("task_status_replay").snapshot,
      hotLifecycle = hot.task ? { ...hot, task: { ...hot.task } } : hot;
    if (hotLifecycle.task) delete (hotLifecycle.task as { assignment?: unknown }).assignment;
    assert.equal(rebuilt.watermark, store.readHead()?.revision);
    assert.deepEqual(cold, hotLifecycle);
    replay.close();
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("batch archive preflights every selected task before publishing any event", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-archive-preflight-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-archive-preflight"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-archive-preflight",
      now: () => "2026-08-15T02:30:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    await cell.run(
      {
        kind: "task-create",
        taskId: "task_archive_valid",
        title: "Archive valid",
      },
      binding,
    );
    const before = makeTaskEventReader({
      repoId: "task-archive-preflight",
      rootDir,
    }).read().events.length;
    const receipt = await cell.run(
      {
        kind: "task-archive",
        taskIds: ["task_archive_valid", "task_archive_missing"],
        reason: "Batch retirement",
      },
      binding,
    );
    assert.equal(receipt.outcome, "op_rejected");
    assert.equal(makeTaskEventReader({ repoId: "task-archive-preflight", rootDir }).read().events.length, before);
    assert.match(
      String((await cell.run({ kind: "task-show", taskId: "task_archive_valid" }, binding)).evidence),
      /"packageDisposition":"active"/u,
    );
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("contract migration keeps incomplete legacy L1 tasks in the manual queue", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-contract-manual-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    seedSettingsEvent({ repoId: "task-contract-manual", rootDir });
    const workspaceRevision = makeTaskEventReader({ repoId: "task-contract-manual", rootDir }).read().revision + 1;
    const event: TaskEventV1 = {
      schema: "task-event/v1",
      eventId: "event-legacy",
      workspaceRevision,
      opId: "op-legacy",
      taskId: "task_legacy_l1",
      type: "task_created",
      actor,
      source: "local",
      occurredAt: "2026-08-15T02:45:00.000Z",
      payload: {
        task: {
          schema: "task/v2",
          taskId: "task_legacy_l1",
          title: "Legacy L1",
          taskClass: "standard",
          status: "planned",
          graph: REPLAY_TASK_GRAPH,
          currentNode: "implementation",
          iteration: 0,
          createdBy: actor,
          completionGateIds: [],
          presetSnapshotDigest: null,
          pinned: false,
        },
      },
    };
    const seed = makeTaskEventStore({ repoId: "task-contract-manual", rootDir });
    seed.append({
      event,
      plan: taskLifecycleWritePlan(event),
      blobs: [],
    });
    await seed.drain();
    cell = await openRepoCell({
      repoId: workspaceId("task-contract-manual"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-contract-manual",
      now: () => "2026-08-15T02:45:00.000Z",
    });
    const revisionBeforeDryRun = makeTaskEventReader({ repoId: "task-contract-manual", rootDir }).read().revision;
    const receipt = await cell.run(
      {
        kind: "task-contract-migrate",
        mode: "dry-run",
        taskId: "task_legacy_l1",
      },
      withPolicyGroup({ actor, source: "local" }, "admin"),
    );
    assert.equal(receipt.outcome, "pending");
    assert.equal(receipt.acceptance, null);
    assert.equal(receipt.proof, undefined);
    assert.equal(
      makeTaskEventReader({ repoId: "task-contract-manual", rootDir }).read().revision,
      revisionBeforeDryRun,
    );
    assert.match(String(receipt.evidence), /"status":"manual"[\s\S]*"reason":"contract_metadata_incomplete"/u);
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("task move refuses cyclic parents and the receipt names the landed work", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-move-guard-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-move-guard"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-move-guard",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const decisionRef = await acceptedWorkDecision(cell, binding, "task-move-guard");
    for (const action of [
      { kind: "task-create", taskId: "task_friction_work", title: "Friction work", taskClass: "work", decisionRef },
      { kind: "task-create", taskId: "task_other_work", title: "Other work", taskClass: "work", decisionRef },
      {
        kind: "task-create",
        taskId: "task_movable",
        title: "Movable lane",
        parentTaskId: "task_other_work",
      },
      {
        kind: "task-create",
        taskId: "task_movable_child",
        title: "Movable lane child",
        parentTaskId: "task_movable",
      },
    ] as const) {
      const created = await cell.run(action, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(action));
      await waitForFixturePublication(cell, created.opId, binding);
    }
    const move = (parentTaskId: string) =>
      cell!.run(
        { kind: "task-amend", taskId: "task_movable", patches: [{ field: "parentTaskId", value: parentTaskId }] },
        binding,
      );
    // A task cannot become its own ancestor: self, own descendant, and a missing parent all refuse.
    assert.equal((await move("task_movable")).code, "parent_cycle");
    assert.equal((await move("task_movable_child")).code, "parent_cycle");
    assert.equal((await move("task_missing_parent")).code, "parent_not_found");
    // Moving to a task outside its own subtree applies; the subtree follows and the receipt
    // names the work the task landed in as its calculated next step.
    const landed = (await move("task_friction_work")) as Record<string, unknown>;
    assert.equal(landed.outcome, "applied", JSON.stringify(landed));
    await waitForFixturePublication(cell, String(landed.opId), binding);
    assert.ok(
      (landed.next as { readonly command?: string }[]).some(
        ({ command }) => command === "ha work show task_friction_work",
      ),
      `move receipt must name the landed work: ${JSON.stringify(landed.next)}`,
    );
    const replay = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId: "task-move-guard", rootDir }),
      }),
      moved = replay.read("task_movable").snapshot.task,
      child = replay.read("task_movable_child").snapshot.task;
    replay.close();
    assert.equal(moved?.metadata?.parentTaskId, "task_friction_work");
    assert.equal(child?.metadata?.parentTaskId, "task_movable");
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("task move re-hangs a leased task while every other amendment stays fenced", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-move-lease-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-move-lease"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-move-lease",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const decisionRef = await acceptedWorkDecision(cell, binding, "task-move-lease");
    for (const action of [
      { kind: "task-create", taskId: "task_lease_work_a", title: "Lease work a", taskClass: "work", decisionRef },
      { kind: "task-create", taskId: "task_lease_work_b", title: "Lease work b", taskClass: "work", decisionRef },
    ] as const) {
      const created = await cell.run(action, binding);
      assert.equal(created.outcome, "applied", JSON.stringify(action));
      await waitForFixturePublication(cell, created.opId, binding);
    }
    const leased = await cell.run(
      { kind: "task-create", taskId: "task_move_leased", title: "Leased lane", parentTaskId: "task_lease_work_a" },
      binding,
    );
    assert.equal(leased.outcome, "applied", JSON.stringify(leased));
    await waitForFixturePublication(cell, leased.opId, binding);
    const packagePath = String((leased as Record<string, unknown>).packagePath);
    await waitForWorktree(cell, leased);
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
    );
    const started = await cell.run(
      { kind: "task-start", taskId: "task_move_leased", executionId: "exe_move_leased", ttlMs: 3_600_000 },
      binding,
    );
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    // A pure re-hang does not disturb the executing holder: the move applies under the live lease.
    const moved = (await cell.run(
      {
        kind: "task-amend",
        taskId: "task_move_leased",
        patches: [{ field: "parentTaskId", value: "task_lease_work_b" }],
      },
      binding,
    )) as Record<string, unknown>;
    assert.equal(moved.outcome, "applied", JSON.stringify(moved));
    await waitForFixturePublication(cell, String(moved.opId), binding);
    // Every other mutation still waits for release, and the cyclic-parent refusal holds under lease.
    const retitle = await cell.run(
      {
        kind: "task-amend",
        taskId: "task_move_leased",
        patches: [{ field: "title", value: "Retitled under lease" }],
      },
      binding,
    );
    assert.equal(retitle.outcome, "op_rejected");
    assert.equal(retitle.code, "active_lease");
    const cycle = await cell.run(
      {
        kind: "task-amend",
        taskId: "task_move_leased",
        patches: [{ field: "parentTaskId", value: "task_move_leased" }],
      },
      binding,
    );
    assert.equal(cycle.outcome, "op_rejected");
    assert.equal(cycle.code, "parent_cycle");
    const replay = makeTaskProjection({
        rootDir,
        eventStore: makeTaskEventReader({ repoId: "task-move-lease", rootDir }),
      }),
      movedTask = replay.read("task_move_leased").snapshot.task;
    replay.close();
    assert.equal(movedTask?.metadata?.parentTaskId, "task_lease_work_b");
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

test("task amend refuses to retitle a plan with unsynced local edits, then retitles once synced", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-amend-prose-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-amend-prose"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-amend-prose",
      now: () => "2026-09-22T00:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const created = await cell.run(
      { kind: "task-create", taskId: "task_amendprose", title: "Delete the module", profileId: "baseline" },
      binding,
    );
    assert.equal(created.outcome, "applied");
    await waitForFixturePublication(cell, created.opId, binding);
    const packagePath = String((created as Record<string, unknown>).packagePath);
    await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
    );
    const authoredPlan = path.join(rootDir, "harness", packagePath, "task_plan.md");
    // Rewrite the plan body on disk WITHOUT doc sync — the silent-clobber incident shape.
    const unsyncedBody = `${readFileSync(authoredPlan, "utf8")}\nDIRECTION FLIPPED: repair, not delete. This rewrite must survive any title amend.\n`;
    writeFileSync(authoredPlan, unsyncedBody);
    const refused = await cell.run(
      { kind: "task-amend", taskId: "task_amendprose", patches: [{ field: "title", value: "Repair the module" }] },
      binding,
    );
    assert.equal(refused.outcome, "op_rejected");
    assert.equal(refused.code, "plan_local_modified");
    assert.match(String((refused as Record<string, unknown>).rejectionExplanation), /ha doc sync --submit/u);
    assert.equal(readFileSync(authoredPlan, "utf8"), unsyncedBody);
    assert.equal(existsSync(path.join(rootDir, ".harness", "conflicts", "doc-sync")), false);
    // A metadata-only amend never re-projects the plan, so the guard must not block it.
    const metadataAmend = await cell.run(
      { kind: "task-amend", taskId: "task_amendprose", patches: [{ field: "riskTier", value: "high" }] },
      binding,
    );
    assert.equal(metadataAmend.outcome, "op_rejected", JSON.stringify(metadataAmend));
    assert.equal(readFileSync(authoredPlan, "utf8"), unsyncedBody);
    // Negative control: once the rewrite is synced, the same title amend applies and retitles only the H1.
    const synced = await cell.run({ kind: "doc-submit", paths: [`${packagePath}/task_plan.md`] }, binding);
    assert.equal(synced.outcome, "applied", JSON.stringify(synced));
    const amended = await cell.run(
      { kind: "task-amend", taskId: "task_amendprose", patches: [{ field: "title", value: "Repair the module" }] },
      binding,
    );
    assert.equal(amended.outcome, "applied", JSON.stringify(amended));
    await waitForFixturePublication(cell, amended.opId, binding);
    const retitled = readFileSync(authoredPlan, "utf8");
    assert.match(retitled.split(/\r?\n/u)[0]!, /^# Repair the module$/u);
    assert.equal(retitled.replace(/^# .*$/mu, ""), unsyncedBody.replace(/^# .*$/mu, ""));
    assert.equal(existsSync(path.join(rootDir, ".harness", "conflicts", "doc-sync")), false);
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
});

async function waitForWorktree(cell: Awaited<ReturnType<typeof openRepoCell>>, receipt: { readonly opId: string }) {
  const shown = await cell.run(
    {
      kind: "receipt-show",
      opId: receipt.opId,
      waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
      timeoutMs: 5_000,
    },
    withPolicyGroup({ actor, source: "local" }, "admin"),
  );
  assert.equal(shown.status, "accepted_durable", JSON.stringify(shown));
  assert.equal(shown.wait?.state, "satisfied", JSON.stringify(shown));
  return shown;
}

describe("task-supersede-atomic", () => {
  test("supersede with a new task accepts both events atomically and retries after rollback", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-supersede-atomic-")),
      repoId = workspaceId("task-supersede-atomic"),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      action = {
        kind: "task-supersede",
        oldTaskId: "task_atomic_old",
        title: "Atomic replacement",
        slug: "atomic-replacement",
        reason: "Replace the original scope atomically",
      } as const;
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined,
      failBeforeOutcome = false;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-supersede-atomic-first",
        now: () => "2026-09-06T00:00:00.000Z",
        killpoint: (point) => {
          if (failBeforeOutcome && point === "after_event_write") {
            failBeforeOutcome = false;
            throw new Error("crash before command outcome");
          }
        },
      });
      const created = await cell.run(
        { kind: "task-create", taskId: "task_atomic_old", title: "Original task" },
        binding,
      );
      assert.equal(created.status, "accepted_durable", JSON.stringify(created));
      const before = makeTaskEventReader({ repoId, rootDir }).read().revision;

      failBeforeOutcome = true;
      const rolledBack = await cell.run(action, binding);
      assert.equal(rolledBack.outcome, "op_rejected", JSON.stringify(rolledBack));
      assert.equal(rolledBack.acceptance, null);
      const afterFailure = makeTaskEventReader({ repoId, rootDir });
      assert.equal(afterFailure.read().revision, before);
      assert.equal(afterFailure.readCommandOutcome(rolledBack.opId), null);
      await afterFailure.drain();
      assert.equal(cell.status().state, "unavailable");
      assert.equal(cell.status().projectionReadable, true);
      const listed = JSON.parse(String((await cell.run({ kind: "task-list" }, binding)).evidence)) as {
        readonly rows: readonly { readonly taskId: string }[];
      };
      assert.deepEqual(
        listed.rows.map(({ taskId }) => taskId),
        ["task_atomic_old"],
      );
      const oldAfterFailure = JSON.parse(
        String((await cell.run({ kind: "task-show", taskId: "task_atomic_old" }, binding)).evidence),
      ) as { readonly task: { readonly packageDisposition?: string; readonly supersededBy?: string | null } };
      assert.equal(oldAfterFailure.task.packageDisposition ?? "active", "active");
      assert.equal(oldAfterFailure.task.supersededBy ?? null, null);

      await cell.close();
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-supersede-atomic-retry",
        now: () => "2026-09-06T00:00:00.000Z",
      });
      const accepted = await cell.run(action, binding);
      assert.equal(accepted.status, "accepted_durable", JSON.stringify(accepted));
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      assert.equal(accepted.acceptance?.revisionFrom, before + 1);
      assert.equal(accepted.acceptance?.revisionTo, before + 2);
      assert.equal(accepted.acceptance?.memberOpIds.length, 2);
      assert.equal(accepted.acceptance?.memberOpIds.at(-1), accepted.opId);
      assert.equal(typeof accepted.replacementTaskId, "string");

      const reader = makeTaskEventReader({ repoId, rootDir }),
        members = accepted.acceptance?.memberOpIds.map((opId) => reader.readEvent(opId));
      assert.deepEqual(
        members?.map((event) => event?.type),
        ["task_bootstrapped", "task_superseded"],
      );
      assert.equal(reader.read().revision, before + 2);
      assert.deepEqual(reader.readCommandOutcome(accepted.opId)?.memberOpIds, accepted.acceptance?.memberOpIds);
      await reader.drain();

      const oldAfterRetry = JSON.parse(
        String((await cell.run({ kind: "task-show", taskId: "task_atomic_old" }, binding)).evidence),
      ) as {
        readonly task: {
          readonly status: string;
          readonly packageDisposition: string;
          readonly supersededBy: string | null;
        };
      };
      assert.equal(oldAfterRetry.task.status, "cancelled");
      assert.equal(oldAfterRetry.task.packageDisposition, "archived");
      assert.equal(oldAfterRetry.task.supersededBy, accepted.replacementTaskId);
      const replacement = await cell.run({ kind: "task-show", taskId: String(accepted.replacementTaskId) }, binding);
      assert.equal(replacement.outcome, "applied", JSON.stringify(replacement));
      const replay = await cell.run(action, binding);
      assert.equal(replay.status, "accepted_durable", JSON.stringify(replay));
      assert.equal(replay.opId, accepted.opId);
      assert.equal(replay.replacementTaskId, accepted.replacementTaskId);
      assert.deepEqual(replay.acceptance, accepted.acceptance);
      const afterReplay = makeTaskEventReader({ repoId, rootDir });
      assert.equal(afterReplay.read().revision, before + 2);
      await afterReplay.drain();
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("supersede derives replacement profiles from risk tiers", async (context) => {
    for (const scenario of [
      {
        name: "automatically selected low-risk lightweight profile",
        taskId: "task_supersede_low",
        riskTier: "low",
        sourceProfileId: undefined,
        expectedProfileId: "lightweight",
        createMode: undefined,
      },
      {
        name: "normal-risk imported task with a lightweight profile",
        taskId: "task_supersede_medium_imported",
        riskTier: "medium",
        sourceProfileId: "lightweight",
        expectedProfileId: "baseline",
        createMode: "import",
      },
    ] as const)
      await context.test(scenario.name, async () => {
        const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-supersede-profile-")),
          repoId = workspaceId("task-supersede-profile"),
          binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
        let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
        try {
          initRepo(rootDir);
          cell = await openRepoCell({
            repoId,
            rootDir: canonicalRoot(rootDir),
            ownerId: scenario.taskId,
          });

          const created = await cell.run(
            {
              kind: "task-create",
              taskId: scenario.taskId,
              title: `Original ${scenario.riskTier} task`,
              workKind: "chore",
              riskTier: scenario.riskTier,
              ...(scenario.sourceProfileId === undefined ? {} : { profileId: scenario.sourceProfileId }),
              ...(scenario.createMode === undefined ? {} : { createMode: scenario.createMode }),
            },
            binding,
          );
          assert.equal(created.outcome, "applied", JSON.stringify(created));
          const before = makeTaskEventReader({ repoId, rootDir }),
            original = before
              .read()
              .events.find((event) => event.schema === "task-bootstrap-event/v1" && event.taskId === scenario.taskId);
          assert.ok(original?.schema === "task-bootstrap-event/v1");
          assert.equal(original.payload.task.metadata.riskTier, scenario.riskTier);
          assert.equal(
            original.payload.task.metadata.profileId,
            scenario.sourceProfileId ?? scenario.expectedProfileId,
          );
          await before.drain();

          const superseded = await cell.run(
            {
              kind: "task-supersede",
              oldTaskId: scenario.taskId,
              title: `Replacement ${scenario.riskTier} task`,
              reason: "Derive the profile from the declared risk tier",
            },
            binding,
          );
          assert.equal(superseded.outcome, "applied", JSON.stringify(superseded));
          assert.equal(typeof superseded.replacementTaskId, "string");

          const after = makeTaskEventReader({ repoId, rootDir }),
            replacement = after
              .read()
              .events.find(
                (event) => event.schema === "task-bootstrap-event/v1" && event.taskId === superseded.replacementTaskId,
              );
          assert.ok(replacement?.schema === "task-bootstrap-event/v1");
          assert.equal(replacement.payload.task.metadata.riskTier, scenario.riskTier);
          assert.equal(replacement.payload.task.metadata.profileId, scenario.expectedProfileId);
          assert.equal(replacement.payload.task.metadata.riskTierFlowVersion, 1);
          await after.drain();
        } finally {
          await cell?.close();
          removeTempRepository(rootDir);
        }
      });
  });

  test("supersede lands an active task in cancelled and points the receipt at the replacement", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-supersede-active-")),
      repoId = workspaceId("task-supersede-active"),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      oldTaskId = "task_active_old",
      replacementTaskId = "task_active_replacement";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-supersede-active",
        now: () => "2026-09-07T00:00:00.000Z",
      });
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: oldTaskId, title: "Active original" }, binding)).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            { kind: "task-transition", taskId: oldTaskId, status: "blocked", reason: "Park before starting" },
            binding,
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (
          await cell.run(
            { kind: "task-transition", taskId: oldTaskId, status: "active", reason: "Start the work" },
            binding,
          )
        ).outcome,
        "applied",
      );
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: replacementTaskId, title: "Replacement" }, binding)).outcome,
        "applied",
      );
      const accepted = await cell.run(
        {
          kind: "task-supersede",
          oldTaskId,
          byTaskId: replacementTaskId,
          confirm: oldTaskId,
          reason: "Replacement carries the future work",
        },
        binding,
      );
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      assert.equal(accepted.status, "accepted_durable", JSON.stringify(accepted));

      const shown = JSON.parse(
        String((await cell.run({ kind: "task-show", taskId: oldTaskId }, binding)).evidence),
      ) as {
        readonly task: {
          readonly status: string;
          readonly packageDisposition: string;
          readonly supersededBy: string | null;
        };
      };
      assert.equal(shown.task.status, "cancelled");
      assert.equal(shown.task.packageDisposition, "archived");
      assert.equal(shown.task.supersededBy, replacementTaskId);

      const reader = makeTaskEventReader({ repoId, rootDir }),
        event = reader.readEvent(accepted.opId);
      assert.equal(event?.type, "task_superseded");
      assert.equal(event?.schema, "task-event/v1");
      const recordedTask =
        event?.schema === "task-event/v1" && event.type === "task_superseded" ? event.payload.task : null;
      assert.equal(recordedTask?.status, "cancelled");
      assert.notEqual(
        `${recordedTask?.packageDisposition ?? "active"}/${recordedTask?.status}`,
        "archived/active",
        "a supersede event must never record the archived+active pair",
      );
      assert.deepEqual(
        (accepted.next ?? []).map(({ command }) => command).filter((command) => command?.startsWith("ha task start")),
        [],
      );
      assert.ok(
        (accepted.next ?? []).some(({ command }) => command === `ha task show ${replacementTaskId}`),
        JSON.stringify(accepted.next),
      );
      await reader.drain();
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("supersede refuses while a task dispatch is unsettled", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-supersede-dispatch-")),
      repoId = workspaceId("task-supersede-dispatch"),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      oldTaskId = "task_dispatch_old",
      replacementTaskId = "task_dispatch_replacement",
      dispatchId = "dispatch_333333333333333333333333";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "task-supersede-dispatch",
        now: () => "2026-09-07T00:00:00.000Z",
      });
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: oldTaskId, title: "Dispatched original" }, binding)).outcome,
        "applied",
      );
      assert.equal(
        (await cell.run({ kind: "task-create", taskId: replacementTaskId, title: "Replacement" }, binding)).outcome,
        "applied",
      );
      openDispatchStream(rootDir, {
        dispatchId,
        taskId: oldTaskId,
        executionId: null,
        runtimeSessionId: "runtime_333333333333333333333333",
        instanceId: "instance-1",
        startedAt: "2026-09-07T00:00:00.000Z",
      });
      const rejected = await cell.run(
        {
          kind: "task-supersede",
          oldTaskId,
          byTaskId: replacementTaskId,
          confirm: oldTaskId,
          reason: "Replacing a task whose dispatch is still running",
        },
        binding,
      );
      assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
      assert.equal(rejected.code, "unsettled_dispatch");
      const shown = JSON.parse(
        String((await cell.run({ kind: "task-show", taskId: oldTaskId }, binding)).evidence),
      ) as {
        readonly task: { readonly packageDisposition?: string; readonly supersededBy?: string | null };
      };
      assert.equal(shown.task.packageDisposition ?? "active", "active");
      assert.equal(shown.task.supersededBy ?? null, null);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});
