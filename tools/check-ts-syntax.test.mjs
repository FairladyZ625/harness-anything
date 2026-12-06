// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { TS_SYNTAX_GLOB } from "./check-ts-syntax.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const checker = path.join(repositoryRoot, "tools/check-ts-syntax.mjs");
const typescriptLib = createRequire(import.meta.url).resolve("typescript");

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "check-ts-syntax-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, body) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), body);
  };
  write("package.json", '{"type":"module"}\n');
  const run = (args = [], env = process.env) => {
    const start = performance.now();
    const result = spawnSync(process.execPath, [checker, "--typescript-lib", typescriptLib, ...args], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      env,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      elapsedMs: performance.now() - start,
    };
  };
  const git = (...args) =>
    spawnSync("git", args, {
      cwd: root,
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
  return { root, write, run, git };
}

const VALID_TS =
  'import { missingHelper } from "./nonexistent-dependency.ts";\n' +
  "export const topLevel = await Promise.resolve(42);\n" +
  "export async function compute(input: number): Promise<number> {\n" +
  "  return await missingHelper(input, import.meta.url);\n" +
  "}\n";

const VALID_TSX =
  "export function Badge({ label }: { readonly label: string }) {\n" +
  '  return <span className="badge">{label}</span>;\n' +
  "}\n";

const INVALID_TS1308 =
  "export function runPipeline(promise: Promise<number>) {\n" +
  "  return promise.then((value) => {\n" +
  "    const next = await Promise.resolve(value + 1);\n" +
  "    return next;\n" +
  "  });\n" +
  "}\n";

test("valid TypeScript, TSX, and declaration files pass quickly without resolving external imports", (t) => {
  const f = fixture(t);
  f.write("src/valid.ts", VALID_TS);
  f.write("src/Badge.tsx", VALID_TSX);
  f.write("src/ambient.d.ts", "export declare function externalCall(id: string): Promise<void>;\n");

  const result = f.run(["--files", "src/valid.ts", "src/Badge.tsx", "src/ambient.d.ts"]);

  assert.equal(result.status, 0, result.output);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /TypeScript syntax check passed \(3 changed file\(s\)\)/u);
  assert.ok(result.elapsedMs < 2_000, `expected < 2000ms, got ${result.elapsedMs.toFixed(1)}ms`);
});

test("await inside a non-async callback fails with TS1308, file path, and 1-based line:column", (t) => {
  const f = fixture(t);
  f.write("src/pipeline.ts", INVALID_TS1308);

  const result = f.run(["--files", "src/pipeline.ts"]);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /src\/pipeline\.ts:3:18 - error TS1308:/u);
  assert.match(result.output, /'await' expressions are only allowed within async functions/u);
  assert.match(result.output, /\[TS_SYNTAX_CHECK_FAILED\]/u);
});

test("unmatched delimiters, missing expressions, and unclosed JSX tags fail with exact TS codes", (t) => {
  const f = fixture(t);
  f.write("src/unclosed-brace.ts", "export function broken(x: number) {\n  if (x > 0) {\n    return x;\n");
  f.write("src/missing-expr.ts", "export const broken = ;\n");
  f.write("src/broken-view.tsx", "export const View = () => <div><span>broken</div>;\n");

  const result = f.run(["--files", "src/unclosed-brace.ts", "src/missing-expr.ts", "src/broken-view.tsx"]);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /src\/unclosed-brace\.ts:4:1 - error TS1005: '\}' expected\./u);
  assert.match(result.output, /src\/missing-expr\.ts:1:23 - error TS1109: Expression expected\./u);
  assert.match(result.output, /src\/broken-view\.tsx:1:33 - error TS17008:/u);
});

test("class static block await and non-generator yield fail grammar diagnostics", (t) => {
  const f = fixture(t);
  f.write("src/static-await.ts", "export class Boot { static { await Promise.resolve(); } }\n");
  f.write("src/sync-yield.ts", "export function badGenerator() { yield 1; }\n");

  const result = f.run(["--files", "src/static-await.ts", "src/sync-yield.ts"]);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /src\/static-await\.ts:1:30 - error TS18037:/u);
  assert.match(result.output, /src\/sync-yield\.ts:1:34 - error TS1163:/u);
});

test("incremental --files mode checks only named changed TypeScript files and skips non-TS or deleted paths", (t) => {
  const f = fixture(t);
  f.write("src/clean.ts", VALID_TS);
  f.write("src/unrelated-broken.ts", INVALID_TS1308);
  f.write("tools/script.mjs", "export const ok = 1;\n");

  const cleanResult = f.run(["--files", "src/clean.ts"]);
  assert.equal(cleanResult.status, 0, cleanResult.output);
  assert.match(cleanResult.stdout, /1 changed file/u);

  const skippedResult = f.run(["--files", "README.md", "tools/script.mjs", "src/deleted.ts"]);
  assert.equal(skippedResult.status, 0, skippedResult.output);
  assert.equal(skippedResult.stderr, "");
  assert.match(skippedResult.stdout, /No existing TypeScript files to check/u);
});

test("commit mode reads blobs in memory from git even when the working tree stays on clean main", (t) => {
  const f = fixture(t);
  assert.equal(f.git("init", "-q").status, 0);
  f.git("branch", "-M", "main");
  f.write("src/service.ts", VALID_TS);
  assert.equal(f.git("add", "package.json", "src/service.ts").status, 0);
  assert.equal(f.git("commit", "-qm", "chore: baseline").status, 0);

  assert.equal(f.git("checkout", "-qb", "feature-branch").status, 0);
  f.write("src/service.ts", INVALID_TS1308);
  f.write("src/added-view.tsx", "export const Broken = () => <section><p>oops</section>;\n");
  assert.equal(f.git("add", "src/service.ts", "src/added-view.tsx").status, 0);
  assert.equal(f.git("commit", "-qm", "feat: broken syntax cut").status, 0);
  const brokenCommit = f.git("rev-parse", "HEAD").stdout.trim();

  f.write("src/service.ts", VALID_TS);
  f.write("src/added-view.tsx", VALID_TSX);
  assert.equal(f.git("add", "src/service.ts", "src/added-view.tsx").status, 0);
  assert.equal(f.git("commit", "-qm", "fix: valid async and jsx syntax").status, 0);
  const fixedCommit = f.git("rev-parse", "HEAD").stdout.trim();

  // Switch checkout back to main so neither added-view.tsx nor the broken service.ts exists in worktree.
  assert.equal(f.git("checkout", "-q", "main").status, 0);

  const rejectedWithFiles = f.run(["--commit", brokenCommit, "--files", "src/service.ts", "src/added-view.tsx"]);
  assert.equal(rejectedWithFiles.status, 1, rejectedWithFiles.output);
  assert.match(rejectedWithFiles.output, /src\/service\.ts:3:18 - error TS1308:/u);
  assert.match(rejectedWithFiles.output, /src\/added-view\.tsx:1:39 - error TS17008:/u);

  const rejectedCommitOnly = f.run(["--commit", brokenCommit]);
  assert.equal(rejectedCommitOnly.status, 1, rejectedCommitOnly.output);
  assert.match(rejectedCommitOnly.output, /TS1308/u);

  const accepted = f.run(["--commit", fixedCommit, "--files", "src/service.ts", "src/added-view.tsx"]);
  assert.equal(accepted.status, 0, accepted.output);
  assert.match(accepted.stdout, /2 changed file/u);
});

test("--changed mode checks only modified and untracked TypeScript files against the git base", (t) => {
  const f = fixture(t);
  assert.equal(f.git("init", "-q").status, 0);
  f.git("branch", "-M", "main");
  f.write("src/baseline-untouched.ts", INVALID_TS1308);
  f.write("src/active.ts", VALID_TS);
  assert.equal(f.git("add", "package.json", "src/baseline-untouched.ts", "src/active.ts").status, 0);
  assert.equal(f.git("commit", "-qm", "chore: baseline").status, 0);

  // Untracked valid file + modified valid file pass without touching baseline-untouched.ts
  f.write("src/new-helper.ts", "export const ready = async () => await Promise.resolve(true);\n");
  const cleanChanged = f.run(["--changed"]);
  assert.equal(cleanChanged.status, 0, cleanChanged.output);
  assert.match(cleanChanged.stdout, /1 changed file/u);

  // Introducing TS1308 into untracked/modified file fails --changed
  f.write("src/new-helper.ts", INVALID_TS1308);
  const dirtyChanged = f.run(["--changed"]);
  assert.equal(dirtyChanged.status, 1, dirtyChanged.output);
  assert.match(dirtyChanged.output, /src\/new-helper\.ts:3:18 - error TS1308:/u);
});

test("an unreadable commit produces exit status 2 rather than a false syntax verdict", (t) => {
  const f = fixture(t);
  f.write("src/valid.ts", VALID_TS);

  const result = f.run(["--commit", "b".repeat(40), "--files", "src/valid.ts"]);

  assert.equal(result.status, 2, result.output);
  assert.match(result.output, /Cannot read commit/u);
});

test("a fixture without local TypeScript degrades with a structured warning on stderr", (t) => {
  const f = fixture(t);
  f.write("src/broken.ts", INVALID_TS1308);

  const isolatedChecker = path.join(f.root, "check-ts-syntax.mjs");
  copyFileSync(checker, isolatedChecker);
  const result = spawnSync(process.execPath, [isolatedChecker, "--files", "src/broken.ts"], {
    cwd: f.root,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, NODE_PATH: "" },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Preflight skipped: Local TypeScript is unavailable\./u);
});

test("repository task-submit-preflight.json declares check-ts-syntax on the TS_SYNTAX_GLOB range", () => {
  const manifest = JSON.parse(readFileSync(path.join(repositoryRoot, "tools/task-submit-preflight.json"), "utf8"));
  const tsSyntaxEntry = manifest.checks?.find((entry) => entry.script === "tools/check-ts-syntax.mjs");
  assert.ok(tsSyntaxEntry, "expected tools/check-ts-syntax.mjs in tools/task-submit-preflight.json checks");
  assert.deepEqual(tsSyntaxEntry.files, [TS_SYNTAX_GLOB]);
});
