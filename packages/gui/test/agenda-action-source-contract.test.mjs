// harness-test-tier: contract
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  daemonActionRoutes,
  daemonProtocolCommands,
} from "../../daemon/src/daemon-host/protocol/daemon-protocol.contract.ts";
import { loadOntologyClosureSnapshot } from "../../../tools/gates/ontology-gate-lib.mjs";
import { verifyOntology } from "../../../tools/verify-ontology.ts";

// dec_86761D79CF16E14C4583890F59: the selected-card callbacks must name valid
// ActionDeclaration source facets and bind real daemon protocol routes.
test("Agenda action sources bind actual typed ports and reject an unrelated RPC route", async () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const hydrated = loadOntologyClosureSnapshot(root).actions;
  const descriptors = [...daemonProtocolCommands, ...daemonActionRoutes];
  const validRoutes = new Set([
    ...descriptors.flatMap((d) => [d.method, d.id, d.actionKind].filter(Boolean)),
    ...hydrated.map((a) => a.kind),
  ]);
  const bindings = hydrated.flatMap((action) =>
    (action.ontology?.sources ?? [])
      .filter(
        (source) =>
          /views\/agenda\//u.test(source.candidateId) ||
          /AwaitsAnswerPanel\.tsx#AnswerForm:/u.test(source.candidateId) ||
          /api-client\.ts#harnessClient\.(?:archiveTasks|dismissRuntimeIncident|resolveTaskEscalation):/u.test(
            source.candidateId,
          ),
      )
      .map((source) => ({ action, source })),
  );
  assert.ok(bindings.length > 0);
  for (const { source } of bindings) {
    assert.ok(source.port && source.port.includes("#"), `missing typed port on ${source.candidateId}`);
    assert.ok(validRoutes.has(source.route), `route ${source.route} must exist in daemon protocol descriptors`);
    assert.equal(validRoutes.has("task.delete"), false, "retired/unrelated route must remain absent");
  }
  const report = await verifyOntology({ rootDir: root, checks: ["durable-action-capability"] });
  assert.equal(report.ok, true, JSON.stringify(report.results, null, 2));
});
