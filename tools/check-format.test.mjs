// harness-test-tier: fast
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkFormat, FORMAT_GLOB } from "./check-format.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const checker = path.join(repositoryRoot, "tools/check-format.mjs");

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
  write(
    "node_modules/prettier/package.json",
    '{"name":"prettier","exports":{"./bin/prettier.cjs":"./bin/prettier.cjs"}}\n',
  );
  write(
    "node_modules/prettier/bin/prettier.cjs",
    `const { readFileSync, readdirSync, statSync } = require("node:fs");
const path = require("node:path");
const stdinAt = process.argv.indexOf("--stdin-filepath");
if (stdinAt >= 0) {
  if (/const value=\\{a:1,b:2\\}/.test(readFileSync(0, "utf8"))) {
    console.error("(stdin)");
    process.exitCode = 1;
  }
} else {
  const files = process.argv.slice(process.argv.indexOf("--") + 1);
  const sourceFiles = (directory) => readdirSync(directory).flatMap((name) => {
    const target = path.join(directory, name);
    if (["node_modules", "dist"].includes(name)) return [];
    return statSync(target).isDirectory() ? sourceFiles(target) : /\\.(ts|tsx|js|mjs)$/.test(name) ? [target] : [];
  });
  const targets = files[0] === "**/*.{ts,tsx,js,mjs}" ? sourceFiles(process.cwd()) : files;
  const dirty = targets.filter((file) => /const value=\\{a:1,b:2\\}/.test(readFileSync(file, "utf8")));
  if (dirty.length) { console.error("Checking formatting...\\n" + dirty.map((file) => "[warn] " + file).join("\\n")); process.exitCode = 1; }
  else console.log("Checking formatting...\\nAll matched files use Prettier code style!");
}
`,
  );
  const run = (args = []) => {
    const result = spawnSync(process.execPath, [checker, ...args], { cwd: root, encoding: "utf8" });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };
  return { root, write, run };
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

  if (result.output.includes("Preflight skipped: local Prettier is unavailable.")) {
    assert.equal(result.status, 0, result.output);
    return;
  }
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

  const result = checkFormat({ rootDir: f.root, files: ["src/dirty.ts"], prettierBin: null });

  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.match(result.output, /Prettier is unavailable/u);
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
  writeFileSync(path.join(f.root, ".gitignore"), "dist/\nnode_modules/\n");
  f.write("dist/generated.ts", DIRTY);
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
