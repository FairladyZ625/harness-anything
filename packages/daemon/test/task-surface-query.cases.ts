import type { TestContext } from "node:test";
type CaseFn = (t: TestContext) => void | Promise<void>;
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import {
  canonicalRoot,
  workspaceId,
  validateDaemonRpcCall,
  parseDaemonRpcParams,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";
import { openGoldenBootstrappedRepoCell as openRepoCell } from "./fixtures/task-golden-cell.ts";
import { actor, evidence, initRepo } from "./task-surface.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createHash } from "node:crypto";
import { materializeCellReplica } from "./edge-repository-cut.fixtures.ts";
import { execFileSync } from "node:child_process";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";
import { parseDaemonReadResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import { serveKeycloak } from "./keycloak.fixtures.ts";

export const case_01: CaseFn = async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-query-real-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-query-real"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-query-real",
      now: () => "2026-08-16T00:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    for (const [index, title] of [
      ["Alpha", "Alpha"],
      ["Beta", "Beta"],
      ["Gamma", "Gamma"],
      ["Delta", "Delta"],
      ["Epsilon", "Epsilon"],
    ] as const) {
      const taskId = `task_real_${index}`;
      const created = await cell.run({ kind: "task-create", taskId, title }, binding);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      if (index === "Beta" || index === "Delta")
        await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
          cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
        );
    }
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-start",
            taskId: "task_real_Beta",
            executionId: "exe_real_beta",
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
            kind: "task-start",
            taskId: "task_real_Delta",
            executionId: "exe_real_delta",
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
            kind: "relation-relate",
            sourceRef: "task/task_real_Alpha",
            targetRef: "task/task_real_Beta",
            relationType: "depends-on",
            rationale: "Alpha waits for Beta",
            expectedVersion: 0,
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
            kind: "relation-relate",
            sourceRef: "task/task_real_Gamma",
            targetRef: "task/task_real_Delta",
            relationType: "depends-on",
            rationale: "Gamma waits for Delta",
            expectedVersion: 0,
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const proposed = await cell.run(
      {
        kind: "decision-propose",
        body: "# Decision-derived placement\n\n## 背景\n\nThe GUI needs stable placement.\n\n## 权衡\n\nCompare retaining and dropping placement.\n\n## 结论\n\nRetain placement.\n",
        jsonInput: JSON.stringify({
          title: "Place Alpha",
          question: "Should the list retain Decision-derived placement?",
          riskTier: "medium",
          urgency: "medium",
          vertical: "software/coding",
          preset: "standard-task",
          decisionClass: "ordinary",
          appliesTo: { modules: ["daemon-query"], productLines: ["gui"] },
          chosen: [{ id: "CH1", text: "Place it" }],
          rejected: [
            {
              id: "RJ1",
              text: "Drop placement",
              whyNot: "The GUI contract needs it.",
            },
          ],
          claims: [],
          fulfillments: [],
        }),
      },
      binding,
    );
    assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
    const spawningDecisionId = String(evidence(proposed).decisionId);
    assert.match(spawningDecisionId, /^dec_/u);
    const placement = await cell.run(
      {
        kind: "relation-relate",
        sourceRef: `decision/${spawningDecisionId}/CH1`,
        targetRef: "task/task_real_Alpha",
        relationType: "derives",
        rationale: "The Decision supplies task placement.",
        expectedVersion: 0,
      },
      binding,
    );
    assert.equal(placement.outcome, "applied", JSON.stringify(placement));
    const missingFact = await cell.run(
      {
        kind: "fact-record",
        taskId: "task_missing",
        statement: "This Fact must not be published",
        evidenceSource: "test:missing-task",
        confidence: "high",
        memoryClass: "semantic",
      },
      binding,
    );
    assert.equal(missingFact.code, "task_not_found");
    const factReceipt = await cell.run(
      {
        kind: "fact-record",
        taskId: "task_real_Alpha",
        statement: "Alpha depends on Beta for query equivalence",
        evidenceSource: "task-relation/depends-on",
        confidence: "high",
        memoryClass: "semantic",
      },
      binding,
    );
    assert.equal(factReceipt.outcome, "applied", JSON.stringify(factReceipt));

    const taskBytes = JSON.stringify(await cell.read("repo.tasks.list", {})),
      graphBytes = JSON.stringify(await cell.read("repo.triadic.relationGraph")),
      unparameterizedGraph = JSON.parse(graphBytes) as { edges: unknown[]; page?: { limit: number } };
    assert.equal(unparameterizedGraph.page?.limit, 500, "unparameterized relation graph keeps the paged full read");
    const unparameterized = JSON.parse(taskBytes) as {
      page?: unknown;
      rows: {
        taskId: string;
        blockingAssessment: { blockers: { targetTaskId: string }[] };
      }[];
    };
    assert.deepEqual(
      unparameterized.page,
      { limit: 500, cursor: null, nextCursor: null },
      "unparameterized task list keeps the default-bounded page",
    );
    assert.deepEqual(
      unparameterized.rows
        .find(({ taskId }) => taskId === "task_real_Alpha")
        ?.blockingAssessment.blockers.map(({ targetTaskId }) => targetTaskId),
      ["task_real_Beta"],
      "unparameterized guiTasks must judge blockers from the complete relation graph",
    );
    const alphaPlacement = (
      unparameterized.rows.find(({ taskId }) => taskId === "task_real_Alpha") as {
        placement: { productLines: string[]; spawningDecisionIds: string[] };
      }
    ).placement;
    assert.deepEqual(
      { productLines: alphaPlacement.productLines, spawningDecisionIds: alphaPlacement.spawningDecisionIds },
      { productLines: ["gui"], spawningDecisionIds: [spawningDecisionId] },
    );
    assert.equal("moduleKeys" in alphaPlacement, false);
    await cell.close();
    cell = await openRepoCell({
      repoId: workspaceId("task-query-real"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-query-real-reopen",
      now: () => "2026-08-16T00:00:00.000Z",
    });
    assert.equal(
      JSON.stringify(await cell.read("repo.tasks.list", {})),
      taskBytes,
      "unparameterized task list must be byte-identical across reopen",
    );
    assert.equal(
      JSON.stringify(await cell.read("repo.triadic.relationGraph")),
      graphBytes,
      "unparameterized relation graph must be byte-identical across reopen",
    );

    const active = await cell.read("repo.tasks.list", { status: "active" });
    assert.deepEqual(
      active.rows.map((row) => row.taskId),
      ["task_real_Beta", "task_real_Delta"],
    );
    assert.equal(active.rows.length, 2);
    assert.deepEqual(active.page, { limit: 500, cursor: null, nextCursor: null });
    const windowed = await cell.read("repo.tasks.list", {
      updatedAfter: "2026-08-15T00:00:00.000Z",
    });
    assert.deepEqual(
      windowed.rows.map((row) => row.taskId),
      JSON.parse(taskBytes)
        .rows.filter((row: { updatedAt: string }) => row.updatedAt >= "2026-08-15T00:00:00.000Z")
        .map((row: { taskId: string }) => row.taskId),
    );
    const changed = await cell.read("repo.tasks.list", {
      changedAfterRevision: 7,
    });
    assert.deepEqual(
      changed.rows.map((row) => row.taskId),
      JSON.parse(taskBytes)
        .rows.filter((row: { workspaceRevision: number }) => row.workspaceRevision > 7)
        .map((row: { taskId: string }) => row.taskId),
    );
    let page = await cell.read("repo.tasks.list", { limit: 2 }),
      paged: typeof page.rows = [];
    while (true) {
      paged = [...paged, ...page.rows];
      if (!page.page?.nextCursor) break;
      page = await cell.read("repo.tasks.list", {
        limit: 2,
        cursor: page.page.nextCursor,
      });
    }
    assert.equal(page.page?.nextCursor, null);
    const unparameterizedRows = JSON.parse(taskBytes).rows;
    assert.equal(
      JSON.stringify(paged),
      JSON.stringify(unparameterizedRows),
      "paged walk must concatenate to the unparameterized rows",
    );
    const graphPage = await cell.read("repo.triadic.relationGraph", {
      limit: 1,
    });
    const graphEdges = JSON.parse(graphBytes).edges as { relationId: string; relationType: string }[];
    assert.deepEqual(
      graphEdges.map((edge) => edge.relationType).sort(),
      ["depends-on", "depends-on", "derives", "executes", "executes", "produces"],
      "fixture carries two depends-on task edges, one Decision derives edge, two execution→task executes edges, and one task→fact produces edge",
    );
    assert.equal(graphPage.edges.length, 1);
    assert.equal(graphPage.page?.limit, 1);
    assert.ok(graphPage.page?.nextCursor, "one edge per page must leave a next cursor when more edges remain");
    const neighborhood = await cell.read("repo.triadic.relationGraph", {
      entity: "task/task_real_Alpha",
      hops: {
        direction: "both",
        relationTypes: ["depends-on", "derives", "executes", "produces"],
        maxDepth: 4,
        maxNodes: 100,
      },
      status: "active",
    });
    assert.ok(neighborhood.edges.length > 0);
    assert.ok(
      neighborhood.edges.some(
        (edge) => edge.sourceRef === "task/task_real_Alpha" || edge.targetRef === "task/task_real_Alpha",
      ),
    );
    // Slice A: the same route also serves one entity's indexed page — no hops, bounded by that
    // entity's incident edges instead of the repository total.
    const entityPage = await cell.read("repo.triadic.relationGraph", { entity: "task/task_real_Alpha" });
    assert.ok(entityPage.edges.length > 0);
    assert.ok(
      entityPage.edges.every(
        (edge) => edge.sourceRef === "task/task_real_Alpha" || edge.targetRef === "task/task_real_Alpha",
      ),
      "entity page must not widen to unrelated edges",
    );
    assert.equal(entityPage.page?.limit, 500);
    let graphWalk = await cell.read("repo.triadic.relationGraph", { limit: 1 }),
      walked: typeof graphWalk.edges = [];
    while (true) {
      walked = [...walked, ...graphWalk.edges];
      if (!graphWalk.page?.nextCursor) break;
      graphWalk = await cell.read("repo.triadic.relationGraph", {
        limit: 1,
        cursor: graphWalk.page.nextCursor,
      });
    }
    assert.deepEqual(
      walked.map((edge) => edge.relationId),
      graphEdges.map((edge) => edge.relationId),
      "relation graph pages must concatenate to the unparameterized edges",
    );
    let taskActionPage = evidence(await cell.run({ kind: "task-list", limit: 2 }, binding)),
      taskActionRows = [...(taskActionPage.rows as { taskId: string }[])];
    while ((taskActionPage.page as { nextCursor: string | null }).nextCursor) {
      taskActionPage = evidence(
        await cell.run(
          {
            kind: "task-list",
            limit: 2,
            cursor: (taskActionPage.page as { nextCursor: string }).nextCursor,
          },
          binding,
        ),
      );
      taskActionRows = [...taskActionRows, ...(taskActionPage.rows as { taskId: string }[])];
    }
    assert.deepEqual(
      taskActionRows.map(({ taskId }) => taskId),
      unparameterizedRows
        .filter(
          (row: { snapshot?: { task?: { packageDisposition?: string } } }) =>
            (row.snapshot?.task?.packageDisposition ?? "active") === "active",
        )
        .map((row: { taskId: string }) => row.taskId),
    );
    const relationActionFull = evidence(await cell.run({ kind: "relation-list" }, binding));
    let relationActionPage = evidence(await cell.run({ kind: "relation-list", limit: 1 }, binding)),
      relationActionRows = [...(relationActionPage.rows as { relationId: string }[])];
    while ((relationActionPage.page as { nextCursor: string | null }).nextCursor) {
      relationActionPage = evidence(
        await cell.run(
          {
            kind: "relation-list",
            limit: 1,
            cursor: (relationActionPage.page as { nextCursor: string }).nextCursor,
          },
          binding,
        ),
      );
      relationActionRows = [...relationActionRows, ...(relationActionPage.rows as { relationId: string }[])];
    }
    assert.deepEqual(
      relationActionRows.map(({ relationId }) => relationId),
      (relationActionFull.rows as { relationId: string }[]).map(({ relationId }) => relationId),
    );
    const graphState = await cell.read("repo.triadic.relationGraph", {
      status: "active",
    });
    assert.ok(graphState.edges.every((edge) => edge.state === "active"));
    const edgeFacet = await cell.read("repo.triadic.relationGraph", {
        facet: "edges",
        relationType: "derives",
        state: "active",
        direction: "directed",
      }),
      factsFacet = await cell.read("repo.triadic.relationGraph", { facet: "facts" }),
      coverageFacet = await cell.read("repo.triadic.relationGraph", { facet: "coverageRows" });
    assert.deepEqual(
      edgeFacet.edges.map(({ relationType, state, direction }) => ({ relationType, state, direction })),
      [{ relationType: "derives", state: "active", direction: "directed" }],
    );
    assert.deepEqual([edgeFacet.coverageRows, edgeFacet.factAnchors, edgeFacet.facts], [[], [], []]);
    assert.deepEqual(
      factsFacet.facts.map(({ anchor, text, category, taskId, archived }) => ({
        anchor,
        text,
        category,
        taskId,
        archived,
      })),
      [
        {
          anchor: `fact/${String((factReceipt as Record<string, unknown>).factId)}`,
          text: "Alpha depends on Beta for query equivalence",
          category: "lesson",
          taskId: "task_real_Alpha",
          archived: false,
        },
      ],
    );
    assert.deepEqual([factsFacet.edges, factsFacet.coverageRows, factsFacet.factAnchors], [[], [], []]);
    assert.equal(coverageFacet.facet, "coverageRows");
    assert.deepEqual([coverageFacet.edges, coverageFacet.factAnchors, coverageFacet.facts], [[], [], []]);
    assert.equal(edgeFacet.page?.limit, 500);
    assert.equal(factsFacet.page?.limit, 500);
    await assert.rejects(cell.read("repo.triadic.relationGraph", { facet: "factAnchors" } as never), /facet|invalid/u);
    const decisionSummary = await cell.read("repo.decisions.list", { projection: "summary" }),
      decisionFull = await cell.read("repo.decisions.list", { projection: "full" });
    assert.equal(decisionSummary.projection, "summary");
    assert.deepEqual(Object.keys(decisionSummary.decisions[0]!).sort(), [
      "decisionId",
      "proposedAt",
      "riskTier",
      "state",
      "title",
      "urgency",
    ]);
    assert.equal(decisionFull.projection, "full");
    assert.equal(Object.hasOwn(decisionFull.decisions[0]!, "readiness"), true);
    await assert.rejects(cell.read("repo.tasks.list", { status: "not-a-status" }), /status is invalid/u);
    await assert.rejects(cell.read("repo.triadic.relationGraph", { limit: 0 }), /limit must be an integer/u);
    await assert.rejects(cell.read("repo.triadic.relationGraph", { facet: "unknown" as "facts" }), /invalid/u);
    await assert.rejects(
      cell.read("repo.triadic.relationGraph", { facet: "facts", relationType: "derives" }),
      /invalid/u,
    );
    const deltaBase = await cell.read("repo.tasks.list", {}),
      archive = await cell.run(
        { kind: "task-archive", taskIds: ["task_real_Alpha"], reason: "Verify archive delta visibility" },
        binding,
      );
    assert.equal(archive.outcome, "applied", JSON.stringify(archive));
    for (const activePackagesOnly of [undefined, false, true]) {
      const filter = activePackagesOnly === undefined ? {} : { activePackagesOnly };
      let delta = await cell.read("repo.tasks.list", {
        ...filter,
        changedAfterRevision: deltaBase.watermark,
        limit: 1,
      });
      const rows = [...delta.rows];
      while (delta.page?.nextCursor) {
        delta = await cell.read("repo.tasks.list", {
          ...filter,
          changedAfterRevision: deltaBase.watermark,
          limit: 1,
          cursor: delta.page.nextCursor,
        });
        rows.push(...delta.rows);
      }
      assert.ok(rows.every(({ workspaceRevision }) => workspaceRevision > deltaBase.watermark));
      assert.equal(
        rows.some(
          ({ taskId, snapshot }) => taskId === "task_real_Alpha" && snapshot.task?.packageDisposition === "archived",
        ),
        activePackagesOnly !== true,
      );
    }
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
};

export const case_02: CaseFn = async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-fact-query-real-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("fact-query-real"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "fact-query-real",
      now: () => "2026-08-16T00:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-create",
            taskId: "task_fact_query",
            title: "Fact query",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    assert.deepEqual(evidence(await cell.run({ kind: "fact-type-list" }, binding)).domainTypes, []);
    for (const domainType of ["architecture", "custom-3", "custom-4", "custom-5"])
      assert.equal(
        (
          await cell.run(
            {
              kind: "fact-type-register",
              statement: `Registered Fact domain type: ${domainType}`,
              evidenceSource: "fact-query-fixture",
              confidence: "high",
              memoryClass: "semantic",
              registersDomainType: domainType,
            },
            binding,
          )
        ).outcome,
        "applied",
      );
    const vocabulary = evidence(await cell.run({ kind: "fact-type-list" }, binding));
    assert.deepEqual(
      (vocabulary.domainTypes as { domainType: string }[]).map(({ domainType }) => domainType),
      ["architecture", "custom-3", "custom-4", "custom-5"],
    );
    assert.match(String((vocabulary.domainTypes as { registeredByFactId: string }[])[0]?.registeredByFactId), /^F-/u);
    const guiVocabulary = (await cell.read("repo.triadic.relationGraph", { facet: "facts" })) as {
      readonly domainTypes: readonly { readonly domainType: string; readonly registeredByFactId: string }[];
    };
    assert.equal(JSON.stringify(guiVocabulary.domainTypes), JSON.stringify(vocabulary.domainTypes));
    for (let index = 1; index <= 5; index += 1)
      assert.equal(
        (
          await cell.run(
            {
              kind: "fact-record",
              taskId: "task_fact_query",
              factId: `F-${String(index).padStart(8, "0")}`,
              statement: `Fact observation ${index}`,
              evidenceSource: "fact-query-fixture",
              observedAt: `2026-08-15T00:00:0${index}.000Z`,
              confidence: "high",
              ...(index <= 2 ? { domainTypes: ["architecture"] } : { domainTypes: [`custom-${index}`] }),
              memoryClass: "semantic",
            },
            binding,
          )
        ).outcome,
        "applied",
      );
    // The retired `ha fact search` ingress is closed at the command-descriptor
    // boundary; its read path lives on in the projection and the GUI facts facet.
    await assert.rejects(
      cell.run({ kind: "fact-search", taskId: "task_fact_query" }, binding),
      (error: unknown) => (error as { readonly code?: string }).code === "unsupported_command",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "fact-reclassify",
            factId: "F-00000001",
            domainTypes: ["architecture", "custom-3"],
            rationale: "This observation now spans architecture and the custom-3 facet.",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const reclassified = evidence(await cell.run({ kind: "fact-show", factId: "F-00000001" }, binding));
    assert.deepEqual((reclassified.fact as { domainTypes: string[] }).domainTypes, ["architecture", "custom-3"]);
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
};

export const case_03: CaseFn = async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-read-surface-")),
    repoId = workspaceId("task-read-surface");
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-read-surface",
      now: () => "2026-08-15T03:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    await cell.run(
      {
        kind: "task-create",
        taskId: "task_target",
        title: "Target",
      },
      binding,
    );
    writeFileSync(
      path.join(rootDir, "task-input.json"),
      JSON.stringify({
        title: "Searchable Surface",
        workKind: "fix",
        riskTier: "high",
        urgency: "medium",
        surfaces: ["ha task list"],
      }),
    );
    const created = (await cell.run(
      {
        kind: "task-create",
        taskId: "task_source",
        idempotencyKey: "stable-create",
        fromFile: "task-input.json",
      },
      binding,
    )) as Record<string, unknown>;
    assert.equal(created.outcome, "applied");
    assert.equal(created.status, "accepted_durable");
    const createdVisible = await cell.run(
      {
        kind: "receipt-show",
        opId: String(created.opId),
        waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
        timeoutMs: 5_000,
      },
      binding,
    );
    assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible));
    await realizeTaskPlanFixture(rootDir, String(created.packagePath), (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
    );
    for (const action of [
      { kind: "task-create", taskId: "task_child_alpha", title: "Child Alpha", parentTaskId: "task_source" },
      { kind: "task-create", taskId: "task_child_beta", title: "Child Beta", parentTaskId: "task_source" },
      {
        kind: "task-create",
        taskId: "task_grandchild",
        title: "Grandchild Needle",
        parentTaskId: "task_child_alpha",
      },
    ] as const)
      assert.equal((await cell.run(action, binding)).outcome, "applied");
    assert.equal(
      (await cell.run({ kind: "entity-pin", entityRef: "task/task_child_beta" }, binding)).outcome,
      "applied",
    );
    const eventCount = makeTaskEventReader({
      repoId: "task-read-surface",
      rootDir,
    }).read().events.length;
    const reused = (await cell.run(
      {
        kind: "task-create",
        title: "Different retry title",
        idempotencyKey: "stable-create",
      },
      binding,
    )) as Record<string, unknown>;
    assert.equal(reused.taskId, "task_source");
    assert.match(String(reused.evidence), /"reused":true/u);
    const startPreview = await cell.run(
        {
          kind: "task-start",
          taskId: "task_source",
          ttlMs: 60_000,
          dryRun: true,
        },
        binding,
      ),
      relationPreview = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: "task/task_source",
          targetRef: "task/task_target",
          relationType: "depends-on",
          rationale: "Preview only",
          expectedVersion: 0,
          dryRun: true,
        },
        binding,
      );
    assert.equal(startPreview.outcome, "pending");
    assert.equal(startPreview.status, "unknown");
    assert.equal(startPreview.acceptance, null);
    assert.equal(startPreview.proof, undefined);
    assert.equal(relationPreview.outcome, "op_rejected");
    assert.equal(relationPreview.code, "invalid_command");
    assert.equal(makeTaskEventReader({ repoId: "task-read-surface", rootDir }).read().events.length, eventCount);
    await cell.run(
      {
        kind: "relation-relate",
        sourceRef: "task/task_source",
        targetRef: "task/task_target",
        relationType: "depends-on",
        rationale: "Required target",
        expectedVersion: 0,
      },
      binding,
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "relation-relate",
            sourceRef: "task/task_target",
            targetRef: "task/task_source",
            relationType: "depends-on",
            rationale: "Would cycle",
            expectedVersion: 0,
          },
          binding,
        )
      ).outcome,
      "op_rejected",
    );
    const listed = evidence(
        await cell.run(
          {
            kind: "task-list",
            status: "planned",
            search: "searchable",
          },
          binding,
        ),
      ),
      treeReceipt = await cell.run(
        {
          kind: "task-list",
          parentTaskId: "task_source",
          depth: "all",
          search: "needle",
        },
        binding,
      ),
      tree = evidence(treeReceipt),
      filteredPage = evidence(
        await cell.run(
          {
            kind: "task-list",
            parentTaskId: "task_source",
            search: "child",
            limit: 1,
          },
          binding,
        ),
      ),
      relations = evidence(
        await cell.run(
          {
            kind: "relation-list",
            entity: "task/task_source",
            relationType: "depends-on",
            state: "active",
          },
          binding,
        ),
      ),
      review = evidence(
        await cell.run(
          {
            kind: "task-review",
            taskId: "task_source",
            reviewerId: "reviewer",
          },
          binding,
        ),
      ),
      migration = evidence(
        await cell.run(
          {
            kind: "task-contract-migrate",
            mode: "dry-run",
            taskId: "task_source",
          },
          binding,
        ),
      );
    assert.deepEqual(
      (listed.rows as { taskId: string }[]).map((row) => row.taskId),
      ["task_source"],
    );
    assert.equal(
      (listed.rows as { rootAssessment: { directChildCount: number } }[])[0]?.rootAssessment.directChildCount,
      2,
      "a filtered list still counts each row's children across the whole ledger",
    );
    const everything = evidence(await cell.run({ kind: "task-list" }, binding));
    assert.deepEqual(
      (everything.rows as { taskId: string }[])
        .map((row) => row.taskId)
        .filter((taskId) => taskId.startsWith("task_child") || taskId === "task_grandchild")
        .sort(),
      ["task_child_alpha", "task_child_beta", "task_grandchild"],
      "a list without --parent includes child tasks",
    );
    assert.equal(tree.schema, "task-list/v2");
    assert.equal((treeReceipt as Record<string, unknown>).schema, "task-list/v2");
    assert.deepEqual((treeReceipt as Record<string, unknown>).rows, tree.rows);
    assert.deepEqual(tree.rows, [
      {
        taskId: "task_child_alpha",
        title: "Child Alpha",
        status: "planned",
        pinned: false,
        children: [
          {
            taskId: "task_grandchild",
            title: "Grandchild Needle",
            status: "planned",
            pinned: false,
            children: [],
          },
        ],
      },
    ]);
    assert.deepEqual(
      (filteredPage.rows as { taskId: string }[]).map(({ taskId }) => taskId),
      ["task_child_alpha"],
    );
    assert.equal(typeof (filteredPage.page as { nextCursor: unknown }).nextCursor, "string");
    assert.equal((relations.rows as unknown[]).length, 1);
    // #1542: event-backed truth already answers this read; an unmaterialized generated-cache
    // must not stand as a permanent hard-fail warning on an otherwise healthy workspace.
    assert.deepEqual(relations.warnings, []);
    assert.equal(review.completionAuthority, false);
    assert.match(JSON.stringify(migration), /"status":"current"/u);
    const superseded = (await cell.run(
      {
        kind: "task-supersede",
        oldTaskId: "task_source",
        title: "Replacement Surface",
        slug: "replacement-surface",
        reason: "Reframed scope",
      },
      binding,
    )) as Record<string, unknown>;
    assert.equal(superseded.outcome, "applied", JSON.stringify(superseded));
    assert.equal(typeof superseded.replacementTaskId, "string");
    const replay = makeTaskProjection({ rootDir, eventStore: makeTaskEventReader({ repoId, rootDir }) });
    assert.equal(replay.read("task_source").snapshot.task?.packageDisposition, "archived");
    replay.close();
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
};

export const case_04: CaseFn = async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-lease-exit-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  let clock = "2026-08-15T02:00:00.000Z";
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-lease-exit"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-lease-exit",
      now: () => clock,
    });
    const holder = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-surface" },
          executor: { kind: "agent" as const, id: "executor-departed" },
        },
        source: "local" as const,
      },
      "admin",
    );
    const reclaimer = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-surface" },
          executor: { kind: "agent" as const, id: "executor-reclaimer" },
        },
        source: "local" as const,
      },
      "admin",
    );
    const created = await cell.run({ kind: "task-create", taskId: "task_lease", title: "Lease exit" }, holder);
    assert.equal(created.outcome, "applied");
    assert.equal(created.status, "accepted_durable");
    const createdVisible = await cell.run(
      {
        kind: "receipt-show",
        opId: created.opId,
        waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
        timeoutMs: 5_000,
      },
      holder,
    );
    assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible));
    await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, holder),
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-start",
            taskId: "task_lease",
            executionId: "exe_lapse",
            ttlMs: 60_000,
          },
          holder,
        )
      ).outcome,
      "applied",
    );
    const held = String(
      ((await cell.run({ kind: "task-show", taskId: "task_lease" }, reclaimer)) as Record<string, unknown>).summary,
    );
    assert.match(held, /\nlease: [^\n]*phase=held/u, held);
    assert.match(held, /\nlease: [^\n]*expiresAt=2026-08-15T02:01:00\.000Z/u, held);
    // A held ordinary-agent lease requires an explicit handoff reason from another session.
    const earlyReclaim = await cell.run(
      {
        kind: "task-release",
        taskId: "task_lease",
      },
      reclaimer,
    );
    assert.equal(earlyReclaim.outcome, "op_rejected", JSON.stringify(earlyReclaim));
    assert.equal((earlyReclaim as Record<string, unknown>).code, "lease_conflict", JSON.stringify(earlyReclaim));
    clock = "2026-08-15T03:00:00.000Z";
    const summary = String(
      ((await cell.run({ kind: "task-show", taskId: "task_lease" }, reclaimer)) as Record<string, unknown>).summary,
    );
    assert.match(summary, /\nlease: [^\n]*executionId=exe_lapse[^\n]*phase=orphaned/u, summary);
    assert.match(summary, /\nlease: [^\n]*expiresAt=2026-08-15T02:01:00\.000Z/u, summary);
    assert.match(summary, /\ntask: [^\n]*status=active[^\n]*/u, summary);
    assert.match(summary, /executions:\n[^\n]*\texe_lapse\t/u, summary);
    // The reporter's bite: the failed append must say when the lease lapsed and name the round to re-enter.
    const bite = (await cell.run(
      {
        kind: "task-progress-append",
        taskId: "task_lease",
        text: "Append after the lease lapsed",
        evidence: [],
      },
      reclaimer,
    )) as Record<string, unknown>;
    assert.equal(bite.outcome, "op_rejected", JSON.stringify(bite));
    assert.equal(bite.code, "progress_lease_required", JSON.stringify(bite));
    assert.deepEqual(bite.diagnostic, { kind: "failure", code: "progress_lease_required" });
    const outsider = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-outsider" },
          executor: { kind: "agent" as const, id: "executor-outsider" },
        },
        source: "local" as const,
      },
      "admin",
    );
    const crossPrincipal = await cell.run(
      {
        kind: "task-release",
        taskId: "task_lease",
        reason: "Different principal",
      },
      outsider,
    );
    assert.equal(crossPrincipal.outcome, "op_rejected", JSON.stringify(crossPrincipal));
    assert.equal((crossPrincipal as Record<string, unknown>).code, "lease_conflict", JSON.stringify(crossPrincipal));
    // Once orphaned, the same principal can recover without an explicit handoff reason.
    const released = await cell.run(
      {
        kind: "task-release",
        taskId: "task_lease",
      },
      reclaimer,
    );
    assert.equal(released.outcome, "applied", JSON.stringify(released));
    assert.equal(evidence(await cell.run({ kind: "task-show", taskId: "task_lease" }, reclaimer)).lease, null);
    // The recovery the error prescribes must actually work: same execution re-leases the round, then the append lands.
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-start",
            taskId: "task_lease",
            executionId: "exe_lapse",
            ttlMs: 60_000,
          },
          reclaimer,
        )
      ).outcome,
      "applied",
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-progress-append",
            taskId: "task_lease",
            text: "Re-entered after the lapse",
            evidence: [],
          },
          reclaimer,
        )
      ).outcome,
      "applied",
    );
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
};

export const case_05: CaseFn = async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-round-reenter-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-round-reenter"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-round-reenter",
      now: () => "2026-08-15T02:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const created = await cell.run(
      {
        kind: "task-create",
        taskId: "task_round",
        title: "Round re-entry",
      },
      binding,
    );
    assert.equal(created.outcome, "applied");
    assert.equal(created.status, "accepted_durable");
    const createdVisible = await cell.run(
      {
        kind: "receipt-show",
        opId: created.opId,
        waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
        timeoutMs: 5_000,
      },
      binding,
    );
    assert.equal(createdVisible.wait?.state, "satisfied", JSON.stringify(createdVisible));
    await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
      cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
    );
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-start",
            taskId: "task_round",
            executionId: "exe_round",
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
            taskId: "task_round",
            reason: "Holder handed the round back",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    // Release ends the lease but not the round: the execution is still active, so a *second* execution stays refused.
    const second = await cell.run({ kind: "task-start", taskId: "task_round", executionId: "exe_second" }, binding);
    assert.equal(second.outcome, "op_rejected", JSON.stringify(second));
    assert.equal(second.code, "invalid_transition");
    // The adjudicated exit: the same execution re-leases the round it never finished.
    const rejoined = await cell.run({ kind: "task-start", taskId: "task_round", executionId: "exe_round" }, binding);
    assert.equal(rejoined.outcome, "applied", JSON.stringify(rejoined));
    const shown = evidence(await cell.run({ kind: "task-show", taskId: "task_round" }, binding));
    assert.deepEqual(
      (
        shown.executions as readonly {
          readonly executionId: string;
          readonly state: string;
        }[]
      ).map((row) => `${row.executionId}/${row.state}`),
      ["exe_round/active"],
    );
    assert.equal((shown.lease as { readonly executionId: string } | null)?.executionId, "exe_round");
    // Re-entry must not require the caller to remember the id. Omitting it used to derive a fresh one,
    // which the round then refused — the reported dead end, reachable with no execution id at all.
    assert.equal(
      (
        await cell.run(
          {
            kind: "task-release",
            taskId: "task_round",
            reason: "Handed back again",
          },
          binding,
        )
      ).outcome,
      "applied",
    );
    const blind = await cell.run({ kind: "task-start", taskId: "task_round" }, binding);
    assert.equal(blind.outcome, "applied", JSON.stringify(blind));
    assert.equal(
      (
        evidence(await cell.run({ kind: "task-show", taskId: "task_round" }, binding)).lease as {
          readonly executionId: string;
        } | null
      )?.executionId,
      "exe_round",
    );
    // Replay is the real contract: a cold rebuild from the event log must not grow a duplicate execution.
    await cell.close();
    cell = undefined;
    const store = makeTaskEventReader({ repoId: "task-round-reenter", rootDir }),
      replay = makeTaskProjection({ rootDir, eventStore: store });
    replay.close();
    rmSync(replay.path, { force: true });
    replay.rebuild();
    assert.deepEqual(
      replay.read("task_round").snapshot.executions.map((row) => `${row.executionId}/${row.state}`),
      ["exe_round/active"],
    );
    replay.close();
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
};

export const case_06: CaseFn = async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-readiness-"));
  let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
  try {
    initRepo(rootDir);
    cell = await openRepoCell({
      repoId: workspaceId("task-readiness"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "task-readiness",
      now: () => "2026-08-15T02:00:00.000Z",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    assert.equal(
      (await cell.run({ kind: "task-create", taskId: "task_ready", title: "Readiness" }, binding)).outcome,
      "applied",
    );
    const listed = await cell.run({ kind: "task-list" }, binding),
      payload = evidence(listed);
    assert.equal(listed.outcome, "applied");
    // A caught-up read now says so in its own payload, so "count=0" can never again be mistaken for an empty ledger.
    assert.equal(payload.status, "ready");
    assert.equal(payload.watermark, payload.sourceRevision);
    assert.equal(listed.proof?.canonicalVisible, true);
    assert.equal(listed.proof?.appliedCut, payload.watermark);
    assert.match(String((listed as Record<string, unknown>).summary), /status=ready/u);
  } finally {
    await cell?.close();
    removeTempRepository(rootDir);
  }
};

export function createScope_1() {
  return {
    case_07: (async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-list-default-page-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        cell = await openRepoCell({
          repoId: workspaceId("task-list-default-page"),
          rootDir: canonicalRoot(rootDir),
          ownerId: "task-list-default-page",
          now: () => "2026-08-15T03:00:00.000Z",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
        for (let index = 0; index < 51; index += 1)
          assert.equal(
            (
              await cell.run(
                { kind: "task-create", taskId: `task_${String(index).padStart(2, "0")}`, title: `Task ${index}` },
                binding,
              )
            ).outcome,
            "applied",
          );
        const listed = evidence(await cell.run({ kind: "task-list" }, binding));
        assert.equal(listed.rows.length, 50);
        assert.equal(listed.page.limit, 50);
        assert.equal(typeof listed.page.nextCursor, "string");
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    }) as CaseFn,
    case_08: (async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-work-presentation-"));
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        cell = await openRepoCell({
          repoId: workspaceId("task-work-presentation"),
          rootDir: canonicalRoot(rootDir),
          ownerId: "task-work-presentation",
          now: () => "2026-09-30T03:00:00.000Z",
        });
        const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
        for (const [taskId, parentTaskId] of [
          ["task_a_root", null],
          ["task_b_leaf", "task_a_root"],
          ["task_c_open", null],
        ]) {
          assert.equal(
            (
              await cell.run(
                { kind: "task-create", taskId, title: taskId, ...(parentTaskId ? { parentTaskId } : {}) },
                binding,
              )
            ).outcome,
            "applied",
          );
        }
        assert.equal(
          (
            await cell.run(
              { kind: "task-transition", taskId: "task_b_leaf", status: "cancelled", reason: "Scope retired" },
              binding,
            )
          ).outcome,
          "applied",
        );
        const show = evidence(await cell.run({ kind: "task-show", taskId: "task_a_root" }, binding));
        const works = evidence(await cell.run({ kind: "work-list", all: true }, binding));
        const work = evidence(await cell.run({ kind: "work-show", taskId: "task_a_root" }, binding));
        assert.equal(show.task.status, "cancelled");
        assert.equal(works.rows.find((row) => row.taskId === "task_a_root").status, show.task.status);
        assert.equal(work.root.status, show.task.status);
        const planned = evidence(await cell.run({ kind: "task-list", status: "planned", limit: 1 }, binding));
        assert.deepEqual(
          planned.rows.map((row) => row.taskId),
          ["task_c_open"],
        );
        assert.equal(planned.page.nextCursor, null);
        const gui = await cell.read("repo.tasks.list");
        assert.equal(gui.rows.find((row) => row.taskId === "task_a_root")!.snapshot.task!.status, show.task.status);
        const agenda = await cell.read("repo.agenda.read");
        assert.equal(
          agenda.dispatchable.some((row) => row.taskId === "task_a_root"),
          false,
        );
        // The writer still cancels the raw planned root, even though presentation already says cancelled.
        const transition = await cell.run(
          { kind: "task-transition", taskId: "task_a_root", status: "cancelled", reason: "Retire the root itself" },
          binding,
        );
        assert.equal(transition.outcome, "applied", JSON.stringify(transition));
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    }) as CaseFn,
  };
}

export function createScope_2() {
  const binding = withPolicyGroup(
    {
      actor: {
        principal: { personId: "person-task-read-set" },
        executor: { kind: "agent", id: "agent-task-read-set" },
      },
      source: "local" as const,
    },
    "contributor",
  );
  interface ReadSetEvidence {
    readonly schema: string;
    readonly taskRef: string;
    readonly entries: readonly {
      readonly entityRef: string;
      readonly required: boolean;
      readonly authority: string;
      readonly freshness: string;
      readonly locator: string | null;
      readonly contentVersion: string | number | null;
      readonly whyIncluded: { readonly source: string; readonly relationId: string; readonly type: string };
    }[];
    readonly blocked: boolean;
    readonly blockedReasons: readonly { readonly code: string }[];
    readonly projectionCut: { readonly status: string; readonly watermark: number; readonly sourceRevision: number };
  }
  function taskPackageFingerprint(rootDir: string): readonly string[] {
    const base = path.join(rootDir, "harness", "tasks");
    return readdirSync(base, { recursive: true, encoding: "utf8" })
      .filter((entry) => statSync(path.join(base, entry)).isFile())
      .sort()
      .map(
        (entry) =>
          `${entry}:${createHash("sha256")
            .update(readFileSync(path.join(base, entry)))
            .digest("hex")}`,
      );
  }
  return {
    case_09: (async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-read-set-"));
      initRepo(rootDir);
      const repoId = workspaceId("task-read-set"),
        cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "task-read-set-test" });
      try {
        for (const [taskId, title] of [
          ["task_read_set_host", "Read set host"],
          ["task_read_set_required", "Required dependency"],
          ["task_read_set_related", "Related sibling"],
          ["task_read_set_late", "Late sibling"],
          ["task_read_set_isolated", "Isolated task"],
        ] as const) {
          const created = await cell.run({ kind: "task-create", taskId, title }, binding);
          assert.equal(created.outcome, "applied");
          // Complete setup publication before fingerprinting reads; acceptance alone leaves the follower running.
          await waitForFixturePublication(cell, created.opId, binding);
        }

        for (const [targetRef, relationType, rationale] of [
          ["task/task_read_set_required", "depends-on", "The host waits for the required dependency."],
          ["task/task_read_set_related", "relates", "The sibling shares the same surface."],
        ] as const)
          assert.equal(
            (
              await cell.run(
                {
                  kind: "relation-relate",
                  sourceRef: "task/task_read_set_host",
                  targetRef,
                  relationType,
                  direction: "directed",
                  origin: "declared",
                  rationale,
                  expectedVersion: 0,
                },
                binding,
              )
            ).outcome,
            "applied",
          );

        const readSet = async (taskId: string) => await cell.run({ kind: "task-read-set", taskId }, binding),
          warmed = await readSet("task_read_set_host");
        assert.equal(warmed.outcome, "applied", JSON.stringify(warmed));

        const fingerprintBefore = taskPackageFingerprint(rootDir),
          eventsBefore = makeTaskEventReader({ repoId, rootDir }).read().events.length,
          first = JSON.parse(String((await readSet("task_read_set_host")).evidence)) as ReadSetEvidence,
          second = JSON.parse(String((await readSet("task_read_set_host")).evidence)) as ReadSetEvidence;

        // (1) Two resolutions at the same cut agree field by field.
        assert.deepEqual(first, second);
        assert.equal(first.schema, "read-set/v1");
        assert.deepEqual(
          first.entries.map(({ entityRef, required, authority, whyIncluded }) => [
            entityRef,
            required,
            authority,
            whyIncluded.type,
          ]),
          [
            ["task/task_read_set_required", true, "historical", "depends-on"],
            ["task/task_read_set_related", false, "historical", "relates"],
          ],
        );
        assert.match(String(first.entries[0]?.locator), /^tasks\/task_read_set_required/u);
        assert.equal(first.entries[0]?.freshness, "current");
        assert.equal(first.entries[0]?.whyIncluded.source, "task-relation");
        assert.equal(first.blocked, false);
        assert.deepEqual(first.blockedReasons, []);

        // (3) Resolving wrote nothing: no ledger event, no byte changed in any task package.
        assert.deepEqual(taskPackageFingerprint(rootDir), fingerprintBefore);
        assert.equal(makeTaskEventReader({ repoId, rootDir }).read().events.length, eventsBefore);

        // (2) The answer is bound to the cut, not to who ran first.
        assert.equal(
          (
            await cell.run(
              {
                kind: "relation-relate",
                sourceRef: "task/task_read_set_host",
                targetRef: "task/task_read_set_late",
                relationType: "relates",
                direction: "directed",
                origin: "declared",
                rationale: "A late edge must appear in the next cut, not the previous one.",
                expectedVersion: 0,
              },
              binding,
            )
          ).outcome,
          "applied",
        );
        const third = JSON.parse(String((await readSet("task_read_set_host")).evidence)) as ReadSetEvidence;
        assert.ok(
          third.projectionCut.sourceRevision > first.projectionCut.sourceRevision,
          `${third.projectionCut.sourceRevision} must advance past ${first.projectionCut.sourceRevision}`,
        );
        assert.deepEqual(
          third.entries.map(({ entityRef }) => entityRef),
          ["task/task_read_set_required", "task/task_read_set_late", "task/task_read_set_related"],
        );

        // Negative control: no active edges yields an empty set, not an error or a filename search.
        const isolated = JSON.parse(String((await readSet("task_read_set_isolated")).evidence)) as ReadSetEvidence;
        assert.deepEqual(isolated.entries, []);
        assert.equal(isolated.blocked, false);
        assert.equal(isolated.taskRef, "task/task_read_set_isolated");

        const moved = await cell.run(
          {
            kind: "task-amend",
            taskId: "task_read_set_isolated",
            patches: [{ field: "parentTaskId", value: "task_read_set_host" }],
          },
          binding,
        );
        assert.equal(moved.outcome, "applied", JSON.stringify(moved));
        const inherited = JSON.parse(String((await readSet("task_read_set_isolated")).evidence)) as ReadSetEvidence;
        assert.equal(inherited.blocked, false, JSON.stringify(inherited));
        assert.equal(inherited.entries.length, 1);
        assert.equal(inherited.entries[0]?.entityRef, "task/task_read_set_host");
        assert.equal(inherited.entries[0]?.whyIncluded.source, "ancestor");
        assert.equal(inherited.entries[0]?.required, true);
        assert.equal(inherited.entries[0]?.authority, "normative");
        assert.match(String(inherited.entries[0]?.locator), /task_plan\.md$/u);
        assert.equal(typeof inherited.entries[0]?.contentVersion, "number");

        // Negative control: an unknown id and a short prefix of a real id are the same not-found
        // answer from the shared judgment, naming the id that was asked for.
        for (const absent of ["task_read_set_absent", "task_read_set_ho"]) {
          const missing = await readSet(absent);
          assert.equal(missing.outcome, "op_rejected", JSON.stringify(missing));
          assert.equal(missing.code, "task_not_found", JSON.stringify(missing));
          assert.match(String(missing.rejectionExplanation), new RegExp(`${absent} does not exist`, "u"));
        }
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    }) as CaseFn,
    case_10: (async () => {
      const { readTaskReadSet } = await import("@harness-anything/application");
      const cut = { status: "ready" as const, watermark: 1, sourceRevision: 1 };
      const taskRef = "task/task_host";
      const generated = Array.from({ length: 34_000 }, (_, index) => ({
        relationId: `rel_generated_${index}`,
        sourceRef: taskRef,
        targetRef: `execution/exe_${index}`,
        relationType: "executes",
        direction: "directed",
        state: "active",
        strength: "strong",
        origin: "generated",
        freshness: "current",
        rationale: "execution provenance",
        targetObservedVersion: 1,
        currentTargetVersion: 1,
      }));
      const explicit = {
        relationId: "rel_required",
        sourceRef: taskRef,
        targetRef: "task/task_required",
        relationType: "depends-on",
        direction: "directed",
        state: "active",
        strength: "strong",
        origin: "declared",
        freshness: "current",
        rationale: "required task",
        targetObservedVersion: 1,
        currentTargetVersion: 1,
      };
      let witnessReads = 0;
      const indexQueries: string[][] = [];
      const projection = {
        readTaskIndex: (query: { taskIds: string[] }) => {
          indexQueries.push(query.taskIds);
          return {
            ...cut,
            rows: query.taskIds.includes("task_required")
              ? [{ taskId: "task_required", packagePath: "tasks/required" }]
              : [],
          };
        },
        readRelationQuery: () => ({ ...cut, rows: [...generated, explicit] }),
        readEntityVersionWitness: (entityRef: string) => {
          witnessReads += 1;
          return { entityRef, freshness: "current", currentVersion: 1 };
        },
        read: () => {
          throw new Error("generated edges need no task read");
        },
        readDocumentMetadata: () => ({
          ...cut,
          document: { path: "tasks/required/task_plan.md", workspaceRevision: 1 },
        }),
      } as unknown as Parameters<typeof readTaskReadSet>[0];
      const result = readTaskReadSet(projection, "task_host");
      assert.equal(result.entries.length, 1);
      assert.equal(result.blocked, false);
      assert.equal(witnessReads, 1);
      assert.deepEqual(indexQueries, [["task_host"], ["task_required"]]);
    }) as CaseFn,
  };
}

export function createScope_3() {
  const method = "repo.entity.actions.explain" as const,
    requestSchema = "entity-action-explain-request/v1" as const,
    fixedNow = "2026-08-31T01:00:00.000Z";
  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
  }
  return {
    case_11: (async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-action-explain-")),
        repoId = workspaceId("action-explain"),
        realm = await serveKeycloak(),
        provider = new KeycloakPolicyAdapter(
          { url: realm.url, realm: "harness", resourceServerClientId: "harness-center" },
          realm.fetch,
        ),
        binding = {
          actor,
          source: "local" as const,
          identityAuthorization: {
            session: {
              provider,
              personId: actor.principal.personId,
              accessToken: realm.keycloak.account(actor.principal.personId),
              url: realm.url,
              realm: "harness",
              clientId: "harness-center",
            },
          },
        };
      realm.keycloak.permit(actor.principal.personId, "action-explain", ["task-create"]);
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        cell = await openRepoCell({
          repoId,
          rootDir: canonicalRoot(rootDir),
          ownerId: "action-explain-local",
          now: () => fixedNow,
        });
        const created = await cell.run(
          { kind: "task-create", taskId: "task-explain", title: "Explain typed daemon read" },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        await cell.read("repo.tasks.list");

        const observerStore = makeTaskEventReader({ repoId, rootDir }),
          observerProjection = makeTaskProjection({ rootDir, eventStore: observerStore, now: () => fixedNow }),
          beforeStream = observerStore.read(),
          beforeHead = observerStore.readHead(),
          beforeLease = observerProjection.currentLease("task-explain", fixedNow),
          beforeDigest = observerProjection.readStateDigest(),
          beforeStatus = cell.status(),
          beforeWorktree = git(rootDir, "status", "--porcelain=v1"),
          one = await cell.read(
            method,
            { schema: requestSchema, mode: "object", entityKind: null, refs: ["task/task-explain"] },
            binding,
          ),
          fiveHundred = await cell.read(
            method,
            {
              schema: requestSchema,
              mode: "object",
              entityKind: null,
              refs: Array.from({ length: 500 }, () => "task/task-explain"),
            },
            binding,
          );
        assert.equal(one.schema, "entity-action-explanation/v1");
        assert.equal(one.mode, "object");
        assert.equal(fiveHundred.subjects.length, 500);
        assert.equal(fiveHundred.evaluatedAtCut, one.evaluatedAtCut);
        assert.equal(
          new Set(fiveHundred.subjects.flatMap(({ actions }) => actions.map(({ evaluatedAtCut }) => evaluatedAtCut)))
            .size,
          1,
        );
        // dec_4190D5EA63D9DD208CE946F133 adds Task-owned claim, publish, revoke and re-run.
        // Owner 2026-10-21 B3 deletes task-code-doc-reconcile and task-code-doc-repoint with the mechanism.
        // dec_E369B8616F50A6208B293997E7/CH5 (W2-2) deletes task-adjudicate with the manual corridor.
        // dec_4352DFAC7C16D1624944D780D7/CH1 adds task-respond-review.
        // The catalog-runtime mutation set contributes ten invocation-validated Task actions.
        // dec_6C9E3399972A2F06C046BA89DC/CH1 adds the shared EntityRef pin and unpin actions.
        // task_b61f743f47a04298a7a96704e0 adds the declared-source witness-run action.
        // Node-local document materialization is also a declared Task action.
        // task_734306f7d3c266e1a88aa81388 adds controlled PR actions pr-rerun-failed, pr-update-branch, and land (39 -> 42).
        assert.equal(one.subjects[0]!.actions.length, 42);
        assert.ok(one.subjects[0]!.actions.some(({ action }) => action.id === "transfer-owner"));
        assert.equal(
          one.subjects[0]!.actions.some(({ action }) => action.id === "witness-run"),
          true,
        );
        assert.equal(
          one.subjects[0]!.actions.some(({ action }) => action.kind.startsWith("task-code-doc-")),
          false,
        );
        assert.deepEqual(one.subjects[0]!.actions[0]!.authorizationDecision?.actor, actor);
        assert.doesNotThrow(() => parseDaemonReadResult(method, fiveHundred));

        const failures = await cell.read(
          method,
          {
            schema: requestSchema,
            mode: "object",
            entityKind: null,
            refs: ["not-a-ref", "task/task-missing", "fact/F-ABCDEFGH", "other:task/task-explain"],
          },
          binding,
        );
        assert.equal(failures.mode, "failure");
        assert.deepEqual(
          failures.subjects.map(({ failure }) => failure?.code),
          ["invalid_entity_ref", "entity_not_found", "unsupported_explain_target", "unsupported_explain_target"],
        );
        assert.equal(failures.subjects[0]!.kind, null);
        assert.equal(failures.evaluatedAtCut, one.evaluatedAtCut);

        const catalog = await cell.read(
          method,
          { schema: requestSchema, mode: "catalog", entityKind: "task", refs: [] },
          binding,
        );
        assert.equal(catalog.evaluatedAtCut, null);
        assert.equal(
          catalog.subjects[0]!.actions.every(({ available }) => available === null),
          true,
        );
        assert.equal(
          catalog.subjects[0]!.actions.every(({ criteria }) =>
            criteria.every(({ status }) => status === "not-evaluated"),
          ),
          true,
        );

        const personRef = `person/${actor.principal.personId}`;
        realm.keycloak.permit(actor.principal.personId, `action-explain:${personRef}`, ["people-delegate"]);
        const person = await cell.read(
            method,
            { schema: requestSchema, mode: "object", entityKind: null, refs: [personRef] },
            binding,
          ),
          personDelegate = person.subjects[0]!.actions.find(({ action }) => action.id === "delegate");
        assert.equal(person.mode, "object");
        assert.equal(person.subjects[0]!.ref, personRef);
        assert.equal(personDelegate?.authorizationDecision?.policyRef, "keycloak-policy@1");
        assert.equal(personDelegate?.authorizationDecision?.outcome, "allowed");
        const missingPerson = await cell.read(
          method,
          { schema: requestSchema, mode: "object", entityKind: null, refs: ["person/person_missing"] },
          binding,
        );
        assert.equal(missingPerson.subjects[0]!.failure?.code, "entity_not_found");

        assert.deepEqual(observerStore.read(), beforeStream);
        assert.deepEqual(observerStore.readHead(), beforeHead);
        assert.deepEqual(observerProjection.currentLease("task-explain", fixedNow), beforeLease);
        assert.equal(observerProjection.readStateDigest(), beforeDigest);
        assert.equal(cell.status().queueDepth, beforeStatus.queueDepth);
        assert.equal(git(rootDir, "status", "--porcelain=v1"), beforeWorktree);
        observerProjection.close();

        const edgeUserRoot = mkdtempSync(path.join(tmpdir(), "ha-action-explain-user-"));
        try {
          await materializeCellReplica(rootDir, repoId, actor.principal.personId, edgeUserRoot);
          await cell.close();
          cell = await openRepoCell({
            repoId,
            rootDir: canonicalRoot(rootDir),
            userRoot: edgeUserRoot,
            ownerId: "action-explain-edge",
            mode: "remote-edge",
            now: () => fixedNow,
          });
          const edgeFirst = await cell.read(
              method,
              { schema: requestSchema, mode: "object", entityKind: null, refs: ["task/task-explain"] },
              binding,
            ),
            edgeSecond = await cell.read(
              method,
              { schema: requestSchema, mode: "object", entityKind: null, refs: ["task/task-explain"] },
              binding,
            );
          assert.equal(edgeFirst.subjects[0]!.actions[0]!.available, edgeSecond.subjects[0]!.actions[0]!.available);
          assert.equal(edgeFirst.evaluatedAtCut, edgeSecond.evaluatedAtCut);
        } finally {
          removeTempRepository(edgeUserRoot);
        }
      } finally {
        await cell?.close();
        await realm.close();
        removeTempRepository(rootDir);
      }
    }) as CaseFn,
    case_12: (() => {
      const params = {
        repo: { repoId: "action-explain" },
        payload: { schema: requestSchema, mode: "object", entityKind: null, refs: ["task/task-explain"] },
      } as const;
      assert.deepEqual(validateDaemonRpcCall({ method, params }), []);
      assert.match(
        validateDaemonRpcCall({
          method,
          params: { ...params, payload: { ...params.payload, actor } },
        }).join("\n"),
        /unknown field/u,
      );
      assert.match(
        validateDaemonRpcCall({
          method,
          params: { ...params, payload: { ...params.payload, cut: "canonical:1" } },
        }).join("\n"),
        /unknown field/u,
      );
    }) as CaseFn,
  };
}

export function createScope_4() {
  const task = (payload: Record<string, unknown>) =>
    parseDaemonRpcParams("repo.tasks.list", { repo: { repoId: "alpha" }, payload });
  const graph = (payload: Record<string, unknown>) =>
    parseDaemonRpcParams("repo.triadic.relationGraph", { repo: { repoId: "alpha" }, payload });
  return {
    case_13: (() => {
      assert.equal(task({ changedAfterRevision: 0 }).ok, true);
      assert.equal(task({ changedAfterRevision: 42 }).ok, true);
      assert.equal(
        task({
          status: "blocked",
          changedAfterRevision: 42,
          updatedAfter: "2026-08-01T00:00:00.000Z",
          updatedBefore: "2026-08-31T00:00:00.000Z",
          limit: 25,
          cursor: "WyJ0YXNrLTEiXQ",
        }).ok,
        true,
      );
      assert.equal(task({ changedAfterRevision: -1 }).ok, false);
      assert.equal(task({ changedAfterRevision: 1.5 }).ok, false);
      assert.equal(task({ changedAfterRevision: "42" }).ok, false);
      assert.equal(graph({ changedAfterRevision: 42 }).ok, false);
    }) as CaseFn,
  };
}
