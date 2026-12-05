// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { classifyE2eEvidence } from "../e2e-evidence.mjs";
import { evaluateEvidenceEvent } from "../evidence-contract.mjs";

const uiPath = "packages/gui/src/renderer/views/TaskDetailView.tsx",
  crudPaths = [
    "packages/application/src/task-write-service.ts",
    "packages/application/src/task-transition-service.ts",
    "packages/storage/src/store/sqlite-event-store.ts",
  ];

test("UI changes with a real GUI E2E source classify as L3 without a warning", () => {
  const result = classifyE2eEvidence({
    changedPaths: [uiPath],
    evidence: "Ran npm run test:gui:e2e. Playwright clicked Save and asserted the updated task in the renderer.",
  });
  assert.equal(result.level, 3);
  assert.equal(result.source, "real-ui-e2e");
  assert.equal(result.warning, null);
});

test("UI and CRUD write changes with only direct store assertions emit the structured warning", () => {
  for (const changedPath of [uiPath, ...crudPaths]) {
    const result = classifyE2eEvidence({
      changedPaths: [changedPath],
      evidence: "Unit test inserted the row directly into SQLite and asserted the store contents.",
    });
    assert.equal(result.level, 1);
    assert.equal(result.source, "direct-db-or-store-only");
    assert.deepEqual(result.warning, {
      code: "direct_db_only_e2e_warning",
      severity: "warning",
      message:
        "UI or CRUD write changes cite direct database/store evidence without a real UI or HTTP/CLI end-to-end path.",
    });
  }
});

test("HTTP/CLI end-to-end and API smoke evidence retain distinct levels", () => {
  const api = classifyE2eEvidence({
      changedPaths: [crudPaths[0]],
      evidence: "HTTP API end-to-end test against the real daemon passed.",
    }),
    smoke = classifyE2eEvidence({
      changedPaths: [crudPaths[0]],
      evidence: "API smoke via curl https://localhost/tasks passed.",
    });
  assert.deepEqual([api.level, api.source, api.warning], [2, "api-http-cli-e2e", null]);
  assert.deepEqual([smoke.level, smoke.source], [1, "api-smoke"]);
});

test("non UI and non CRUD changes do not trigger a warning", () => {
  const result = classifyE2eEvidence({
    changedPaths: ["packages/kernel/src/domain/hash.ts"],
    evidence: "Database insert assertion passed.",
  });
  assert.equal(result.scope.applies, false);
  assert.equal(result.warning, null);
});

test("PR body evidence parsing handles CRLF, quoted paths, section boundaries, and warning output", () => {
  const body = [
    "## Verification",
    "Unit test inserted the row directly into SQLite and asserted the store contents.",
    "",
    "## Delivery Facts",
    "- Changed files:",
    `  - \`${JSON.stringify(uiPath)}\``,
    "- G33 classification: complete.",
    "## 摘要",
    "其他内容",
  ].join("\r\n");
  const result = evaluateEvidenceEvent({ pull_request: { body } });
  assert.equal(result.e2eEvidence.level, 1);
  assert.equal(result.warnings[0]?.code, "direct_db_only_e2e_warning");
  assert.equal(result.warnings.length, 1);
});

test("no evidence is L0 and does not warn", () => {
  const result = classifyE2eEvidence({ changedPaths: [uiPath], evidence: "Static typecheck passed." });
  assert.deepEqual([result.level, result.source, result.warning], [0, "none", null]);
});
