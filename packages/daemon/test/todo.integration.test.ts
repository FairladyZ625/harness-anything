// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { blockingOf, deriveRelationId, submissionDigest } from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection, makeTaskProjectionReader } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizedDecisionBody, realizedTaskPlan, realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { seedBuiltinSidebar } from "../../../tools/gui-e2e/scenarios/builtin-sidebar-seed.mjs";
import { startGuiResidentDaemonFixture } from "../../gui/test-support/resident-daemon.mjs";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { assertTaskDispatchPrerequisites } from "../src/daemon-host/task-dispatch-admission.ts";
import { actor as actor_2, initRepo as initRepo_2 } from "./doc-sync-slice-a.fixtures.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { waitForFleetPublication } from "./fleet-store.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  acceptedWorkDecision,
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { fixture as reviewFixture, taskId as upstreamTaskId } from "./task-completion-review.fixture.ts";
import { actor, evidence, initRepo } from "./task-surface.fixtures.ts";

// --- Original host: todo.integration.test.ts ---
describe("todo", () => {
  const binding = withPolicyGroup({ actor, source: "local" as const }, "contributor");
  const adminBinding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  test("repository todos: concurrent completion, archive and recovery", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-todo-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("todos"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "todo-test",
      });
      const added = await cell.run({ kind: "todo-add", text: "记得检查并发完成" }, binding);
      assert.equal(added.outcome, "applied", JSON.stringify(added));
      const { todo } = evidence(added) as { todo: { id: string; text: string; completed: boolean; archived: boolean } };
      assert.equal(todo.text, "记得检查并发完成");
      const list = async (flags = {}) =>
        evidence(await cell!.run({ kind: "todo-list", ...flags }, binding)) as { todos: (typeof todo)[] };
      assert.equal((await list()).todos.length, 1);
      const completed = await Promise.all(
        Array.from({ length: 5 }, () => cell!.run({ kind: "todo-done", todoId: todo.id }, binding)),
      );
      assert.equal(completed.filter((r) => r.outcome === "applied").length, 1);
      assert.equal(completed.filter((r) => r.outcome === "no_changes").length, 4);
      assert.equal((await list()).todos.length, 0);
      assert.equal((await list({ done: true })).todos.length, 1);
      assert.equal((await cell.run({ kind: "todo-archive", todoId: todo.id }, binding)).outcome, "applied");
      assert.equal((await list({ archived: true })).todos[0]!.completed, true);
      assert.equal((await cell.run({ kind: "todo-reopen", todoId: todo.id }, binding)).outcome, "applied");
      assert.equal((await list()).todos.length, 1);
      const empty = await cell.run({ kind: "todo-add", text: "   " }, binding);
      assert.equal(empty.outcome, "op_rejected", JSON.stringify(empty));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("todos relate both ways, promote atomically once, publish and survive reopen", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-todo-relations-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const input = {
      repoId: workspaceId("todo-relations"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "todo-relations-test",
    };
    try {
      initRepo(rootDir);
      cell = await openRepoCell(input);
      const decisionRef = await acceptedWorkDecision(cell, binding, "todo-promotion");
      const work = await cell.run(
        { kind: "task-create", taskId: "task_todo_work", title: "Todo work", taskClass: "work", decisionRef },
        binding,
      );
      assert.equal(work.outcome, "applied", JSON.stringify(work));
      const add = await cell.run(
        { kind: "todo-add", text: "Inspect the archive", relate: "task/task_todo_work", idempotencyKey: "todo-linked" },
        binding,
      );
      assert.equal(add.outcome, "applied", JSON.stringify(add));
      const todoId = (evidence(add) as { todo: { id: string } }).todo.id;
      const show = () => cell!.run({ kind: "todo-show", todoId }, binding);
      const details = evidence(await show()) as { relations: { targetRef: string }[]; todo: { revision: number } };
      assert.equal(details.relations[0]?.targetRef, "task/task_todo_work");
      const attached = evidence(await cell.run({ kind: "todo-list", targetRef: "task/task_todo_work" }, binding)) as {
        todos: { id: string }[];
      };
      assert.equal(attached.todos[0]?.id, todoId);
      const invalid = await cell.run(
        { kind: "todo-add", text: "Invalid reference", relate: "task/task_missing" },
        binding,
      );
      assert.equal(invalid.outcome, "op_rejected", JSON.stringify(invalid));
      assert.equal(
        (evidence(await cell.run({ kind: "todo-list", all: true }, binding)) as { todos: unknown[] }).todos.length,
        1,
      );
      const conflict = await cell.run(
        { kind: "todo-done", todoId, expectedVersion: details.todo.revision - 1 },
        binding,
      );
      assert.equal(conflict.outcome, "op_rejected", JSON.stringify(conflict));
      const promoted = await cell.run({ kind: "todo-promote", todoId, work: "task_todo_work" }, binding);
      assert.equal(promoted.outcome, "applied", JSON.stringify(promoted));
      const taskRef = (evidence(promoted) as { taskRef: string }).taskRef;
      const again = await cell.run({ kind: "todo-promote", todoId, work: "task_todo_work" }, binding);
      assert.equal(again.outcome, "no_changes", JSON.stringify(again));
      assert.equal((evidence(again) as { taskRef: string }).taskRef, taskRef);
      await waitForFixturePublication(cell, promoted.opId, binding);
      const document = JSON.parse(readFileSync(path.join(rootDir, "harness", "todos", `${todoId}.json`), "utf8"));
      assert.equal(document.completed, true);
      assert.equal(document.promotedTaskId, taskRef.split("/")[1]);
      const agenda = await cell.read("repo.agenda.read", {});
      assert.equal(agenda.todos.length, 0);
      await cell.close();
      cell = await openRepoCell(input);
      assert.equal(
        (evidence(await show()) as { todo: { promotedTaskId: string } }).todo.promotedTaskId,
        taskRef.split("/")[1],
      );
      await cell.run({ kind: "todo-reopen", todoId }, binding);
      const reopenedAgenda = await cell.read("repo.agenda.read", {});
      assert.equal(reopenedAgenda.todos[0]?.id, todoId);
      assert.equal(
        reopenedAgenda.attentionItems.some((item) => JSON.stringify(item).includes(todoId)),
        false,
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("todo add keeps writing past the soft limit and only the receipt advises cleanup", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-todo-soft-limit-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("todo-soft-limit"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "todo-soft-limit-test",
      });
      // Below the default 30: the write is applied and the receipt stays quiet.
      const first = await cell.run({ kind: "todo-add", text: "first open todo" }, binding);
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      assert.equal(first.warnings, undefined);

      const readRevision = async () =>
        ((await cell!.run({ kind: "settings-read" }, adminBinding)) as unknown as { entityRevision: number })
          .entityRevision;
      const tightened = await cell.run(
        { kind: "settings-update", todoSoftLimit: 1, expectedVersion: await readRevision() },
        adminBinding,
      );
      assert.equal(tightened.outcome, "applied", JSON.stringify(tightened));

      // Above the limit: still written, and the receipt names the count, the limit and the cleanup route.
      const second = await cell.run({ kind: "todo-add", text: "second open todo" }, binding);
      assert.equal(second.outcome, "applied", JSON.stringify(second));
      const warning = second.warnings?.[0] ?? "";
      assert.match(warning, /2 unfinished todos exceed the soft limit of 1 \(settings\.todos\.softLimit\)/u);
      assert.match(warning, /ha todo list/u);
      assert.match(warning, /ha todo done <todo-id>/u);
      assert.match(warning, /ha task create/u);

      // 0 disables the reminder entirely, even with more open todos than the old limit.
      const disabled = await cell.run(
        { kind: "settings-update", todoSoftLimit: 0, expectedVersion: await readRevision() },
        adminBinding,
      );
      assert.equal(disabled.outcome, "applied", JSON.stringify(disabled));
      const third = await cell.run({ kind: "todo-add", text: "third open todo" }, binding);
      assert.equal(third.outcome, "applied", JSON.stringify(third));
      assert.equal(third.warnings, undefined);
      assert.equal((evidence(await cell.run({ kind: "todo-list" }, binding)) as { todos: unknown[] }).todos.length, 3);
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});

// --- Consolidated from work-create-edge-forward.integration.test.ts ---
describe("work-create-edge-forward", () => {
  const workPlan = (title: string) =>
    realizedTaskPlan(
      title,
      [
        "Mission",
        "Usage Questions",
        "Wave Decomposition",
        "Exit Criteria",
        "Entry Conditions",
        "Dependencies",
        "Decision-Derived Authorization",
        "PR/merge Operations",
        "Constraints",
        "Checkpoint",
        "Implementation Plan",
        "Deliverable Contract",
        "Evidence Protocol",
        "Verification",
      ]
        .map((heading) => `## ${heading}\n\nThe edge-forward regression covers ${heading.toLowerCase()}.`)
        .join("\n\n"),
    );

  function evidence(receipt: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
  }

  test(
    "edge fleet work create carries the plan policy and reaches the center writer",
    { timeout: 90_000 },
    async (t) => {
      const f = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
      const vertical = await f.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuthFixture());
      assert.equal(vertical.outcome, "applied", JSON.stringify(vertical));
      await waitForFleetPublication(f.host, "lease-repo", String(vertical.opId), localAuthFixture());

      const proposed = await f.host.run(
        "lease-repo",
        {
          kind: "decision-propose",
          jsonInput: JSON.stringify({
            title: "Edge work direction",
            question: "Should the edge create a work root from this direction?",
            riskTier: "medium",
            urgency: "high",
            vertical: "software/coding",
            preset: "create-work",
            decisionClass: "ordinary",
            appliesTo: { modules: ["daemon"], productLines: [] },
            chosen: [{ id: "CH1", text: "Create the work on the center writer" }],
            rejected: [{ id: "RJ1", text: "Keep the work on the edge", whyNot: "It creates a second writer" }],
            claims: [],
            fulfillments: [],
          }),
          body: realizedDecisionBody("Edge work direction"),
        },
        localAuthFixture(),
      );
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      const decisionId = String(evidence(proposed).decisionId);
      const accepted = await f.host.run(
        "lease-repo",
        {
          kind: "decision-accept",
          decisionId,
          rationale: "The edge work direction is accepted.",
          judgmentOnlyRationale: "The fixture records one accepted direction for the edge work.",
        },
        localAuthFixture(),
      );
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      await waitForFleetPublication(f.host, "lease-repo", String(accepted.opId), localAuthFixture());

      const edge = await fleetEdgeHostFixture(t, f),
        created = await edge.command({
          kind: "task-create",
          title: "Edge work",
          decisionRef: decisionId,
          workKind: "feat",
          riskTier: "medium",
          urgency: "high",
          locale: "zh-CN",
          slug: "edge-work",
          presetId: "create-work",
          taskClass: "work",
          requirePlan: true,
          plan: workPlan("Edge work"),
        });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const taskId = String(created.taskId);
      assert.match(taskId, /^task_/u);
      const shown = evidence(await f.host.run("lease-repo", { kind: "task-show", taskId }, localAuthFixture()));
      assert.equal((shown.task as Record<string, unknown>).title, "Edge work");
      assert.equal((shown.task as Record<string, unknown>).taskClass, "work");
    },
  );
});

// --- Consolidated from work-decision-create.integration.test.ts ---
describe("work-decision-create", () => {
  const guidance =
    "如果这个 task 落实一项方向性裁决（改方案、定预算、定模型、定入口），先立 decision 再关联；评审意见拆出的后续任务可以不关联。";
  const realizedWorkPlan = (title: string) =>
    realizedTaskPlan(
      title,
      [
        "Mission",
        "Usage Questions",
        "Wave Decomposition",
        "Exit Criteria",
        "Entry Conditions",
        "Dependencies",
        "Decision-Derived Authorization",
        "PR/merge Operations",
        "Constraints",
        "Checkpoint",
        "Implementation Plan",
        "Deliverable Contract",
        "Evidence Protocol",
        "Verification",
      ]
        .map(
          (heading) =>
            `## ${heading}\n\nThe ${heading.toLowerCase()} section defines this accepted work scope and its observable completion evidence.`,
        )
        .join("\n\n"),
    );

  test("work create requires an effective Decision and writes implements with task creation", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-work-decision-create-")),
      repoId = workspaceId("work-decision-create");
    initRepo_2(rootDir);
    const cell = await openBootstrappedRepoCell({
        rootDir: canonicalRoot(rootDir),
        repoId,
        ownerId: "work-decision-create",
      }),
      events = makeTaskEventReader({ repoId, rootDir }),
      projection = makeTaskProjectionReader({ rootDir }),
      proposer = withPolicyGroup({ actor: actor_2, source: "local" as const }, "contributor"),
      arbiter = withPolicyGroup(
        { actor: { principal: { personId: "person-arbiter" }, executor: null } as const, source: "local" as const },
        "maintainer",
      );
    try {
      const workAction = (taskId: string, decisionRef?: string) => ({
        kind: "task-create",
        taskId,
        title: taskId,
        presetId: "create-work",
        taskClass: "work",
        requirePlan: true,
        plan: realizedWorkPlan(taskId),
        ...(decisionRef === undefined ? {} : { decisionRef }),
      });
      const headBeforeMissing = events.readHead()?.revision ?? 0,
        missing = await cell.run(workAction("task_work_missing"), proposer);
      assert.equal(missing.outcome, "op_rejected", JSON.stringify(missing));
      assert.equal(missing.code, "decision_required");
      assert.match(String(missing.rejectionExplanation), /ha decision list/u);
      assert.match(String(missing.rejectionExplanation), /ha decision propose/u);
      assert.match(String(missing.rejectionExplanation), /ha decision accept/u);
      assert.match(String(missing.rejectionExplanation), /ha work create .*--decision/u);
      assert.equal(events.readHead()?.revision ?? 0, headBeforeMissing, "a rejected create leaves no task event");

      const workClassWithoutPreset = await cell.run(
        { kind: "task-create", taskId: "task_work_class_missing", title: "Work task class", taskClass: "work" },
        proposer,
      );
      assert.equal(workClassWithoutPreset.outcome, "op_rejected", JSON.stringify(workClassWithoutPreset));
      assert.equal(workClassWithoutPreset.code, "decision_required");
      assert.equal(events.readHead()?.revision ?? 0, headBeforeMissing);

      const unknown = await cell.run(workAction("task_work_unknown", "dec_missing"), proposer);
      assert.equal(unknown.outcome, "op_rejected", JSON.stringify(unknown));
      assert.equal(unknown.code, "decision_not_found");
      assert.equal(events.readHead()?.revision ?? 0, headBeforeMissing);

      const proposed = await cell.run(
          {
            kind: "decision-propose",
            body: "# Decision\n\n## 背景\n\nKnown facts.\n\n## 权衡\n\nCompared options.\n\n## 结论\n\nAdopt it.\n",
            jsonInput: JSON.stringify({
              title: "Create work from a decision",
              question: "Should a work root track the direction it implements?",
              riskTier: "medium",
              urgency: "high",
              vertical: "software/coding",
              preset: "standard-task",
              decisionClass: "ordinary",
              appliesTo: { modules: ["daemon"], productLines: [] },
              chosen: [{ id: "CH1", text: "Track the source Decision" }],
              rejected: [{ id: "RJ1", text: "Leave work unanchored", whyNot: "The goal loses its source" }],
              claims: [{ id: "C1", text: "Work follows an accepted direction.", loadBearing: true }],
              fulfillments: [],
            }),
          },
          proposer,
        ),
        decisionId = String((JSON.parse(String(proposed.evidence)) as { decisionId: string }).decisionId);
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));

      const headBeforeProposedDecisionWork = events.readHead()?.revision ?? 0,
        proposedDecision = await cell.run(workAction("task_work_proposed", decisionId), proposer);
      assert.equal(proposedDecision.outcome, "op_rejected", JSON.stringify(proposedDecision));
      assert.equal(proposedDecision.code, "decision_not_in_effect");
      assert.equal(events.readHead()?.revision ?? 0, headBeforeProposedDecisionWork);

      const accepted = await cell.run(
        {
          kind: "decision-accept",
          decisionId,
          rationale: "The owner accepted this direction.",
          judgmentOnlyRationale: "The owner accepted this direction.",
        },
        arbiter,
      );
      assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
      await cell.settlePendingMaterialization("accept Decision before work create");

      const beforeWork = events.readHead()?.revision ?? 0,
        created = await cell.run(workAction("task_work_accepted", decisionId), proposer);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      assert.equal((events.readHead()?.revision ?? 0) - beforeWork, 2, "task and relation share one append cut");
      const relationId = deriveRelationId({
          source: "task/task_work_accepted",
          target: `decision/${decisionId}/CH1`,
          type: "implements",
          direction: "directed",
        }),
        relation = projection.withSession((read) => read.readRelationEdge(relationId));
      assert.equal(relation?.state, "active");
      assert.equal(relation?.sourceRef, "task/task_work_accepted");
      assert.equal(relation?.targetRef, `decision/${decisionId}/CH1`);

      const administrator = withPolicyGroup({ actor: actor_2, source: "local" as const }, "admin"),
        superseded = await cell.run(
          {
            kind: "task-supersede",
            oldTaskId: "task_work_accepted",
            title: "Replacement work root",
            reason: "Retain the work's accepted direction during replacement.",
          },
          administrator,
        ),
        replacementTaskId = String(superseded.replacementTaskId);
      assert.equal(superseded.outcome, "applied", JSON.stringify(superseded));
      assert.equal(
        (events.readHead()?.revision ?? 0) - beforeWork,
        5,
        "work creation and replacement append their task/relation events",
      );
      assert.equal(
        projection.withSession((read) =>
          read.readRelationEdge(
            deriveRelationId({
              source: `task/${replacementTaskId}`,
              target: `decision/${decisionId}/CH1`,
              type: "implements",
              direction: "directed",
            }),
          ),
        )?.state,
        "active",
        "replacement keeps the Decision edge in the same append as the task replacement",
      );
      const invalidClause = await cell.run(workAction("task_work_invalid_clause", `${decisionId}/CH9`), proposer);
      assert.equal(invalidClause.outcome, "op_rejected", JSON.stringify(invalidClause));
      assert.equal(invalidClause.code, "decision_clause_not_found");

      const taskWithoutDecision = await cell.run(
          { kind: "task-create", taskId: "task_optional_decision", title: "Optional decision task" },
          proposer,
        ),
        taskWithDecision = await cell.run(
          {
            kind: "task-create",
            taskId: "task_linked_decision",
            title: "Linked decision task",
            decisionRef: decisionId,
          },
          proposer,
        );
      assert.equal(taskWithoutDecision.outcome, "applied", JSON.stringify(taskWithoutDecision));
      assert.deepEqual(taskWithoutDecision.next, [{ command: guidance }]);
      assert.equal(taskWithDecision.outcome, "applied", JSON.stringify(taskWithDecision));
      assert.equal(taskWithDecision.next, undefined);
      assert.equal(
        projection.withSession((read) =>
          read.readRelationEdge(
            deriveRelationId({
              source: "task/task_linked_decision",
              target: `decision/${decisionId}/CH1`,
              type: "implements",
              direction: "directed",
            }),
          ),
        )?.state,
        "active",
      );

      const replacementRelationId = deriveRelationId({
          source: `task/${replacementTaskId}`,
          target: `decision/${decisionId}/CH1`,
          type: "implements",
          direction: "directed",
        }),
        replacementRelation = projection.withSession((read) => read.readRelationEdge(replacementRelationId)),
        unlinked = await cell.run(
          {
            kind: "relation-unrelate",
            relationId: replacementRelationId,
            reason: "Model an existing work that predates decision linkage.",
            expectedVersion: replacementRelation!.workspaceRevision,
          },
          administrator,
        );
      assert.equal(unlinked.outcome, "applied", JSON.stringify(unlinked));
      const agenda = await cell.read("repo.agenda.read");
      assert.match(agenda.summary, /无 decision 来源的 work \(1\)/u);
      assert.match(agenda.summary, new RegExp(`${replacementTaskId} Replacement work root`, "u"));
      assert.doesNotMatch(agenda.summary, /task_work_accepted/u);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });
});

// --- Consolidated from work-task-list-cli.integration.test.ts ---
describe("work-task-list-cli", () => {
  test("ha task list marks declared and derived Work and filters a page without changing its cursor", async (context) => {
    const fixture = await startGuiResidentDaemonFixture({
      identityProvider: "builtin",
      prefix: "ha-work-task-list-",
      task: { taskId: "task-derived-work", title: "Derived work fixture" },
    });
    context.after(() => fixture.stop());
    const { workId } = await seedBuiltinSidebar(fixture);
    const cli = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
    const run = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, "--root", fixture.rootDir, ...args], {
        cwd: fixture.rootDir,
        timeout: 30_000,
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HARNESS_"))),
          ...fixture.env,
          HARNESS_DAEMON_ENDPOINT: fixture.endpoint,
        },
      });
      return stdout;
    };
    await run("task", "create", "--title", "Derived child fixture", "--work", "task-derived-work");
    const listed = await run("task", "list", "--status", "planned");
    assert.match(listed, /\[work\] Builtin owner work/u);
    assert.match(listed, /\[work\] Derived work fixture/u);
    assert.match(listed, /\tplanned\tDerived child fixture\t/u);
    const unfiltered = JSON.parse(await run("task", "list", "--json"));
    assert.equal(unfiltered.rows.find((row: { taskId: string }) => row.taskId === workId)?.title, "Builtin owner work");
    const filtered = JSON.parse(await run("task", "list", "--tasks-only", "--json"));
    assert.equal(filtered.count, 2);
    assert.deepEqual(filtered.rows.map((row: { title: string }) => row.title).sort(), [
      "Builtin child task",
      "Derived child fixture",
    ]);
    assert.deepEqual(JSON.parse(filtered.evidence).rows, filtered.rows);
    const page = JSON.parse(await run("task", "list", "--limit", "1", "--json"));
    const taskPage = JSON.parse(await run("task", "list", "--limit", "1", "--tasks-only", "--json"));
    assert.equal(typeof page.page.nextCursor, "string");
    assert.deepEqual(taskPage.page, page.page);
    assert.match(await run("task", "list", "--help"), /--tasks-only/u);

    await run("task", "move", workId, "--parent", "task-derived-work");
    const subtree = ["task", "list", "--parent", "task-derived-work", "--depth", "all"];
    assert.match(
      await run(...subtree),
      /\[planned\] \[work\] Builtin owner work\n {2}\S+ \[planned\] Builtin child task/u,
    );
    const tree = JSON.parse(await run(...subtree, "--tasks-only", "--json"));
    assert.equal(tree.mode, "tree");
    assert.equal(tree.count, 2);
    assert.deepEqual(tree.rows.map((row: { title: string }) => row.title).sort(), [
      "Builtin child task",
      "Derived child fixture",
    ]);
  });
});

// --- Consolidated from stacked-task-start.integration.test.ts ---
describe("stacked-task-start", () => {
  const owner = withPolicyGroup(
    { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" as const },
    "admin",
  );
  const reviewer = withPolicyGroup(
    {
      actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent" as const, id: "reviewer" } },
      source: "local" as const,
    },
    "maintainer",
  );
  const git = (root: string, ...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  test("stack start checks out the approved delivery and freezes that exact baseline before dispatch", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-stack-start-")),
      repoId = workspaceId("stack-start");
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Fixture");
    git(root, "config", "user.email", "fixture@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "base");
    mkdirSync(path.join(root, "harness"));
    const cell = await openBootstrappedRepoCell({ rootDir: canonicalRoot(root), repoId, ownerId: "stack-start" });
    const projection = makeTaskProjection({
      rootDir: root,
      eventStore: makeTaskEventReader({ rootDir: root, repoId }),
    });
    t.after(async () => {
      projection.close();
      await cell.close();
      removeTempRepository(root);
    });
    const packages = new Map<string, string>();
    for (const taskId of ["task_stack_base", "task_stack_work", "task_stack_negative"]) {
      const created = await cell.run({ kind: "task-create", taskId, title: taskId }, owner);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const packagePath = String((created as unknown as { packagePath: string }).packagePath);
      packages.set(taskId, packagePath);
      await realizeTaskPlanFixture(root, packagePath, (planPath: string) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, owner),
      );
    }
    const run = async (action: Record<string, unknown>, binding = owner) => {
      const receipt = await cell.run(action, binding);
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      return receipt;
    };
    await run({ kind: "task-start", taskId: "task_stack_base", executionId: "exe-base" });
    await cell.settlePendingMaterialization("stack delivery");
    const worktree = path.join(root, ".worktrees/task_stack_base");
    writeFileSync(path.join(worktree, "delivery.txt"), "reviewed base\n");
    git(worktree, "add", "delivery.txt");
    git(worktree, "commit", "-qm", "delivery");
    const anchor = git(worktree, "rev-parse", "HEAD");
    writeFileSync(
      path.join(root, "harness", packages.get("task_stack_base")!, "closeout.md"),
      `# Closeout\n\n## Summary\n\nDelivery ${anchor}.\n\n## Verification\n\nFixture passed.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nChecked.\n`,
    );
    await run({ kind: "task-submit", taskId: "task_stack_base", executionId: "exe-base" });

    for (const taskId of ["task_stack_work", "task_stack_negative"])
      await run({
        kind: "relation-relate",
        sourceRef: `task/${taskId}`,
        targetRef: "task/task_stack_base",
        relationType: "depends-on",
        rationale: "Explicit stacked implementation dependency",
        expectedVersion: 0,
      });
    await assert.rejects(
      cell.run({ kind: "task-start", taskId: "task_stack_negative", stackOn: "task_stack_base" }, owner),
      /consented approved upstream cut/u,
    );
    writeFileSync(
      path.join(root, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Reviewed.",
        evidenceChecked: ["delivery.txt"],
        findings: [],
        resolutions: [],
      }),
    );
    const reports = path.join(root, "harness", packages.get("task_stack_base")!, "artifacts/reports");
    mkdirSync(reports, { recursive: true });
    writeFileSync(path.join(reports, "stack.md"), "# Review\n\nPhysical cut checked.\n");
    await run(
      {
        kind: "task-review-execution",
        taskId: "task_stack_base",
        executionId: "exe-base",
        reviewId: "review-stack",
        fromFile: "review.json",
      },
      reviewer,
    );
    await assert.rejects(
      cell.run({ kind: "task-start", taskId: "task_stack_negative", stackOn: "task_stack_base" }, owner),
      /consented approved upstream cut/u,
    );
    const consent = await run({
      kind: "task-review-consent",
      taskId: "task_stack_base",
      executionId: "exe-base",
      reviewId: "review-stack",
    });
    await waitForFixturePublication(cell, consent.opId, owner);
    // Main advances independently; the explicit anchor is neither HEAD nor merge-base(main, delivery).
    writeFileSync(path.join(root, "main.txt"), "main advance\n");
    git(root, "add", "main.txt");
    git(root, "commit", "-qm", "main advances");
    assert.notEqual(git(root, "rev-parse", "HEAD"), anchor);
    await run({ kind: "task-start", taskId: "task_stack_work", executionId: "exe-work", stackOn: "task_stack_base" });
    const events = makeTaskEventReader({ rootDir: root, repoId }).read().events;
    const execution = events.flatMap((event) =>
      event.schema === "task-event/v1" &&
      event.type === "execution_started" &&
      event.payload.execution.executionId === "exe-work"
        ? [event.payload.execution]
        : [],
    )[0]!;
    assert.deepEqual(execution.deliveryBaseline, {
      kind: "commit",
      commitSha: anchor,
      stackOn: { taskId: "task_stack_base", executionId: "exe-base" },
    });
    assert.equal(git(path.join(root, ".worktrees/task_stack_work"), "rev-parse", "HEAD"), anchor);
    assert.doesNotThrow(() => assertTaskDispatchPrerequisites(projection, "task_stack_work"));
    assert.throws(() => assertTaskDispatchPrerequisites(projection, "task_stack_negative"), /prerequisites/u);
    const rows = projection.readTaskDependencyClosure(["task/task_stack_work"]).rows;
    assert.equal(
      blockingOf(
        [
          { taskId: "task_stack_work", status: "active" },
          { taskId: "task_stack_base", status: "in_review" },
        ],
        rows,
      )[0]!.state,
      "blocked",
    );
  });

  test("stacked integration submits and dispatches review for CEO merge-main and ordinary commits", async () => {
    const f = await reviewFixture(false, true, false, false, false, {
      autoSubmit: false,
      create: { presetId: "standard-task" },
    });
    try {
      const run = async (action: Record<string, unknown>) => {
        const receipt = await f.run(action);
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        return receipt;
      };
      const stepsOf = (receipt: object) =>
        (receipt as { dispatches: { outcome: string; dispatchId: string; runtimeSessionId: string }[] }).dispatches;
      await f.cell().settlePendingMaterialization("upstream delivery");
      const upstreamWorktree = path.join(f.root, ".worktrees", upstreamTaskId);
      writeFileSync(path.join(upstreamWorktree, "upstream.txt"), "approved upstream contribution\n");
      writeFileSync(path.join(upstreamWorktree, "README.md"), "# Reviewed delivery\n");
      git(upstreamWorktree, "add", "upstream.txt", "README.md");
      git(upstreamWorktree, "commit", "-qm", "test: upstream delivery");
      await f.install();
      await f.submit();
      const upstreamDispatch = stepsOf(await run({ kind: "task-dispatch-review", taskIds: [upstreamTaskId] }))[0]!;
      const reviewId = `review-${upstreamDispatch.dispatchId}`;
      assert.equal((await f.review(upstreamDispatch.runtimeSessionId, reviewId)).outcome, "applied");
      // The owner's consent confirms the upstream cut's reviews concluded; the reviewer's own
      // process settles after registering its verdict.
      assert.equal(
        await f.settleReview(upstreamDispatch.dispatchId, upstreamDispatch.runtimeSessionId, "Reviewed and recorded."),
        "succeeded",
      );
      assert.equal((await f.consent(reviewId)).outcome, "applied");
      const upstreamSubmission = f.events().find((event) => event.type === "execution_submitted");
      assert.ok(upstreamSubmission?.type === "execution_submitted");
      const anchor = upstreamSubmission.payload.execution.submission!.commitSha!;
      const integrationTaskId = "task_ceo_integration",
        integrationExecutionId = "exe-ceo-integration";
      const created = await run({ kind: "task-create", taskId: integrationTaskId, title: "CEO integration" });
      const packagePath = String((created as Record<string, unknown>).packagePath);
      await realizeTaskPlanFixture(f.root, packagePath, (planPath: string) =>
        run({ kind: "doc-submit", paths: [planPath] }),
      );
      await run({
        kind: "relation-relate",
        sourceRef: `task/${integrationTaskId}`,
        targetRef: `task/${upstreamTaskId}`,
        relationType: "depends-on",
        rationale: "Integrate the approved upstream cut",
        expectedVersion: 0,
      });
      await f.cell().settlePendingMaterialization("CEO main advance");
      // The cell's canonical main also publishes its ledger; model public main in a separate checkout.
      const mainWorktree = path.join(f.root, ".worktrees", "public-main");
      git(f.root, "worktree", "add", "-qb", "public-main", mainWorktree, "origin/main");
      writeFileSync(path.join(mainWorktree, "main.txt"), "main contribution\n");
      git(mainWorktree, "add", "main.txt");
      git(mainWorktree, "commit", "-qm", "test: main advances");
      git(f.root, "update-ref", "refs/remotes/origin/main", git(mainWorktree, "rev-parse", "HEAD"));
      await run({
        kind: "task-start",
        taskId: integrationTaskId,
        executionId: integrationExecutionId,
        stackOn: upstreamTaskId,
      });
      const worktree = path.join(f.root, ".worktrees", integrationTaskId);
      assert.equal(git(worktree, "rev-parse", "HEAD"), anchor);
      git(worktree, "merge", "--no-ff", "origin/main", "-m", "test: CEO merges main");
      const mergeSha = git(worktree, "rev-parse", "HEAD");
      writeFileSync(path.join(worktree, "ceo.txt"), "CEO integration contribution\n");
      git(worktree, "add", "ceo.txt");
      git(worktree, "commit", "-qm", "test: CEO integration commit");
      const delivery = git(worktree, "rev-parse", "HEAD");
      writeFileSync(
        path.join(f.root, "harness", packagePath, "closeout.md"),
        `# Closeout\n\n## Summary\n\nDelivery ${delivery}.\n\n## Verification\n\nCEO commits checked.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nChecked.\n`,
      );
      await run({ kind: "task-submit", taskId: integrationTaskId, executionId: integrationExecutionId });
      const submitted = f
        .events()
        .find((event) => event.type === "execution_submitted" && event.taskId === integrationTaskId);
      assert.ok(submitted?.type === "execution_submitted");
      const execution = submitted.payload.execution;
      assert.equal(execution.deliveryBaseline?.kind, "commit");
      assert.equal(execution.deliveryBaseline?.kind === "commit" && execution.deliveryBaseline.commitSha, anchor);
      assert.equal(execution.submission!.commitSha, delivery);
      assert.deepEqual(
        execution.submission!.deliverables,
        ["ceo.txt", "main.txt"],
        "submission must include the CEO merge-main contribution",
      );
      const dispatch = stepsOf(await run({ kind: "task-dispatch-review", taskIds: [integrationTaskId] }))[0]!;
      assert.equal(dispatch.outcome, "already_dispatched");
      const prompt = f.launches.at(-1)!.prompt;
      assert.ok(prompt.includes(JSON.stringify(execution.deliveryBaseline)));
      assert.ok(prompt.includes(submissionDigest(execution.submission!)));
      assert.ok(prompt.includes(`ha task show ${integrationTaskId} --json`));
      const shown = await run({ kind: "task-show", taskId: integrationTaskId });
      assert.equal(shown.outcome, "applied", JSON.stringify(shown));
      const reviewed = JSON.parse(String(shown.evidence)).executions.find(
        (candidate: { executionId: string }) => candidate.executionId === integrationExecutionId,
      );
      assert.deepEqual(reviewed.submission, execution.submission);
      assert.ok(prompt.includes(`artifacts/reports/${dispatch.dispatchId}.md`));
      assert.deepEqual(git(worktree, "rev-list", "--first-parent", `${anchor}..${delivery}`).split("\n"), [
        delivery,
        mergeSha,
      ]);
      assert.deepEqual(
        git(worktree, "diff", "--name-only", anchor, delivery).split("\n"),
        execution.submission!.deliverables,
      );
      // Moving default main to the delivered cut must not shrink the frozen manifest on amend.
      git(f.root, "update-ref", "refs/remotes/origin/main", delivery);
      await run({ kind: "task-submit", taskId: integrationTaskId, executionId: integrationExecutionId, amend: true });
      const amended = f
        .events()
        .filter((event) => event.type === "execution_submitted" && event.taskId === integrationTaskId)
        .at(-1);
      assert.ok(amended?.type === "execution_submitted");
      assert.deepEqual(amended.payload.execution.submission!.deliverables, execution.submission!.deliverables);
      assert.equal(f.launches.length, 2, "unchanged cut reuses the review dispatch");
    } finally {
      await f.close();
    }
  });
});
