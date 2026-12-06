// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { runSubmitPreflight } from "../src/daemon-host/submission-preflight.ts";

const commit = "a".repeat(40);
const format = { script: "checks/style.mjs", files: ["src/**/*.{ts,tsx}"] };

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "submit-preflight-"));
  t.after(() => removeTempRepository(root));
  const write = (file: string, body: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body);
  };
  return {
    root,
    write,
    configure(config: object) {
      write("tools/task-submit-preflight.json", JSON.stringify({ schema: "task-submit-preflight/v1", ...config }));
    },
  };
}

function delivery(root: string, deliverables: readonly string[], changedFiles = deliverables) {
  return { repositoryRoot: root, facts: { commitSha: commit, changedFiles, deliverables, outputs: [] } };
}

function codedError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

test("a same-named checker does not opt an undeclared repository into submit preflight", async (t) => {
  const f = fixture(t);
  f.write("tools/check-format.mjs", 'throw new Error("implicit checker ran");\n');

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), []);
});

test("a declared but missing checker degrades with a visible warning", async (t) => {
  const f = fixture(t);
  f.configure({ format });

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), [
    "Format preflight skipped: checks/style.mjs is unavailable.",
  ]);
});

test("format preflight rejection carries the declared checker's repair command", async (t) => {
  const f = fixture(t);
  f.configure({ format });
  f.write(
    format.script,
    'console.error("FORMAT_CHECK_FAILED: npx prettier --write src/main.ts"); process.exitCode = 1;\n',
  );

  await assert.rejects(runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), {
    code: "invalid_submission",
    message: /FORMAT_CHECK_FAILED: npx prettier --write src\/main\.ts/u,
  });
});

test("non-source changes do not launch the declared checker", async (t) => {
  const f = fixture(t);
  f.configure({ format });
  f.write(format.script, "process.exitCode = 1;\n");

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["README.md"]), codedError), []);
});

test("ledger-only submissions do not read the manifest", async (t) => {
  const f = fixture(t);
  f.write("tools/task-submit-preflight.json", "invalid JSON");

  assert.deepEqual(await runSubmitPreflight(f.root, { repositoryRoot: f.root, facts: null }, codedError), []);
});

test("missing Prettier produces the checker's warning and allows submit", async (t) => {
  const f = fixture(t);
  f.configure({ format });
  f.write(format.script, 'console.warn("Preflight skipped: Local Prettier is unavailable.");\n');

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), [
    "Preflight skipped: Local Prettier is unavailable.",
  ]);
});

test("checker errors carry a diagnostic without claiming a format failure", async (t) => {
  const f = fixture(t);
  f.configure({ format });
  f.write(format.script, 'console.error("Cannot read commit."); process.exitCode = 2;\n');

  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), [
    "Format preflight skipped: checks/style.mjs exited 2. Cannot read commit.",
  ]);
});

test("the registered repository controls the checker for a different delivery checkout", async (t) => {
  const center = fixture(t),
    edge = fixture(t);
  center.configure({ format });
  edge.configure({ format: { ...format, script: "checks/edge.mjs" } });
  edge.write(format.script, "process.exitCode = 1;\n");
  edge.write("checks/edge.mjs", "process.exitCode = 1;\n");
  edge.write("delivery-marker", "edge");
  center.write(
    format.script,
    'import assert from "node:assert/strict";\n' +
      'import { readFileSync } from "node:fs";\n' +
      'assert.equal(readFileSync("delivery-marker", "utf8"), "edge");\n' +
      `assert.deepEqual(process.argv.slice(2), ${JSON.stringify(["--commit", commit, "--files", "src/added.ts"])});\n`,
  );

  assert.deepEqual(
    await runSubmitPreflight(
      center.root,
      delivery(edge.root, ["src/added.ts", "README.md"], ["src/added.ts", "README.md", "src/deleted.ts"]),
      codedError,
    ),
    [],
  );
});

test("configured hints match changed and deleted paths when the generator is available", async (t) => {
  const f = fixture(t);
  f.configure({
    hints: [{ script: "checks/refresh.mjs", files: ["schema/**/*.json"], message: "Run node checks/refresh.mjs" }],
  });
  const deleted = delivery(f.root, [], ["schema/deleted.json"]);

  assert.deepEqual(await runSubmitPreflight(f.root, deleted, codedError), []);
  f.write("checks/refresh.mjs", "throw new Error('hints do not execute the generator');\n");
  assert.deepEqual(await runSubmitPreflight(f.root, deleted, codedError), ["Run node checks/refresh.mjs"]);
  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["README.md"]), codedError), []);
});

test("an invalid manifest has a coded diagnostic", async (t) => {
  const f = fixture(t);
  f.configure({ format: { ...format, script: "../checker.mjs" } });

  await assert.rejects(runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), {
    code: "invalid_submission",
    message: /Cannot use tools\/task-submit-preflight\.json/u,
  });
});
