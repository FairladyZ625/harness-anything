// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync, realpathSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeTaskEventReader, makeTaskProjection, openPersistentWriterEpoch } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
  acceptedWorkDecision,
  registerBootstrappedDaemonRepo,
} from "./repo-settings.fixture.ts";
import { actor, evidence, initRepo } from "./task-surface.fixtures.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { execFileSync, spawn } from "node:child_process";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes, type CompletionNext } from "@harness-anything/kernel";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { startDaemon } from "../src/daemon-host/runtime.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import { initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { createRealizedTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { KeycloakPolicyAdapter } from "@harness-anything/authorization/keycloak";

describe("fact-archive.integration.test.ts", () => {
  const binding = withPolicyGroup({ actor, source: "local" as const }, "contributor");

  interface GraphNode {
    readonly ref: string;
    readonly children: readonly GraphNode[];
  }

  function find(node: GraphNode, ref: string): GraphNode | undefined {
    if (node.ref === ref) return node;
    for (const child of node.children) {
      const hit = find(child, ref);
      if (hit) return hit;
    }
    return undefined;
  }

  test("fact archive retires the managed document, leaves the projection row, and unarchive restores it", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-fact-archive-")),
      factId = "F-0000ARCH",
      factRef = `fact/${factId}`,
      factPath = `facts/${factId}.md`;
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    let projection: ReturnType<typeof makeTaskProjection> | undefined;
    try {
      initRepo(rootDir);
      const canonical = canonicalRoot(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("fact-archive"),
        rootDir: canonical,
        ownerId: "fact-archive-test",
      });
      const reader = makeTaskEventReader({ repoId: workspaceId("fact-archive"), rootDir });
      projection = makeTaskProjection({ rootDir, eventStore: reader });

      const task = await cell.run({ kind: "task-create", taskId: "task_arch", title: "Archive host" }, binding);
      assert.equal(task.outcome, "applied", JSON.stringify(task));
      const fact = await cell.run(
        {
          kind: "fact-record",
          factId,
          statement: "Archive keeps the row and drops the document.",
          evidenceSource: "test:fact-archive",
          confidence: "high",
          memoryClass: "semantic",
        },
        binding,
      );
      assert.equal(fact.outcome, "applied", JSON.stringify(fact));
      await waitForFixturePublication(cell, fact.opId, binding);
      assert.equal(
        existsSync(path.join(canonical, "harness", factPath)),
        true,
        "record must materialize the managed document",
      );

      for (const relation of [
        { sourceRef: "task/task_arch", targetRef: factRef, relationType: "produces" },
        { sourceRef: "task/task_arch", targetRef: factRef, relationType: "evidences" },
      ]) {
        const related = await cell.run(
          { kind: "relation-relate", ...relation, rationale: "Archive fixture edge.", expectedVersion: 0 },
          binding,
        );
        assert.equal(related.outcome, "applied", JSON.stringify(related));
      }

      const heldArchive = await cell.run({ kind: "fact-archive", factId, reason: "still referenced" }, binding);
      assert.equal(heldArchive.outcome, "applied", JSON.stringify(heldArchive));
      await waitForFixturePublication(cell, heldArchive.opId, binding);
      assert.equal(
        projection.readFact(factId).fact?.archived,
        true,
        "holds guard materialization, not lifecycle transitions",
      );
      assert.equal(
        existsSync(path.join(canonical, "harness", factPath)),
        true,
        "active holds keep the document materialized",
      );
      const activeHolds = projection.readRelationQuery({ target: factRef, state: "active" }).rows;
      assert.equal(activeHolds.length, 2);
      for (const [index, relation] of activeHolds.entries()) {
        const retired = await cell.run(
          {
            kind: "relation-unrelate",
            relationId: relation.relationId,
            expectedVersion: relation.workspaceRevision ?? 0,
            reason: "release the Fact materialization hold",
          },
          binding,
        );
        assert.equal(retired.outcome, "applied", JSON.stringify(retired));
        await waitForFixturePublication(cell, retired.opId, binding);
        assert.equal(
          existsSync(path.join(canonical, "harness", factPath)),
          index < activeHolds.length - 1,
          "only releasing the final hold dematerializes the already-terminal Fact",
        );
      }
      const restoredForArchiveCases = await cell.run(
        { kind: "fact-unarchive", factId, reason: "exercise archive validation" },
        binding,
      );
      assert.equal(restoredForArchiveCases.outcome, "applied", JSON.stringify(restoredForArchiveCases));
      await waitForFixturePublication(cell, restoredForArchiveCases.opId, binding);

      // Negative: unknown id and unarchive-before-archive are rejected per item.
      const missing = await cell.run({ kind: "fact-archive", factId: "F-ABCDEFGH", reason: "no such fact" }, binding);
      assert.equal(missing.outcome, "op_rejected", JSON.stringify(missing));
      const premature = await cell.run({ kind: "fact-unarchive", factId, reason: "not archived yet" }, binding);
      assert.equal(premature.outcome, "op_rejected", JSON.stringify(premature));

      // The single-fact form previews exactly like the --ids-file batch: pending, nothing appended,
      // and the managed document survives, so the later real archive stays a first write.
      const previewed = await cell.run(
        { kind: "fact-archive", factId, reason: "closeout bookkeeping", dryRun: true } as never,
        binding,
      );
      assert.equal(previewed.outcome, "pending", JSON.stringify(previewed));
      assert.match(String(previewed.opId), /^preview:/u);
      const previewEvidence = evidence(previewed) as { schema: string; factId: string; eventType: string };
      assert.match(previewEvidence.schema, /fact-write-preview\/v1/u);
      assert.equal(previewEvidence.factId, factId);
      assert.equal(previewEvidence.eventType, "fact_archived");
      assert.equal(
        existsSync(path.join(canonical, "harness", factPath)),
        true,
        "dry run must not retire the managed document",
      );

      const archived = await cell.run({ kind: "fact-archive", factId, reason: "closeout bookkeeping" }, binding);
      assert.equal(archived.outcome, "applied", JSON.stringify(archived));
      await waitForFixturePublication(cell, archived.opId, binding);
      const archiveEvent = reader.readEvent(archived.opId);
      assert.equal(archiveEvent?.type, "fact_archived");
      assert.equal(
        existsSync(path.join(canonical, "harness", factPath)),
        false,
        "archive must retire the managed document",
      );
      const historyRead = projection.readDocumentHistory?.(factPath),
        archivedDocument = historyRead?.document;
      assert.ok(archivedDocument, "the archived body remains available through the object-store projection");
      assert.match(archivedDocument.body, new RegExp(factId, "u"));
      assert.equal(projection.readDocument(factPath).document, null, "active document reads stay worktree-scoped");
      const documentShown = await cell.run({ kind: "doc-show", path: factPath }, binding);
      assert.equal(documentShown.outcome, "applied", JSON.stringify(documentShown));
      assert.equal(
        documentShown.evidence,
        archivedDocument.body,
        "doc show reads the archived object without rematerializing it",
      );

      // The projection row stays canonical and carries the archived flag.
      const shown = await cell.run({ kind: "fact-show", factId }, binding);
      assert.equal(shown.outcome, "applied", JSON.stringify(shown));
      const row = (evidence(shown) as { fact: { factId: string; archived: boolean; state: string } }).fact;
      assert.equal(row.factId, factId);
      assert.equal(row.archived, true);
      assert.equal(row.state, "standing");

      // Re-archiving and reclassifying an archived Fact are rejected.
      for (const rejected of [
        { kind: "fact-archive", factId, reason: "already archived" },
        { kind: "fact-reclassify", factId, domainTypes: ["closeout"], rationale: "archived facts do not reclassify" },
      ] as const) {
        const result = await cell.run(rejected as never, binding);
        assert.equal(result.outcome, "op_rejected", JSON.stringify({ rejected, result }));
      }

      // Rematerialize --all must not resurrect the retired document.
      const rematerialized = await cell.run({ kind: "fact-rematerialize", all: true } as never, binding);
      assert.ok(
        rematerialized.outcome === "applied" || rematerialized.outcome === "no_changes",
        JSON.stringify(rematerialized),
      );
      if (rematerialized.outcome === "applied") await waitForFixturePublication(cell, rematerialized.opId, binding);
      assert.equal(
        existsSync(path.join(canonical, "harness", factPath)),
        false,
        "fact rematerialize --all must skip archived Facts",
      );
      // Explicit rematerialize of an archived Fact rejects.
      const explicit = await cell.run({ kind: "fact-rematerialize", factId } as never, binding);
      assert.equal(explicit.outcome, "op_rejected", JSON.stringify(explicit));
      assert.equal(existsSync(path.join(canonical, "harness", factPath)), false);

      // Projection rebuild replays the retirement; the document stays absent.
      projection.close();
      const rebuilt = await cell.run({ kind: "projection-rebuild" }, withPolicyGroup(binding, "admin"));
      assert.equal(rebuilt.outcome, "applied", JSON.stringify(rebuilt));
      assert.equal(projection.readDocument(factPath).document, null, "rebuild must keep the retired document absent");
      assert.equal(projection.readFact(factId).fact?.archived, true, "rebuild must keep the archived flag");

      // The retired edges no longer pull the archived Fact into this task's required read-set.
      const readSet = (await cell.run({ kind: "task-read-set", taskId: "task_arch" }, binding)) as unknown as Record<
        string,
        unknown
      >;
      assert.equal(readSet.outcome, "applied", JSON.stringify(readSet));
      const readSetPayload = evidence(readSet) as {
        entries: readonly { entityRef: string; freshness: string }[];
        blocked: boolean;
        blockedReasons?: readonly { code: string }[];
      };
      const factEntry = readSetPayload.entries.find((entry) => entry.entityRef === factRef);
      assert.equal(factEntry, undefined);
      assert.equal(
        (readSetPayload.blockedReasons ?? []).some((reason) => reason.code === "required_target_orphaned"),
        false,
        JSON.stringify(readSetPayload.blockedReasons),
      );
      const relationRead = projection.readRelationQuery({ target: factRef, state: "active" });
      assert.equal(relationRead.rows.length, 0);

      // Graph hides the archived Fact by default; --include-archived restores it.
      const graphDefault = await cell.run({ kind: "graph", ref: "task_arch" }, binding);
      assert.equal(graphDefault.outcome, "applied", JSON.stringify(graphDefault));
      assert.equal(
        find((evidence(graphDefault) as { root: GraphNode }).root, factRef),
        undefined,
        "default graph must not render archived Facts",
      );
      const graphIncluded = await cell.run({ kind: "graph", ref: "task_arch", includeArchived: true }, binding);
      assert.equal(graphIncluded.outcome, "applied", JSON.stringify(graphIncluded));
      assert.ok(
        find((evidence(graphIncluded) as { root: GraphNode }).root, factRef),
        "--include-archived must render the archived Fact",
      );

      // The GUI facts facet keeps serving the row with the archived flag: the default
      // hide lives in the renderer (dec_62CAE6CA GUI alignment), the read surface stays honest.
      const factsFacet = (await cell.read("repo.triadic.relationGraph", { facet: "facts" })) as {
        readonly facts: readonly { readonly anchor: string; readonly archived?: boolean }[];
      };
      assert.equal(
        factsFacet.facts.find((row) => row.anchor === factRef)?.archived,
        true,
        "facts facet must flag the archived Fact so the GUI default filter can hide it",
      );

      // Unarchive restores document and visibility.
      const unarchived = await cell.run({ kind: "fact-unarchive", factId, reason: "still load-bearing" }, binding);
      assert.equal(unarchived.outcome, "applied", JSON.stringify(unarchived));
      await waitForFixturePublication(cell, unarchived.opId, binding);
      assert.equal(reader.readEvent(unarchived.opId)?.type, "fact_unarchived");
      assert.equal(
        existsSync(path.join(canonical, "harness", factPath)),
        true,
        "unarchive must restore the managed document",
      );
      assert.equal(projection.readFact(factId).fact?.archived, false);
      for (const relation of ["produces", "evidences"] as const) {
        const retiredRelation = projection
          .readRelationQuery({ target: factRef, state: "retired" })
          .rows.find((row) => row.relationType === relation);
        const related = await cell.run(
          {
            kind: "relation-relate",
            sourceRef: "task/task_arch",
            targetRef: factRef,
            relationType: relation,
            rationale: "Restored Fact evidence.",
            expectedVersion: retiredRelation?.workspaceRevision ?? 0,
          },
          binding,
        );
        assert.equal(related.outcome, "applied", JSON.stringify(related));
      }
      const graphAfter = await cell.run({ kind: "graph", ref: "task_arch" }, binding);
      assert.ok(find((evidence(graphAfter) as { root: GraphNode }).root, factRef));

      // Batch: --ids-file archives each listed Fact with its own event.
      const batchIds = ["F-0000BAT1", "F-0000BAT2"];
      for (const batchId of batchIds) {
        const recorded = await cell.run(
          {
            kind: "fact-record",
            factId: batchId,
            statement: `Batch fact ${batchId}.`,
            evidenceSource: "test:fact-archive",
            confidence: "medium",
            memoryClass: "episodic",
          },
          binding,
        );
        assert.equal(recorded.outcome, "applied", JSON.stringify(recorded));
      }
      writeFileSync(path.join(canonical, "archive-ids.txt"), `${batchIds.join("\n")}\n`, "utf8");
      const headBefore = reader.readHead()?.revision ?? 0,
        batch = await cell.run({ kind: "fact-archive", idsFile: "archive-ids.txt", reason: "bulk closeout" }, binding);
      assert.equal(batch.outcome, "applied", JSON.stringify(batch));
      assert.equal(reader.readHead()!.revision, headBefore + batchIds.length, "each Fact gets its own event");
      const report = JSON.parse(String(batch.evidence)) as { factIds: string[]; results: { factId: string }[] };
      assert.deepEqual(report.factIds, batchIds);
      assert.equal(report.results.length, batchIds.length);
      for (const batchId of batchIds) assert.equal(projection.readFact(batchId).fact?.archived, true);
    } finally {
      projection?.close();
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/fde-vertical-rpc.integration.test.ts
describe("fde-vertical-rpc.integration.test.ts", () => {
  function initGitRepo(rootDir: string): void {
    execFileSync("git", ["-C", rootDir, "init", "-q"]);
    execFileSync("git", ["-C", rootDir, "config", "user.name", "FDE RPC Test"]);
    execFileSync("git", ["-C", rootDir, "config", "user.email", "fde-rpc@example.invalid"]);
    execFileSync("git", ["-C", rootDir, "commit", "--allow-empty", "-qm", "base"]);
  }

  test("RepoCell executes vertical-init, preset-init, and zero-ledger-write vertical-simulate end-to-end", async () => {
    const rawDir = mkdtempSync(path.join(tmpdir(), "ha-fde-rpc-"));
    const rootDir = realpathSync(rawDir);
    initGitRepo(rootDir);
    const epoch = openPersistentWriterEpoch({ stateRoot: path.join(rootDir, ".harness", "state") });
    const binding = withPolicyGroup(
      {
        actor: { principal: { personId: "person_owner" }, executor: null },
        source: "local" as const,
      },
      "admin",
    );
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      cell = await openRepoCell({
        repoId: workspaceId("fde-rpc-repo"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "fde-rpc-daemon",
        writerEpoch: epoch,
      });
      const revisionBefore = cell.status().ledgerRevision ?? 0;

      const initReceipt = await cell.run(
        { kind: "vertical-init", verticalId: "procurement/review", title: "Procurement Review" },
        binding,
      );
      assert.equal(initReceipt.outcome, "applied", JSON.stringify(initReceipt));
      const initReport = JSON.parse(String(initReceipt.evidence)) as {
        schema: string;
        verticalId: string;
        defaultPresetId: string;
        workPresetId: string;
      };
      assert.equal(initReport.schema, "vertical-scaffold-report/v1");
      assert.equal(initReport.verticalId, "procurement/review");
      assert.equal(initReport.workPresetId, "work-root");

      const presetReceipt = await cell.run(
        { kind: "preset-init", presetId: "vendor-check", verticalId: "procurement/review" },
        binding,
      );
      assert.equal(presetReceipt.outcome, "applied", JSON.stringify(presetReceipt));
      const presetReport = JSON.parse(String(presetReceipt.evidence)) as {
        schema: string;
        presetId: string;
        bundledInLocalVertical: boolean;
      };
      assert.equal(presetReport.schema, "preset-scaffold-report/v1");
      assert.equal(presetReport.presetId, "vendor-check");
      assert.equal(presetReport.bundledInLocalVertical, true);

      const simulateReceipt = await cell.run(
        {
          kind: "vertical-simulate",
          verticalSource: "procurement/review",
          presetId: "vendor-check",
          locale: "en-US",
        },
        binding,
      );
      assert.equal(simulateReceipt.outcome, "applied", JSON.stringify(simulateReceipt));
      const simReport = JSON.parse(String(simulateReceipt.evidence)) as {
        schema: string;
        ok: boolean;
        zeroLedgerWrites: boolean;
        gates: Array<{
          gateId: string;
          ok: boolean;
          positive: { result: string };
          negative: { result: string; blockerCode: string | null };
        }>;
      };
      assert.equal(simReport.schema, "vertical-simulate-report/v1");
      assert.equal(simReport.ok, true, JSON.stringify(simReport, null, 2));
      assert.equal(simReport.zeroLedgerWrites, true);
      assert.equal(simReport.gates[0]?.gateId, "vendor-check-contract");
      assert.equal(simReport.gates[0]?.positive.result, "pass");
      assert.equal(simReport.gates[0]?.negative.result, "fail");
      assert.equal(simReport.gates[0]?.negative.blockerCode, "gate_witness_missing");

      // Zero ledger events appended by scaffold or simulate.
      const revisionAfter = cell.status().ledgerRevision ?? 0;
      assert.equal(revisionAfter, revisionBefore);
    } finally {
      await cell?.close();
      epoch.close();
      removeTempRepository(rootDir);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/graph-view.integration.test.ts
describe("graph-view.integration.test.ts", () => {
  const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");

  interface GraphNode {
    readonly ref: string;
    readonly kind: string;
    readonly cycle: boolean;
    readonly repeated: boolean;
    readonly truncated: boolean;
    readonly viaEdge: {
      readonly relationType: string;
      readonly traversal: string;
      readonly sourceRef: string | null;
      readonly targetRef: string | null;
    } | null;
    readonly children: readonly GraphNode[];
  }

  function find(node: GraphNode, ref: string): GraphNode | undefined {
    if (node.ref === ref) return node;
    for (const child of node.children) {
      const hit = find(child, ref);
      if (hit) return hit;
    }
    return undefined;
  }

  test("ha graph serves the task→decision→fact causal tree through the repo read path", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-graph-view-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("graph-view"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "graph-view-test",
      });
      const decisionRef = await acceptedWorkDecision(cell, binding, "graph-view");
      for (const spec of [
        { taskId: "task_root", title: "Root work", taskClass: "work", decisionRef },
        { taskId: "task_leaf", title: "Leaf work", parentTaskId: "task_root" },
      ]) {
        const created = await cell.run({ kind: "task-create", ...spec }, binding);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
      }
      const proposed = await cell.run(
          {
            kind: "decision-propose",
            jsonInput: JSON.stringify({
              title: "Graph root decision",
              question: "Does the graph read serve the causal tree?",
              riskTier: "low",
              urgency: "low",
              vertical: "software/coding",
              preset: "standard-task",
              decisionClass: "ordinary",
              appliesTo: { modules: ["daemon"], productLines: [] },
              chosen: [{ id: "CH1", text: "Serve the tree" }],
              rejected: [{ id: "RJ1", text: "Hide it", whyNot: "Reviewers need the topology" }],
              claims: [{ id: "C1", text: "The tree serves evidence.", loadBearing: true }],
              fulfillments: [],
            }),
            body: "# Graph root decision\n\nOne decision deriving the leaf task.\n",
          },
          binding,
        ),
        decisionId = String(evidence(proposed).decisionId);
      assert.equal(proposed.outcome, "applied", JSON.stringify(proposed));
      await waitForFixturePublication(cell, proposed.opId, binding);
      const fact = await cell.run(
        {
          kind: "fact-record",
          factId: "F-0000ABCD",
          statement: "The neighborhood read returns converged edges.",
          evidenceSource: "test:graph-view",
          confidence: "high",
          memoryClass: "semantic",
        },
        binding,
      );
      assert.equal(fact.outcome, "applied", JSON.stringify(fact));
      await waitForFixturePublication(cell, fact.opId, binding);
      for (const relation of [
        { sourceRef: `decision/${decisionId}/CH1`, targetRef: "task/task_leaf", relationType: "derives" },
        { sourceRef: `decision/${decisionId}/C1`, targetRef: "fact/F-0000ABCD", relationType: "evidenced-by" },
      ]) {
        const related = await cell.run(
          { kind: "relation-relate", ...relation, rationale: "Fixture edge.", expectedVersion: 0 },
          binding,
        );
        assert.equal(related.outcome, "applied", JSON.stringify(related));
        await waitForFixturePublication(cell, related.opId, binding);
      }

      const fromTask = await cell.run({ kind: "graph", ref: "task_leaf" }, binding);
      assert.equal(fromTask.outcome, "applied", JSON.stringify(fromTask));
      const payload = evidence(fromTask) as {
        schema: string;
        root: GraphNode;
        query: Record<string, unknown>;
        stats: { truncated: number };
      };
      assert.equal(payload.schema, "causal-graph/v1");
      assert.equal(payload.query.resolvedRef, "task/task_leaf");
      assert.equal(typeof payload.watermark === "number" || typeof payload.root === "object", true);
      const anchor = find(payload.root, `decision/${decisionId}/CH1`),
        parent = find(payload.root, "task/task_root"),
        decision = find(payload.root, `decision/${decisionId}`);
      assert.equal(anchor?.viaEdge?.traversal, "upstream");
      assert.equal(anchor?.viaEdge?.sourceRef, `decision/${decisionId}/CH1`);
      assert.equal(anchor?.viaEdge?.targetRef, "task/task_leaf");
      assert.equal(parent?.viaEdge?.relationType, "child");
      // The owning decision renders between sibling anchors as a structural "anchor" edge.
      assert.equal(decision?.viaEdge?.relationType, "anchor");
      assert.equal(decision?.viaEdge?.traversal, "upstream");
      assert.ok(
        find(payload.root, "fact/F-0000ABCD"),
        "default task graph must reach evidence on the decision claim, not only its chosen anchor",
      );

      const fromDecision = await cell.run({ kind: "graph", ref: decisionId, depth: 2 }, binding);
      assert.equal(fromDecision.outcome, "applied", JSON.stringify(fromDecision));
      const decisionPayload = evidence(fromDecision) as { root: GraphNode };
      const claim = find(decisionPayload.root, `decision/${decisionId}/C1`);
      assert.equal(claim !== undefined, true);
      assert.equal(find(decisionPayload.root, "fact/F-0000ABCD")?.ref, "fact/F-0000ABCD");
      assert.equal(find(decisionPayload.root, "task/task_leaf")?.ref, "task/task_leaf");

      const fromFact = await cell.run({ kind: "graph", ref: "F-0000ABCD" }, binding);
      assert.equal(fromFact.outcome, "applied", JSON.stringify(fromFact));
      const factPayload = evidence(fromFact) as { root: GraphNode },
        factClaim = find(factPayload.root, `decision/${decisionId}/C1`);
      assert.equal(factClaim?.viaEdge?.traversal, "upstream");
      assert.equal(factClaim?.viaEdge?.sourceRef, `decision/${decisionId}/C1`);
      assert.ok(
        find(factPayload.root, `decision/${decisionId}/CH1`),
        "fact root must reach the sibling chosen anchor through the owning decision",
      );
      assert.ok(find(factPayload.root, "task/task_leaf"), "fact root must reach the derived task");

      const unknown = await cell.run({ kind: "graph", ref: "task_does_not_exist" }, binding);
      assert.equal(unknown.outcome, "op_rejected");
      assert.equal(unknown.code, "graph_root_unknown", JSON.stringify(unknown));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/human-attention-read.integration.test.ts
describe("human-attention-read.integration.test.ts", () => {
  test(
    "attention people returns a stable JSON read through the real CLI and daemon",
    { timeout: 120_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-human-attention-")),
        root = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        personId = "attention-reader",
        repoId = "human-attention",
        daemonId = "human-attention-test",
        realm = await serveKeycloak();
      let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
      try {
        initIngressRepo(root, process.getuid?.() ?? 0);
        realm.bind(userRoot);
        realm.keycloak.account(personId);
        realm.keycloak.permit(personId, repoId, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"));
        signInAt(userRoot, personId);
        registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
        daemon = await startDaemon({ userRoot, daemonId, runtimeDiscover: () => [], buildSupersessionEnabled: false });
        const cliEnv = {
          ...process.env,
          HARNESS_DAEMON_USER_ROOT: userRoot,
          HARNESS_DAEMON_ID: daemonId,
          HARNESS_DAEMON_ENDPOINT: localUserDaemonEndpoint(userRoot, daemonId),
        };
        delete cliEnv.HARNESS_DAEMON_RELAY;

        const response = await spawnAttentionCli(
          ["--root", root, "--json", "attention", "people", "--person", personId],
          cliEnv,
        );
        assert.equal(response.status, 0, `${response.stderr}${response.stdout}`);
        const receipt = JSON.parse(response.stdout) as { readonly outcome: string; readonly evidence: string },
          result = JSON.parse(receipt.evidence) as {
            readonly schema: string;
            readonly people: readonly {
              readonly personId: string;
              readonly backlog: Readonly<Record<string, number>>;
              readonly windows: readonly { readonly days: number }[];
            }[];
          };
        assert.equal(receipt.outcome, "applied");
        assert.equal(result.schema, "human-attention/v1");
        assert.equal(result.people[0]?.personId, personId);
        assert.deepEqual(result.people[0]?.backlog, { awaits: 0, peerRequest: 0, adjudicationReview: 0, inbox: 0 });
        assert.deepEqual(
          result.people[0]?.windows.map(({ days }) => days),
          [7, 30],
        );
        assert.equal(result.people[0]?.windows.length, 2);
        console.log(`human-attention sample ${JSON.stringify(result)}`);
      } finally {
        if (daemon && "stop" in daemon) await daemon.stop();
        await realm.close();
        removeTempRepository(parent);
      }
    },
  );

  function spawnAttentionCli(
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
    return new Promise((resolve, reject) => {
      const cli = path.resolve("packages/cli/src/index.ts"),
        child = spawn(process.execPath, [cli, ...args], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
          signal: AbortSignal.timeout(60_000),
        });
      let stdout = "",
        stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.once("error", reject);
      child.once("close", (status) => {
        resolve({ status, stdout, stderr });
      });
    });
  }
});

// Consolidated verbatim from packages/daemon/test/milestone-lineage.integration.test.ts
describe("milestone-lineage.integration.test.ts", () => {
  const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "codex" } } as const;
  const reviewerBinding = withPolicyGroup(
    {
      actor: { principal: { personId: "person-reviewer" }, executor: { kind: "agent" as const, id: "arbiter" } },
      source: "local" as const,
    },
    "maintainer",
  );

  function git(rootDir: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", rootDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }
  function initRepo(rootDir: string): void {
    git(rootDir, "init", "--quiet");
    git(rootDir, "config", "user.name", "Work Lineage Test");
    git(rootDir, "config", "user.email", "work-lineage@example.invalid");
    git(rootDir, "config", "gc.auto", "0");
    writeFileSync(path.join(rootDir, "README.md"), "# Fixture\n");
    git(rootDir, "add", "README.md");
    git(rootDir, "commit", "--quiet", "-m", "fixture base");
  }

  /** Walks a task to in_review with the approved Review, owner consent, and every completion gate satisfied. */
  async function reachGreenInReview(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    rootDir: string,
    taskId: string,
    executionId: string,
    title: string,
    taskClass: "work" | "standard" = "standard",
  ): Promise<void> {
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    const decisionRef = taskClass === "work" ? await acceptedWorkDecision(cell, binding, taskId) : undefined;
    await createRealizedTaskPlanFixture(
      rootDir,
      async () => {
        const created = await cell.run(
          {
            kind: "task-create",
            taskId,
            title,
            presetId: "docs-task",
            ...(taskClass === "work" ? { taskClass } : {}),
            ...(decisionRef === undefined ? {} : { decisionRef }),
          },
          binding,
        );
        await waitForFixturePublication(cell, created.opId, binding);
        return created;
      },
      (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      title,
    );
    await cell.run(
      {
        kind: "fact-record",
        taskId,
        statement: `${title} has completion evidence.`,
        evidenceSource: "test:work-lineage",
        confidence: "high",
        memoryClass: "episodic",
        memoryTags: [],
      },
      binding,
    );
    await cell.run({ kind: "task-start", taskId, executionId }, binding);
    const packagePath = `tasks/${taskId}-${title
        .toLocaleLowerCase("en-US")
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-|-$/gu, "")}`,
      closeoutPath = `${packagePath}/closeout.md`;
    const artifactPath = `${packagePath}/artifacts/verification.md`;
    mkdirSync(path.dirname(path.join(rootDir, "harness", artifactPath)), { recursive: true });
    writeFileSync(path.join(rootDir, "harness", artifactPath), "Verified fixture delivery.\n");
    const artifactSync = await cell.run({ kind: "doc-submit", paths: [artifactPath] }, binding);
    assert.equal(artifactSync.outcome, "applied", JSON.stringify(artifactSync));
    await waitForFixturePublication(cell, artifactSync.opId, binding);
    writeFileSync(
      path.join(rootDir, "harness", closeoutPath),
      `# Closeout\n\n## Summary\n\nDelivered artifact:${artifactPath}@${artifactSync.revision}\n\n` +
        "## Verification\n\nVerified.\n\n## Residual Risk\n\nNone.\n\n" +
        "## Same Mechanism Elsewhere\n\nNot applicable to this fixture.\n",
    );
    assert.equal((await cell.run({ kind: "doc-submit", paths: [closeoutPath] }, binding)).outcome, "applied");
    const submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    writeFileSync(
      path.join(rootDir, "review.json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Approved.",
        evidenceChecked: ["verified"],
        findings: [],
        resolutions: [],
      }),
    );
    const lineageReportDir = path.join(rootDir, "harness", packagePath, "artifacts", "reports");
    mkdirSync(lineageReportDir, { recursive: true });
    writeFileSync(path.join(lineageReportDir, "lineage.md"), "# Review lineage\n\nPhysical review findings.\n");
    const reviewed = (await cell.run(
      { kind: "task-review-execution", taskId, executionId, reviewId: "review-lineage", fromFile: "review.json" },
      reviewerBinding,
    )) as unknown as Record<string, unknown>;
    assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed));
    await cell.run(
      {
        kind: "task-review-consent",
        taskId,
        executionId,
        reviewId: "review-lineage",
      },
      binding,
    );
  }

  test("an orphan work task stops at completion until the prescribed decision relate edge exists, then completes", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-work-lineage-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const taskId = "task_m_line",
      executionId = "exe_m_line",
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("work-lineage"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "work-lineage",
      });
      await reachGreenInReview(cell, rootDir, taskId, executionId, "Work Lineage", "work");
      const reconciled = (await cell.run({ kind: "task-complete", taskId, executionId }, binding)) as unknown as Record<
        string,
        unknown
      >;
      // RED before the rule: this facade call used to land task_completed. After it, the orphan stops with the named edge and the exact command.
      assert.deepEqual(
        { outcome: reconciled.outcome, code: reconciled.code, stoppedAt: reconciled.stoppedAt },
        { outcome: "op_rejected", code: "decision_lineage_missing", stoppedAt: "decision_lineage_missing" },
        JSON.stringify(reconciled),
      );
      const next = reconciled.next as readonly CompletionNext[];
      assert.equal(next.length, 1);
      assert.deepEqual(next[0], {
        action: `Identify the authorizing Decision claim in harness/tasks/${taskId}-work-lineage/closeout.md Summary.`,
        reason: "A work task completes only with an active decision derives edge; no active edge names this task.",
        authority: "person-owner",
        readCut: { revision: next[0]!.readCut.revision, iteration: 0, executionId },
      });
      assert.ok(Number.isInteger(next[0]!.readCut.revision) && next[0]!.readCut.revision > 0);
      assert.equal(
        makeTaskEventReader({ repoId: "work-lineage", rootDir })
          .read()
          .events.some((event) => event.type === "task_completed"),
        false,
        "no completion event may exist while the task is an orphan",
      );
      // Resolve the named authorizing claim, then establish its canonical derives edge.
      const proposed = await cell.run(
        {
          kind: "decision-propose",
          body: "# Milestone lineage\n\n## 背景\n\nWork needs traceable lineage.\n\n## 权衡\n\nCompare durable lineage with implicit grouping.\n\n## 结论\n\nRetain milestone lineage.\n",
          jsonInput: JSON.stringify({
            title: "Authorise the lineage work",
            question: "Does this work proceed?",
            riskTier: "medium",
            urgency: "medium",
            vertical: "default",
            preset: "default",
            decisionClass: "ordinary",
            appliesTo: { modules: ["daemon"], productLines: [] },
            chosen: [{ id: "CH1", text: "Proceed under the work lineage rule" }],
            rejected: [{ id: "RJ1", text: "Skip the edge", whyNot: "The lineage rule requires it" }],
            claims: [],
            fulfillments: [],
          }),
        },
        binding,
      );
      const decisionId = (JSON.parse(String(proposed.evidence)) as { decisionId: string }).decisionId;
      const related = await cell.run(
        {
          kind: "relation-relate",
          sourceRef: `decision/${decisionId}/CH1`,
          relationType: "derives",
          targetRef: `task/${taskId}`,
          rationale: "This decision authorises the work task.",
          expectedVersion: 0,
        },
        binding,
      );
      assert.equal(related.outcome, "applied", JSON.stringify(related));
      // With the edge in place the same completion command applies; the with-edge negative control.
      const completed = (await cell.run({ kind: "task-complete", taskId, executionId }, binding)) as unknown as Record<
        string,
        unknown
      >;
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));
      const store = makeTaskEventReader({ repoId: "work-lineage", rootDir }),
        completedEvent = store.read().events.find((event) => event.type === "task_completed");
      assert.notEqual(completedEvent, undefined);
      const shown = (await cell.run({ kind: "task-show", taskId }, binding)) as unknown as Record<string, unknown>;
      assert.match(String(shown.evidence), /"status":"done"/u, String(shown.evidence));
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  test("a standard task still completes with no decision relations at all", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-standard-lineage-"));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    const taskId = "task_s_line",
      executionId = "exe_s_line",
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId: workspaceId("standard-lineage"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "standard-lineage",
      });
      await reachGreenInReview(cell, rootDir, taskId, executionId, "Standard Lineage");
      const completed = (await cell.run({ kind: "task-complete", taskId, executionId }, binding)) as unknown as Record<
        string,
        unknown
      >;
      assert.equal(completed.outcome, "applied", JSON.stringify(completed));
      assert.equal(
        makeTaskEventReader({ repoId: "standard-lineage", rootDir })
          .read()
          .events.some((event) => event.type === "task_completed"),
        true,
      );
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/people-actions.integration.test.ts
describe("people-actions.integration.test.ts", () => {
  test("people.yaml and retired People mutations have no repository authority", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-retired-people-actions-")),
      repoId = workspaceId("retired-people-actions"),
      realm = await serveKeycloak(),
      binding = {
        actor,
        source: "local" as const,
        identityAuthorization: {
          session: {
            personId: actor.principal.personId,
            accessToken: realm.keycloak.account(actor.principal.personId),
            url: realm.url,
            realm: "harness",
            clientId: "harness-center",
          },
        },
      };
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "retired-people-actions",
      now: () => "2026-10-02T00:00:00.000Z",
    });
    t.after(async () => {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    });
    realm.keycloak.permit(actor.principal.personId, "retired-people-actions", ["task-create"]);
    const permitted = await cell.run(
      { kind: "task-create", taskId: "task-permitted", title: "Keycloak grant" },
      binding,
    );
    assert.equal(permitted.outcome, "applied", JSON.stringify(permitted));
    const revisionAfterGrant = cell.status().ledgerRevision;

    writeFileSync(
      path.join(rootDir, "harness", "people.yaml"),
      JSON.stringify({
        schema: "harness-people/v1",
        people: [{ personId: actor.principal.personId, roles: ["owner"] }],
      }),
    );
    realm.keycloak.revoke(actor.principal.personId, "retired-people-actions", ["task-create"]);
    const denied = await cell.run(
      { kind: "task-create", taskId: "task-roster-grant", title: "Must be denied" },
      binding,
    );
    assert.equal(denied.outcome, "op_rejected", JSON.stringify(denied));
    assert.equal(denied.code, "authorization_denied");
    await assert.rejects(cell.run({ kind: "people-add", personId: "person_other" }, binding));
    assert.equal(cell.status().ledgerRevision, revisionAfterGrant);
  });
});

// Consolidated verbatim from packages/daemon/test/person-action.integration.test.ts
describe("person-action.integration.test.ts", () => {
  test("Person explanations resolve Keycloak identity and evaluate online permission", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-person-action-keycloak-")),
      repoId = workspaceId("person-action-keycloak"),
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
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId,
      rootDir: canonicalRoot(rootDir),
      ownerId: "person-action-keycloak",
      now: () => "2026-10-02T00:00:00.000Z",
    });
    t.after(async () => {
      await cell.close();
      await realm.close();
      removeTempRepository(rootDir);
    });
    const personRef = `person/${actor.principal.personId}`;
    realm.keycloak.permit(actor.principal.personId, `person-action-keycloak:${personRef}`, ["people-delegate"]);
    const object = await cell.read(
        "repo.entity.actions.explain",
        { schema: "entity-action-explain-request/v1", mode: "object", entityKind: null, refs: [personRef] },
        binding,
      ),
      delegate = object.subjects[0]?.actions.find(({ action }) => action.id === "delegate");
    assert.equal(object.mode, "object");
    assert.equal(delegate?.authorizationDecision?.policyRef, "keycloak-policy@1");
    assert.equal(delegate?.authorizationDecision?.outcome, "allowed");
    const missing = await cell.read(
      "repo.entity.actions.explain",
      { schema: "entity-action-explain-request/v1", mode: "object", entityKind: null, refs: ["person/person_missing"] },
      binding,
    );
    assert.equal(missing.subjects[0]?.failure?.code, "entity_not_found");
  });
});
