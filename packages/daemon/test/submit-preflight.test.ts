// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { runSubmitPreflight, submitGenerationHints } from "../src/daemon-host/submission-preflight.ts";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "submit-preflight-"));
  t.after(() => removeTempRepository(root));
  return root;
}

function installPrettierFixture(root: string) {
  const prettier = path.join(root, "node_modules", "prettier", "bin");
  mkdirSync(prettier, { recursive: true });
  writeFileSync(
    path.join(root, "node_modules", "prettier", "package.json"),
    '{"name":"prettier","exports":{"./bin/prettier.cjs":"./bin/prettier.cjs"}}\n',
  );
  writeFileSync(
    path.join(prettier, "prettier.cjs"),
    'const fs = require("node:fs");\n' +
      "const file = process.argv.at(-1);\n" +
      'process.exitCode = fs.readFileSync(file, "utf8").includes("value={a:1}") ? 1 : 0;\n',
  );
}

function delivery(root: string, changedFiles: readonly string[]) {
  return { repositoryRoot: root, facts: { changedFiles } } as Parameters<typeof runSubmitPreflight>[0];
}

function codedError(_code: string, message: string) {
  return Object.assign(new Error(message), { code: "invalid_submission" });
}

test("unavailable checker degrades with a visible warning for a repository diff", async (t) => {
  const root = fixture(t);
  writeFileSync(path.join(root, "main.ts"), "export const value = 1;\n");

  const warnings = await runSubmitPreflight(delivery(root, ["main.ts"]), codedError);

  assert.match(warnings.join("\n"), /tools\/check-format\.mjs is unavailable/u);
});

test("format preflight rejection carries a repair command before the cut can be published", async (t) => {
  const root = fixture(t),
    tools = path.join(root, "tools");
  mkdirSync(tools);
  installPrettierFixture(root);
  writeFileSync(path.join(root, "main.ts"), "const value={a:1};\n");
  writeFileSync(
    path.join(tools, "check-format.mjs"),
    'console.error("Format check failed [FORMAT_CHECK_FAILED]: src/main.ts"); process.exitCode = 1;\n',
  );

  await assert.rejects(runSubmitPreflight(delivery(root, ["main.ts"]), codedError), /npx prettier --write/u);
});

test("non JavaScript and TypeScript changes do not launch the checker", async (t) => {
  const root = fixture(t),
    tools = path.join(root, "tools");
  mkdirSync(tools);
  writeFileSync(path.join(tools, "check-format.mjs"), 'throw new Error("should not run");\n');

  assert.deepEqual(await runSubmitPreflight(delivery(root, ["README.md"]), codedError), []);
});

test("a minimal repository fixture without local Prettier degrades without running its checker", async (t) => {
  const root = fixture(t),
    tools = path.join(root, "tools");
  mkdirSync(tools);
  writeFileSync(path.join(root, "main.ts"), "const value={a:1};\n");
  writeFileSync(path.join(tools, "check-format.mjs"), 'throw new Error("should not run");\n');

  const warnings = await runSubmitPreflight(delivery(root, ["main.ts"]), codedError);

  assert.match(warnings.join("\n"), /local Prettier is unavailable/u);
});

test("remote commit delivery checks committed deliverables even when absent from the center working tree", async (t) => {
  const root = fixture(t),
    tools = path.join(root, "tools");
  mkdirSync(tools);
  installPrettierFixture(root);
  writeFileSync(
    path.join(tools, "check-format.mjs"),
    "const argv = process.argv.slice(2);\n" +
      'if (argv[0] !== "--commit" || argv[1] !== "a".repeat(40) || argv[2] !== "--files" || argv[3] !== "src/edge-only.ts") process.exitCode = 2;\n' +
      'else { console.error("Format check failed [FORMAT_CHECK_FAILED]: src/edge-only.ts"); process.exitCode = 1; }\n',
  );
  const remoteDelivery = {
    repositoryRoot: root,
    facts: {
      commitSha: "a".repeat(40),
      deliverables: ["src/edge-only.ts"],
      changedFiles: ["src/edge-only.ts", "src/deleted.ts"],
    },
  } as Parameters<typeof runSubmitPreflight>[0];

  await assert.rejects(runSubmitPreflight(remoteDelivery, codedError), /npx prettier --write "src\/edge-only\.ts"/u);
});

test("configured repository without worktree Prettier falls back to the host Prettier binary", async (t) => {
  const root = fixture(t),
    hostRoot = fixture(t),
    tools = path.join(root, "tools");
  mkdirSync(tools);
  installPrettierFixture(hostRoot);
  writeFileSync(path.join(root, "package.json"), '{"name":"repo-under-test"}\n');
  writeFileSync(path.join(root, "prettier.config.mjs"), "export default {};\n");
  writeFileSync(path.join(root, "main.ts"), "export const value = 1;\n");
  writeFileSync(
    path.join(tools, "check-format.mjs"),
    "const argv = process.argv.slice(2);\n" +
      'if (argv[0] !== "--prettier-bin" || !argv[1]?.endsWith("prettier.cjs") || argv[2] !== "--files" || argv[3] !== "main.ts") process.exitCode = 2;\n',
  );

  assert.deepEqual(
    await runSubmitPreflight(delivery(root, ["main.ts"]), codedError, path.join(hostRoot, "package.json")),
    [],
  );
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
