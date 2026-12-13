// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionListFilters, TaskProjectionQueries } from "@harness-anything/kernel";
import { assembleTaskCausalContext } from "../src/daemon-host/dispatch-causal-context.ts";

function makeCut(revision = 12) {
  return { status: "ready" as const, watermark: revision, sourceRevision: revision };
}

test("assembleTaskCausalContext passes withRelations: false on standing-policy and passive-trace listDecisions calls with byte-identical output", () => {
  const standingWithRelations = {
    decisionId: "dec_SP_REL",
    state: "in_effect",
    decisionClass: "standing_policy",
    title: "Keep daemon hot paths lean",
    question: "How should read paths stay fast?",
    appliesTo: { modules: ["packages/daemon/src"], productLines: [] },
    chosen: [{ id: "CH1", text: "Skip unused relation hydration on hot read paths." }],
    rejected: [{ id: "RJ1", text: "Always hydrate every relation edge", whyNot: "Causes 3.6s PG lateral joins." }],
    claims: [],
    relations: [
      {
        relation_id: "rel_unused",
        source: "decision/dec_SP_REL",
        target: "task/task_00000000000000000000000001",
        type: "derives",
        direction: "directed",
        strength: "strong",
        origin: "declared",
        rationale: "Unused by causal context assembly",
        state: "active",
      },
    ],
    body: {
      path: "decisions/decision-dec_SP_REL/decision.md",
      blobSha256: "a".repeat(64),
      size: 16,
      mediaType: "text/markdown",
      body: "unused body prose",
      workspaceRevision: 1,
    },
    listReview: { digest: "sha256:deadbeef", readiness: null },
    materializationState: "materialized" as const,
  };
  const { materializationState: _materializationState, ...standingWithoutRelationsBase } = standingWithRelations;
  const standingWithoutRelations = {
    ...standingWithoutRelationsBase,
    relations: [],
    body: null,
    listReview: undefined,
  };

  const run = (respectFlag: boolean) => {
    const recordedFilters: DecisionListFilters[] = [];
    const planBody = "# Plan\n\nUpdate `packages/daemon/src/daemon-host/repo-read-runtime.ts`.\n";
    const projection = {
      readCut: () => makeCut(),
      read: (taskId: string) => ({
        ...makeCut(),
        packagePath: `tasks/${taskId}`,
        snapshot: {
          task: {
            taskId,
            title: "Hot-path perf task",
            status: "active",
            taskClass: "standard",
            metadata: { parentTaskId: null, surfaces: [] },
          },
        },
      }),
      readTaskIndex: () => ({
        ...makeCut(),
        rows: [
          {
            taskId: "task_hot",
            title: "Hot-path perf task",
            status: "active",
            taskClass: "standard",
            parentTaskId: null,
            packagePath: "tasks/task_hot",
          },
        ],
      }),
      readTaskRelationsByTargets: () => ({ ...makeCut(), rows: [] }),
      readTaskRelationsBySources: () => ({ ...makeCut(), rows: [] }),
      readRelationQuery: () => ({ ...makeCut(), rows: [] }),
      readDocuments: () => ({ ...makeCut(), documents: [] }),
      readDocument: () => ({
        ...makeCut(),
        document: {
          body: planBody,
          workspaceRevision: 12,
          blobSha256: "b".repeat(64),
          size: Buffer.byteLength(planBody, "utf8"),
        },
      }),
      readDecisions: () => ({ ...makeCut(), decisions: [] }),
      searchFacts: () => ({ ...makeCut(), facts: [] }),
      listDecisions: (filters: DecisionListFilters) => {
        recordedFilters.push(filters);
        const row = respectFlag && filters.withRelations === false ? standingWithoutRelations : standingWithRelations;
        return { ...makeCut(), decisions: [row] };
      },
    } as unknown as TaskProjectionQueries;

    const block = assembleTaskCausalContext({
      projection,
      taskId: "task_hot",
      gitHistory: {
        readPathHistory: () => ({ availability: "available", stdout: "" }),
      },
    });
    assert.ok(block !== null);
    assert.ok(block.includes("dec_SP_REL"));
    assert.ok(recordedFilters.length >= 2, "expected both standing-policy and passive-trace listDecisions calls");
    for (const filters of recordedFilters) {
      assert.equal(filters.withRelations, false);
      assert.equal(filters.withBody, false);
    }
    return block;
  };

  assert.equal(run(true), run(false));
});
