// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runSubmitPreflight, submitGenerationHints } from "../src/daemon-host/submission-preflight.ts";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "submit-preflight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function delivery(root: string, changedFiles: readonly string[]) {
  return { repositoryRoot: root, facts: { changedFiles } } as Parameters<typeof runSubmitPreflight>[0];
}

function codedError(_code: string, message: string) {
  return Object.assign(new Error(message), { code: "invalid_submission" });
}

test("unavailable checker degrades with a visible warning for a repository diff", (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "main.ts"), "export const value = 1;\n");

  const warnings = runSubmitPreflight(delivery(root, ["main.ts"]), codedError);

  assert.match(warnings.join("\n"), /tools\/check-format\.mjs is unavailable/u);
});

test("format preflight rejection carries a repair command before the cut can be published", (t) => {
  const root = fixture(t),
    tools = path.join(root, "tools");
  mkdirSync(tools);
  writeFileSync(path.join(root, "main.ts"), "const value={a:1};\n");
  writeFileSync(
    path.join(tools, "check-format.mjs"),
    'console.error("Format check failed [FORMAT_CHECK_FAILED]: src/main.ts\"); process.exitCode = 1;\n',
  );

  assert.throws(() => runSubmitPreflight(delivery(root, ["main.ts"]), codedError), /npx prettier --write/u);
});

test("non JavaScript and TypeScript changes do not launch the checker", (t) => {
  const root = fixture(t),
    tools = path.join(root, "tools");
  mkdirSync(tools);
  writeFileSync(path.join(tools, "check-format.mjs"), 'throw new Error("should not run");\n');

  assert.deepEqual(runSubmitPreflight(delivery(root, ["README.md"]), codedError), []);
});

test("submit hints at deterministic projections only when their source or output paths changed", () => {
  assert.deepEqual(submitGenerationHints(["packages/preset/src/preset-command-contract.ts"]), [
    "Deterministic projection check may be needed: node tools/generate-task-action-protocol.mjs --check",
  ]);
  assert.deepEqual(submitGenerationHints(["packages/kernel/src/domain/action-source-facets.generated.ts"]), [
    "Ontology facet consistency check may be needed: npm run harness:check-ontology-facets",
  ]);
  assert.deepEqual(submitGenerationHints(["packages/daemon/src/daemon-host/repo-cell-submit.ts"]), []);
});
