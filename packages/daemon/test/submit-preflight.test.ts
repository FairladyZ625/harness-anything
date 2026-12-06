// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { runSubmitPreflight } from "../src/daemon-host/submission-preflight.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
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

function delivery(root: string, deliverables: readonly string[], changedFiles = deliverables, commitSha = commit) {
  return { repositoryRoot: root, facts: { commitSha, changedFiles, deliverables, outputs: [] } };
}

function codedError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

test("a same-named checker does not opt an undeclared repository into submit preflight", async (t) => {
  const f = fixture(t);
  f.write("tools/check-format.mjs", 'throw new Error("implicit checker ran");\n');
  f.write("tools/check-ts-syntax.mjs", 'throw new Error("implicit syntax checker ran");\n');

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

test("an invalid checks list entry has a coded diagnostic", async (t) => {
  const f = fixture(t);
  f.configure({ checks: [{ script: "checks/ok.mjs", files: [] }] });

  await assert.rejects(runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), {
    code: "invalid_submission",
    message: /Cannot use tools\/task-submit-preflight\.json/u,
  });
});

test("multiple declared checks run in sequence and reject on the failing checker", async (t) => {
  const f = fixture(t);
  f.configure({
    checks: [
      { script: "checks/first.mjs", files: ["src/**/*.{ts,js}"] },
      { script: "checks/second.mjs", files: ["src/**/*.ts"] },
    ],
  });
  f.write("checks/first.mjs", 'console.warn("first check advisory warning");\n');
  f.write(
    "checks/second.mjs",
    'console.error("src/main.ts:2:10 - error TS1308: await outside async"); process.exitCode = 1;\n',
  );

  await assert.rejects(runSubmitPreflight(f.root, delivery(f.root, ["src/main.ts"]), codedError), {
    code: "invalid_submission",
    message: /checks\/second\.mjs.*src\/main\.ts:2:10 - error TS1308/u,
  });

  // A .js file matches only checks/first.mjs and preserves its warning without running checks/second.mjs.
  assert.deepEqual(await runSubmitPreflight(f.root, delivery(f.root, ["src/only-js.js"]), codedError), [
    "first check advisory warning",
  ]);
});

test("repository preflight manifest rejects committed TS1308 syntax errors and accepts valid async TypeScript", async (t) => {
  const deliveryRepo = fixture(t),
    git = (...args: readonly string[]) =>
      spawnSync("git", args, {
        cwd: deliveryRepo.root,
        encoding: "utf8",
        windowsHide: true,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
  copyFileSync(path.join(repositoryRoot, "prettier.config.mjs"), path.join(deliveryRepo.root, "prettier.config.mjs"));
  deliveryRepo.write("package.json", '{"type":"module"}\n');
  assert.equal(git("init", "-q").status, 0);
  git("branch", "-M", "main");
  deliveryRepo.write("src/handler.ts", "export const ok = true;\n");
  assert.equal(git("add", "prettier.config.mjs", "package.json", "src/handler.ts").status, 0);
  assert.equal(git("commit", "-qm", "chore: baseline").status, 0);

  assert.equal(git("checkout", "-qb", "worktree-cut").status, 0);
  // Formatted per Prettier, so check-format passes, while check-ts-syntax catches TS1308!
  deliveryRepo.write(
    "src/handler.ts",
    "export function handleReady(work: Promise<number>) {\n" +
      "  return work.then((value) => {\n" +
      "    const next = await Promise.resolve(value);\n" +
      "    return next;\n" +
      "  });\n" +
      "}\n",
  );
  assert.equal(git("add", "src/handler.ts").status, 0);
  assert.equal(git("commit", "-qm", "feat: missing async on then callback").status, 0);
  const ts1308Commit = git("rev-parse", "HEAD").stdout.trim();

  deliveryRepo.write(
    "src/handler.ts",
    "export function handleReady(work: Promise<number>) {\n" +
      "  return work.then(async (value) => {\n" +
      "    const next = await Promise.resolve(value);\n" +
      "    return next;\n" +
      "  });\n" +
      "}\n",
  );
  assert.equal(git("add", "src/handler.ts").status, 0);
  assert.equal(git("commit", "-qm", "fix: mark callback async").status, 0);
  const validCommit = git("rev-parse", "HEAD").stdout.trim();

  // Keep checkout on baseline main to prove preflight reads committed git blobs without temp files.
  assert.equal(git("checkout", "-q", "main").status, 0);

  await assert.rejects(
    runSubmitPreflight(
      repositoryRoot,
      delivery(deliveryRepo.root, ["src/handler.ts"], ["src/handler.ts"], ts1308Commit),
      codedError,
    ),
    {
      code: "invalid_submission",
      message: /src\/handler\.ts:3:18 - error TS1308:.*\[TS_SYNTAX_CHECK_FAILED\]/su,
    },
  );

  const start = performance.now();
  const warnings = await runSubmitPreflight(
    repositoryRoot,
    delivery(deliveryRepo.root, ["src/handler.ts"], ["src/handler.ts"], validCommit),
    codedError,
  );
  const elapsedMs = performance.now() - start;
  assert.deepEqual(warnings, []);
  assert.ok(
    elapsedMs < 3_000,
    `expected combined format + TS syntax preflight < 3000ms, got ${elapsedMs.toFixed(1)}ms`,
  );

  // Also verify missing-TypeScript degradation through runSubmitPreflight when isolated from workspace node_modules.
  const isolatedRepo = fixture(t);
  isolatedRepo.configure({
    checks: [{ script: "tools/check-ts-syntax.mjs", files: ["**/*.{ts,tsx}"] }],
  });
  mkdirSync(path.join(isolatedRepo.root, "tools"), { recursive: true });
  copyFileSync(
    path.join(repositoryRoot, "tools/check-ts-syntax.mjs"),
    path.join(isolatedRepo.root, "tools/check-ts-syntax.mjs"),
  );
  // Link prettier only (not typescript) to prove missing typescript degrades cleanly to a warning.
  const req = createRequire(import.meta.url);
  const prettierDir = path.dirname(path.dirname(req.resolve("prettier/bin/prettier.cjs")));
  mkdirSync(path.join(isolatedRepo.root, "node_modules"), { recursive: true });
  symlinkSync(prettierDir, path.join(isolatedRepo.root, "node_modules", "prettier"), "junction");

  assert.deepEqual(
    await runSubmitPreflight(
      isolatedRepo.root,
      delivery(deliveryRepo.root, ["src/handler.ts"], ["src/handler.ts"], ts1308Commit),
      codedError,
    ),
    ["Preflight skipped: Local TypeScript is unavailable."],
  );
});
