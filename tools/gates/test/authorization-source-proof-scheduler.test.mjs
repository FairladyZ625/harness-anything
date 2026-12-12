// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { repoReadServiceEvidence, sourceWitnesses } from "../authorization-source-proof.mjs";
import { baselineAuthorizationInputs, baselineFlowGraph, replacedSourceGraph } from "./authorization-baseline.mjs";

test("repo-read sources require a registered schedule callback and a repo-read action", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "repository-read"),
    source = action.ontology.sources.find((entry) => entry.candidateId.endsWith("053357f862e586963fdcff86efcf4395")),
    graph = baselineFlowGraph(),
    node = sourceWitnesses(graph, [source]).get(source.candidateId);

  assert.ok(repoReadServiceEvidence(graph, node, source, action, inputs.descriptors));
  const writeDescriptor = inputs.descriptors.map((row) =>
    row.id === "schedule-show" ? { ...row, commandClass: "repo-write" } : row,
  );
  assert.equal(repoReadServiceEvidence(graph, node, source, action, writeDescriptor), null);
  assert.equal(
    repoReadServiceEvidence(graph, node, { ...source, route: "schedule-show" }, action, inputs.descriptors),
    null,
  );
});

test("a scheduler callback that is no longer invoked cannot prove a repository read source", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "repository-read"),
    source = action.ontology.sources.find((entry) => entry.candidateId.endsWith("053357f862e586963fdcff86efcf4395")),
    graph = replacedSourceGraph(
      "packages/daemon/src/daemon-host/schedule-scheduler.ts",
      "await input.localBinding(repoId, rootDir, action)",
      "input.localBinding",
    ),
    node = sourceWitnesses(graph, [source]).get(source.candidateId);
  assert.ok(node);
  assert.equal(repoReadServiceEvidence(graph, node, source, action, inputs.descriptors), null);
});

test("scheduler proofs reject calls retained only in unused closures", async () => {
  const inputs = await baselineAuthorizationInputs(),
    read = inputs.constants.actionDeclarations.find((entry) => entry.kind === "repository-read"),
    readSource = read.ontology.sources.find((entry) => entry.candidateId.endsWith("053357f862e586963fdcff86efcf4395")),
    scheduler = replacedSourceGraph(
      "packages/daemon/src/daemon-host/schedule-scheduler.ts",
      "await input.localBinding(repoId, rootDir, action)",
      `(() => {
            const unused = () => input.localBinding(repoId, rootDir, action);
            return undefined;
          })()`,
    ),
    schedulerNode = sourceWitnesses(scheduler, [readSource]).get(readSource.candidateId);
  assert.ok(schedulerNode);
  assert.equal(repoReadServiceEvidence(scheduler, schedulerNode, readSource, read, inputs.descriptors), null);
});
