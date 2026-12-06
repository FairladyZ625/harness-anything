// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { FORMAT_GLOB } from "./check-format.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const checker = path.join(repositoryRoot, "tools/check-format.mjs");
const prettierBin = createRequire(import.meta.url).resolve("prettier/bin/prettier.cjs");

// A scrubbed fixture repository: only the pinned Prettier config and the files a case
// writes. No .gitignore, no .gitattributes, so each case isolates the property it names.
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "check-format-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyFileSync(path.join(repositoryRoot, "prettier.config.mjs"), path.join(root, "prettier.config.mjs"));
  const write = (file, body) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), body);
  };
  write("package.json", '{"type":"module"}\n');
  const run = (args = [], env = process.env) => {
    const result = spawnSync(process.execPath, [checker, "--prettier-bin", prettierBin, ...args], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };
  return { root, write, run };
}

function mixedCommit(t) {
  const f = fixture(t),
    git = (...args) =>
      spawnSync("git", args, {
        cwd: f.root,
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
  f.write("src/a-syntax-error.ts", "export const broken = ;\n");
  f.write("src/b-unformatted.ts", "export const value={a:1};\n");
  assert.equal(git("init", "-q").status, 0);
  git("branch", "-M", "main");
  assert.equal(git("add", "src/a-syntax-error.ts", "src/b-unformatted.ts").status, 0);
  assert.equal(git("commit", "-qm", "test: commit mixed format errors").status, 0);
  return { f, commit: git("rev-parse", "HEAD").stdout.trim() };
}

const DIRTY = "const value={a:1,b:2};\n";
const CLEAN = "const value = { a: 1, b: 2 };\n";

test("unformatted source fails the gate with the repair command in the message", (t) => {
  const f = fixture(t);
  f.write("src/dirty.ts", DIRTY);

  const result = f.run();

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /src[\\/]dirty\.ts/u);
  assert.match(result.output, /prettier --write/u);
});

test("formatted source passes the gate", (t) => {
  const f = fixture(t);
  f.write("src/clean.ts", CLEAN);

  const result = f.run();

  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Format check passed/u);
});

test("incremental mode checks only the named changed files", (t) => {
  const f = fixture(t);
  f.write("src/clean.ts", CLEAN);
  f.write("src/unrelated.ts", DIRTY);

  const result = f.run(["--files", "src/clean.ts"]);

  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1 changed file/u);
});

test("incremental mode skips non-source and missing paths", (t) => {
  const f = fixture(t);

  const result = f.run(["--files", "README.md", "src/removed.ts"]);

  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /No existing JavaScript or TypeScript files/u);
});

test("a fixture without Prettier degrades with an explicit warning", (t) => {
  const f = fixture(t);
  f.write("src/dirty.ts", DIRTY);

  const localChecker = path.join(f.root, "check-format.mjs");
  copyFileSync(checker, localChecker);
  const result = spawnSync(process.execPath, [localChecker, "--files", "src/dirty.ts"], {
    cwd: f.root,
    encoding: "utf8",
    env: { ...process.env, NODE_PATH: "" },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Preflight skipped: Local Prettier is unavailable/u);
});

test("an unreadable commit produces a checker diagnostic", (t) => {
  const f = fixture(t);
  f.write("src/clean.ts", CLEAN);

  const result = f.run(["--commit", "a".repeat(40), "--files", "src/clean.ts"]);

  assert.equal(result.status, 2, result.output);
  assert.match(result.output, /Cannot read commit/u);
});

for (const file of ["src/a.ts", "src/a.tsx", "tools/a.mjs", "packages/demo/test/a.js"]) {
  test(`the gate judges ${file} the same way the lint-staged glob does`, (t) => {
    const f = fixture(t);
    f.write(file, DIRTY);

    const result = f.run();

    assert.equal(result.status, 1, result.output);
  });
}

test("the gate range is exactly the lint-staged range widened to the whole tree", () => {
  const packageJson = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8"));
  // One glob, two consumers: the hook formats what you staged, the gate checks everything.
  assert.deepEqual(Object.keys(packageJson["lint-staged"]), ["*.{ts,tsx,js,mjs}"]);
  assert.equal(FORMAT_GLOB, `**/${Object.keys(packageJson["lint-staged"])[0]}`);
});

test("a CRLF checkout of formatted source stays green, so the gate judges layout not line endings", (t) => {
  const f = fixture(t);
  f.write("src/clean.ts", CLEAN.replaceAll("\n", "\r\n"));

  const result = f.run();

  assert.equal(result.status, 0, result.output);
});

test("gitignored build output and dependencies stay out of the gate", (t) => {
  const f = fixture(t);
  f.write(".gitignore", "dist/\nnode_modules/\nignored-output/\n");
  f.write("dist/generated.ts", DIRTY);
  f.write("ignored-output/generated.ts", DIRTY);
  f.write("node_modules/dep/index.js", DIRTY);
  f.write("src/clean.ts", CLEAN);

  const result = f.run();

  assert.equal(result.status, 0, result.output);
});

test("commit mode checks committed blobs even when the checkout remains on main", (t) => {
  const f = fixture(t),
    git = (...args) =>
      spawnSync("git", args, {
        cwd: f.root,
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
  assert.equal(git("init", "-q").status, 0);
  git("branch", "-M", "main");
  f.write("src/existing.ts", CLEAN);
  assert.equal(git("add", "prettier.config.mjs", "package.json", "src/existing.ts").status, 0);
  assert.equal(git("commit", "-qm", "chore: baseline").status, 0);

  assert.equal(git("checkout", "-qb", "edge-delivery").status, 0);
  f.write("src/existing.ts", DIRTY);
  f.write("src/edge-added.ts", DIRTY);
  assert.equal(git("add", "src/existing.ts", "src/edge-added.ts").status, 0);
  assert.equal(git("commit", "-qm", "feat: unformatted edge commit").status, 0);
  const dirtyCommit = git("rev-parse", "HEAD").stdout.trim();

  f.write("src/existing.ts", CLEAN);
  f.write("src/edge-added.ts", CLEAN);
  assert.equal(git("add", "src/existing.ts", "src/edge-added.ts").status, 0);
  assert.equal(git("commit", "-qm", "style: format edge commit").status, 0);
  const cleanCommit = git("rev-parse", "HEAD").stdout.trim();

  assert.equal(git("checkout", "-q", "main").status, 0);

  const rejected = f.run(["--commit", dirtyCommit, "--files", "src/existing.ts", "src/edge-added.ts"]);
  assert.equal(rejected.status, 1, rejected.output);
  assert.match(rejected.output, /src[\\/]edge-added\.ts/u);

  const accepted = f.run(["--commit", cleanCommit, "--files", "src/existing.ts", "src/edge-added.ts"]);
  assert.equal(accepted.status, 0, accepted.output);
  assert.match(accepted.output, /2 changed file/u);
});

test("a batch with a parse error and an unformatted source keeps the format rejection", (t) => {
  const { f, commit } = mixedCommit(t),
    result = f.run(["--commit", commit, "--files", "src/a-syntax-error.ts", "src/b-unformatted.ts"]);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /FORMAT_CHECK_FAILED/u);
  assert.match(result.output, /src[\\/]b-unformatted\.ts/u);
  assert.match(result.output, /prettier --write/u);
  assert.match(result.output, /SyntaxError/u);
});

test("forced terminal colors do not hide mixed-batch format failures", (t) => {
  const { f, commit } = mixedCommit(t),
    result = f.run(["--commit", commit, "--files", "src/a-syntax-error.ts", "src/b-unformatted.ts"], {
      ...process.env,
      FORCE_COLOR: "1",
    });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /FORMAT_CHECK_FAILED/u);
  assert.match(result.output, /src[\\/]b-unformatted\.ts/u);
  assert.match(result.output, /prettier --write/u);
  assert.match(result.output, /SyntaxError/u);
});

test("commit-blob checks collect format failures after a source parse error", (t) => {
  const { f, commit } = mixedCommit(t);
  f.write("src/a-syntax-error.ts", "export const clean = true;\n");
  f.write("src/b-unformatted.ts", "export const clean = { value: true };\n");

  const result = f.run(["--commit", commit, "--files", "src/a-syntax-error.ts", "src/b-unformatted.ts"]);

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /FORMAT_CHECK_FAILED/u);
  assert.match(result.output, /src[\\/]b-unformatted\.ts/u);
  assert.match(result.output, /prettier --write/u);
  assert.match(result.output, /Expression expected/u);
});
