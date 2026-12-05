// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { classifyE2eEvidence } from "../e2e-evidence.mjs";
import { evaluateEvidenceEvent } from "../evidence-contract.mjs";

const uiPath = "packages/gui/src/renderer/views/TaskDetailView.tsx",
  crudPaths = [
    "packages/application/src/commands/task-mutation-write.ts",
    "packages/daemon/src/daemon-host/repo-cell-task-create.ts",
    "packages/kernel/src/domain/task-lifecycle-command-transitions.ts",
    "packages/storage/src/store/sqlite-event-store.ts",
  ],
  storeEvidence = "Unit test inserted the row directly into SQLite and asserted the store contents.";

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
      evidence: storeEvidence,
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
      evidence: "HTTP E2E smoke via curl https://localhost/tasks passed.",
    });
  assert.deepEqual([api.level, api.source, api.warning], [2, "api-http-cli-e2e", null]);
  assert.deepEqual([smoke.level, smoke.source, smoke.warning], [1, "api-smoke", null]);
  const cli = classifyE2eEvidence({
    changedPaths: [crudPaths[0]],
    evidence: `CLI end-to-end ran ha task create and verified the task via ha task show.\n${storeEvidence}`,
  });
  assert.deepEqual([cli.level, cli.source, cli.warning], [2, "api-http-cli-e2e", null]);
});

test("non UI and non CRUD changes do not trigger a warning", () => {
  for (const changedPath of [
    "packages/application/src/queries/agenda-summary.ts",
    "packages/daemon/src/daemon-host/task-action-explanation-read.ts",
    "packages/storage/src/store/sqlite-event-window.ts",
    "packages/daemon/test/task-create-pr-body.test.ts",
  ]) {
    const result = classifyE2eEvidence({ changedPaths: [changedPath], evidence: storeEvidence });
    assert.equal(result.scope.applies, false, changedPath);
    assert.equal(result.warning, null, changedPath);
  }
});

test("skipped, failed, and mocked entry paths do not outrank direct store evidence", () => {
  for (const claim of [
    "Not run: `npm run test:gui:e2e`.",
    "Playwright clicked Save but the assertion failed.",
    "Playwright clicked Save against a mocked gateway and the E2E test passed.",
    "HTTP API end-to-end against a mock server passed.",
    "HTTP API end-to-end against the real daemon is pending.",
  ]) {
    const result = classifyE2eEvidence({ changedPaths: [uiPath], evidence: `${claim}\n${storeEvidence}` });
    assert.equal(result.source, "direct-db-or-store-only", claim);
    assert.equal(result.warning?.code, "direct_db_only_e2e_warning", claim);
  }
});

test("mock-only evidence and store writes alongside a smoke check still warn", () => {
  for (const evidence of ["Unit test used a mock gateway and passed.", "Asserted in-memory store state after save."]) {
    const result = classifyE2eEvidence({ changedPaths: [uiPath], evidence });
    assert.equal(result.source, "direct-db-or-store-only");
    assert.equal(result.warning?.code, "direct_db_only_e2e_warning");
  }
  const smoke = classifyE2eEvidence({
    changedPaths: [crudPaths[0]],
    evidence:
      "API smoke via curl https://localhost/health passed.\n`store.insert` persisted the fixture and the assertion passed.",
  });
  assert.equal(smoke.source, "api-smoke");
  assert.equal(smoke.warning?.code, "direct_db_only_e2e_warning");
});

test("PR body evidence handles rendered blank lines, CRLF, bilingual sections, and Markdown examples", () => {
  const body = [
    "# English",
    "## Summary",
    "Playwright clicked Save and asserted the updated task.",
    "## Verification",
    "",
    "- Typecheck passed.",
    "",
    `- ${storeEvidence}`,
    "<!-- Playwright clicked Save and asserted the updated task. -->",
    "~~~md",
    "## Verification",
    "- HTTP API end-to-end against a real daemon passed.",
    "~~~~",
    "## Delivery Facts",
    "- Changed files:",
    "  - `not a serialized path`",
  ].join("\r\n");
  const result = evaluateEvidenceEvent({ pull_request: { body } }, [uiPath]);
  assert.equal(result.e2eEvidence.level, 1);
  assert.equal(result.warnings[0]?.code, "direct_db_only_e2e_warning");
  assert.equal(result.warnings.length, 1);

  const bilingual = `${body}\r\n# 中文\r\n## 验证\r\n\r\n- Playwright 点击保存并断言页面已更新，通过。`;
  const verified = evaluateEvidenceEvent({ pull_request: { body: bilingual } }, [uiPath]);
  assert.equal(verified.e2eEvidence.level, 3);
  assert.deepEqual(verified.warnings, []);
});

test("no evidence is L0 and does not warn", () => {
  const result = classifyE2eEvidence({ changedPaths: [uiPath], evidence: "Static typecheck passed." });
  assert.deepEqual([result.level, result.source, result.warning], [0, "none", null]);
});
