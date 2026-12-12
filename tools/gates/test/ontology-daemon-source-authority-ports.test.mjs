// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { auditWithBaseline, baselineAuthorizationInputs } from "./authorization-baseline.mjs";
import { buildFlowGraph } from "../authorization-flow-graph.mjs";
import { sourceWitnesses, technicalPortEvidence } from "../authorization-source-proof.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const inputs = await baselineAuthorizationInputs();

// dec_7E44897ECDCAEF2B92EC66A260/CH1: local maintenance ports prove their actual
// implementation declaration; they cannot borrow a different port or a canonical business owner.
test("local maintenance sources require exact technical ports and cannot claim a canonical owner", () => {
  const local = inputs.constants.actionDeclarations.find((action) => action.kind === "daemon-local-state");
  const run = (action, binding) =>
    auditWithBaseline(
      repoRoot,
      {
        ...inputs,
        constants: {
          ...inputs.constants,
          actionDeclarations: inputs.constants.actionDeclarations.map((row) =>
            row.kind === action.kind ? { ...action, ontology: { ...action.ontology, sources: [binding] } } : row,
          ),
        },
      },
      { only: [action.kind] },
    );
  const canonical = inputs.constants.actionDeclarations.find((action) => action.kind === "task-transition");
  for (const symbol of ["decision-annotations.ts#openDecisionAnnotationStore.export:"]) {
    const source = local.ontology.sources.find((row) => row.candidateId.includes(symbol));
    assert.ok(source, symbol);
    assert.equal(source.role, "technical-port");
    assert.equal(run(local, source).sourceRows[0].ok, true, symbol);
    const wrongPort = source.port.endsWith(".enqueue")
      ? source.port.replace(".enqueue", ".write")
      : "packages/daemon/src/daemon-host/runtime-spawner.ts#makeRuntimeSpawner.spawn";
    assert.equal(run(local, { ...source, port: wrongPort }).sourceRows[0].ok, false, symbol);
    assert.equal(run(canonical, { ...source, route: canonical.kind }).sourceRows[0].ok, false, symbol);
  }
});

// The app append is a guarded storage port, not a protocol owner. Runtime ingress owns the
// durable action; local credential lookup cannot be borrowed as authority for either write.
test("local credential lookup and runtime append remain typed ports, not action authority", () => {
  const kinds = ["runtime-run", "daemon-local-state"],
    runtimeAppendSource = inputs.constants.actionDeclarations
      .find((action) => action.kind === "daemon-local-state")
      .ontology.sources.find((source) =>
        source.candidateId.includes("entity-action-runtime-session.ts#commitRuntimeSessionBundle.appended:"),
      ),
    lookupSource = inputs.constants.actionDeclarations
      .find((action) => action.kind === "daemon-local-state")
      .ontology.sources.find((source) =>
        source.candidateId.includes("agent-runtime-credential-port.ts#credentialPort.resolve:"),
      );
  assert.equal(runtimeAppendSource.route, "daemon-local-state");
  assert.equal(runtimeAppendSource.role, "technical-port");
  assert.equal(runtimeAppendSource.port, "packages/kernel/src/ports/task-event-store.ts#CanonicalEventStore.append");
  assert.equal(lookupSource.role, "technical-port");
  const scopedInputs = {
    ...inputs,
    constants: {
      ...inputs.constants,
      actionDeclarations: inputs.constants.actionDeclarations.map((action) =>
        action.kind === "daemon-local-state"
          ? {
              ...action,
              ontology: {
                ...action.ontology,
                sources: action.ontology.sources.filter(
                  (source) =>
                    source.candidateId === runtimeAppendSource.candidateId ||
                    source.candidateId === lookupSource.candidateId,
                ),
              },
            }
          : action,
      ),
    },
  };
  const accepted = auditWithBaseline(repoRoot, scopedInputs, { only: kinds });
  assert.deepEqual(accepted.findings, []);
  assert.equal(accepted.rows.find((row) => row.id === "runtime-run")?.ok, true);
  assert.equal(accepted.sourceRows.find((row) => row.id === runtimeAppendSource.candidateId)?.ok, true);
  assert.equal(accepted.sourceRows.find((row) => row.id === lookupSource.candidateId)?.authority, "technical-port");
  // A lookup certificate must not transfer to a different physical call, even when
  // both source identities are registered and the real runtime owner is authorized.
  const borrowed = auditWithBaseline(
    repoRoot,
    {
      ...scopedInputs,
      constants: {
        ...scopedInputs.constants,
        actionDeclarations: scopedInputs.constants.actionDeclarations.map((action) =>
          action.kind === "daemon-local-state"
            ? {
                ...action,
                ontology: {
                  ...action.ontology,
                  sources: [lookupSource, { ...lookupSource, candidateId: runtimeAppendSource.candidateId }],
                },
              }
            : action,
        ),
      },
    },
    { only: ["daemon-local-state"] },
  );
  assert.equal(borrowed.sourceRows.find((row) => row.id === runtimeAppendSource.candidateId)?.ok, false);
  assert.equal(borrowed.sourceRows.find((row) => row.id === lookupSource.candidateId)?.ok, true);
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1: exact source ownership belongs beside real authority controls.
test("daemon source declarations preserve actual driver and business owners", () => {
  const sourceById = new Map(
    inputs.constants.actionDeclarations.flatMap(({ kind, ontology }) =>
      (ontology?.sources ?? []).map((source) => [source.candidateId, { kind, ...source }]),
    ),
  );
  for (const [candidateId, kind, route, role, port] of [
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/task-review-dispatch.ts#dispatchDecisionReview.spawned:5ebd47e4ea03bc9beb63e82ad5fd4a5e",
      "decision-dispatch-review",
      "decision-dispatch-review",
      "effect",
    ],
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/schedule-scheduler.ts#makeScheduleScheduler.tick:03f7df144e0da4b8d8de43d116dd75a0",
      "daemon-local-state",
      "daemon-local-state",
      "technical-port",
      "packages/daemon/src/daemon-host/schedule-scheduler.ts#ScheduleTarget.execute",
    ],
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/schedule-scheduler.ts#makeScheduleScheduler.targetFor.execute:fedd751c9cee14e8e02fbafe0cb48ac1",
      "daemon-local-state",
      "daemon-local-state",
      "technical-port",
      "packages/daemon/src/daemon-host/repo-cell-types.ts#RepoCell.run",
    ],
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/decision-point-executor.ts#openDecisionPointExecutor.settle.apply:79a44954c303732a0c96fdbd6afe2c74",
      "daemon-local-state",
      "daemon-local-state",
      "technical-port",
      "packages/daemon/src/daemon-host/decision-point-executor.ts#openDecisionPointExecutor.settle",
    ],
    [
      "action:packages/application:packages/application/src/commands/fact-archive-document.ts#archiveAllFacts:f62e63de0d5257051d2b5b71ac126b0d",
      "fact-archive",
      "fact-archive",
      "effect",
    ],
    [
      "action:packages/application:packages/application/src/commands/entity-action-catalog-executor.ts#makeEntityActionCatalogExecutor.repinAll:f62e63de0d5257051d2b5b71ac126b0d",
      "decision-repin",
      "decision-repin",
      "effect",
    ],
    [
      "action:packages/application:packages/application/src/commands/task-witness-action.ts#runTaskWitnessAction.appended:45d7f1624d843b4db4ce2ba40a15919d",
      "task-witness-rerun",
      "task-witness-rerun",
      "effect",
    ],
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/task-return-dispatch.ts#cancelSubmittingWorker:7e5c4e3cbedb7ebe77094b9412b7f1fc",
      "daemon-local-state",
      "daemon-local-state",
      "technical-port",
      "packages/daemon/src/daemon-host/runtime-spawner.ts#makeRuntimeSpawner.cancel",
    ],
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/task-review-dispatch.ts#spawnCutReviewDispatch.prepareAndLaunch.spawned:4b54ec2a75952035e3a0282cfe320f28",
      "daemon-local-state",
      "daemon-local-state",
      "technical-port",
      "packages/daemon/src/daemon-host/runtime-spawner.ts#makeRuntimeSpawner.spawn",
    ],
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/repo-cell-open.ts#openRepoWriterCell.runtimeSpawner.onStalledReviewer.receipt:af1ef00d694c4f9a1c4bf9b3fece145f",
      "daemon-local-state",
      "daemon-local-state",
      "technical-port",
      "packages/daemon/src/daemon-host/repo-cell-types.ts#RepoCell.run",
    ],
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/schedule-action-runtime.ts#settleScheduledRuntime:779d3e75837bcb7e247b063079c97d14",
      "daemon-local-state",
      "daemon-local-state",
      "technical-port",
      "packages/daemon/src/daemon-host/schedule-action-runtime.ts#settleScheduledRuntime.run",
    ],
    [
      "action:packages/daemon:packages/daemon/src/daemon-host/schedule-action-runtime.ts#settleScheduledRuntime.receipt:8e4e1b9e6fd99e7638e92e7c9796f069",
      "daemon-local-state",
      "daemon-local-state",
      "technical-port",
      "packages/daemon/src/daemon-host/schedule-action-runtime.ts#settleScheduledRuntime.run",
    ],
  ]) {
    assert.deepEqual(
      sourceById.get(candidateId),
      { candidateId, kind, route, role, ...(port ? { port } : {}) },
      candidateId,
    );
  }
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1: queue/automatic drivers cannot borrow rework authority.
test("return continuation queue and automatic spawner use their actual technical ports", () => {
  const local = inputs.constants.actionDeclarations.find((action) => action.kind === "daemon-local-state");
  const canonical = inputs.constants.actionDeclarations.find((action) => action.kind === "task-rework");
  const rows = [
    [
      "dispatchContinuation.completed:48dbce6d60b54b29628f5a708899f3eb",
      "packages/daemon/src/daemon-host/repo-cell-types.ts#RepoCellContinuationWrite",
    ],
    [
      "dispatchContinuation.spawned:9cb520aac8933b24bb1792bc5d51de24",
      "packages/daemon/src/daemon-host/repo-cell-types.ts#RepoCellContinuationWrite",
    ],
    [
      "dispatchContinuation.spawned:983a02c53d7aa315476de449a27af309",
      "packages/daemon/src/daemon-host/runtime-spawner.ts#makeRuntimeSpawner.spawn",
    ],
  ];
  const sources = rows.map(([suffix, port]) => {
    const source = local.ontology.sources.find((source) => source.candidateId.endsWith(suffix));
    assert.ok(source, suffix);
    assert.equal(source.route, local.kind);
    assert.equal(source.role, "technical-port");
    assert.equal(source.port, port);
    return source;
  });
  const graph = buildFlowGraph(repoRoot);
  const witnesses = sourceWitnesses(graph, sources);
  for (const source of sources) {
    const node = witnesses.get(source.candidateId);
    assert.ok(node, source.candidateId);
    assert.ok(technicalPortEvidence(graph, node, source, local, inputs.descriptors), source.candidateId);
    assert.equal(
      technicalPortEvidence(
        graph,
        node,
        { ...source, port: "packages/daemon/src/daemon-host/runtime-spawner.ts#makeRuntimeSpawner.cancel" },
        local,
        inputs.descriptors,
      ),
      null,
    );
    assert.equal(
      technicalPortEvidence(graph, node, { ...source, route: canonical.kind }, canonical, inputs.descriptors),
      null,
    );
  }
  const transition = inputs.constants.actionDeclarations.find((action) => action.kind === "task-transition");
  const serviceSource = transition.ontology.sources.find((source) =>
    source.candidateId.includes("runTaskActionCatalogRuntime:"),
  );
  assert.equal(serviceSource?.role, "effect", "the actual canonical service execution retains its business owner");
});
