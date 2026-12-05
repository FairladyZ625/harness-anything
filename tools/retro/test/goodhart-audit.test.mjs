// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditGoodhart, formatGoodhartAuditMarkdown } from "../goodhart-audit.mjs";
import { runCli } from "../cli.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "retro-goodhart-audit-"));
}

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(root, message, date) {
  git(root, "add", "--all");
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", message],
    {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      stdio: "ignore",
    },
  );
}

function write(filePath, contents) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents, "utf8");
}

test("Goodhart audit finds added exemptions, skip growth, assertion loss, reverts and rejected-review hotspots", () => {
  const root = makeTempDir();
  try {
    git(root, "init", "--quiet");
    write(path.join(root, "tools/gates/threshold-allowlist.json"), '{\n  "allowed": []\n}\n');
    write(path.join(root, "packages/worker/src/runner.ts"), "export const run = () => true;\n");
    write(
      path.join(root, "packages/worker/test/runner.test.ts"),
      "import assert from 'node:assert/strict';\ntest('works', () => { assert.equal(true, true); });\n",
    );
    commit(root, "initial", "2026-12-01T00:00:00.000Z");

    write(path.join(root, "tools/gates/threshold-allowlist.json"), '{\n  "allowed": ["packages/worker/**"]\n}\n');
    write(
      path.join(root, "packages/worker/test/runner.test.ts"),
      "import assert from 'node:assert/strict';\ntest.skip('works', () => {});\n",
    );
    write(path.join(root, "packages/worker/src/runner.ts"), "export const run = () => false;\n");
    commit(root, "relax gate and weaken test", "2026-12-02T00:00:00.000Z");

    write(path.join(root, "packages/worker/src/runner.ts"), "export const run = () => true;\n");
    commit(root, 'Revert "task_aaaaaaaaaaaaaaaaaaaaaaaaaa E:\\Users\\fixture\\private"', "2026-12-03T00:00:00.000Z");

    const tasks = path.join(root, "ledger/tasks");
    write(
      path.join(tasks, "task_demo/reviews/review.md"),
      "- Reviewed at: 2026-12-04T00:00:00.000Z\n- Verdict: changes_requested\n\nPlease revise packages/worker/src/runner.ts.\n",
    );
    const options = { days: 3, now: "2026-12-05T00:00:00.000Z", tasksRoot: tasks };
    const report = auditGoodhart(root, options);
    assert.equal(report.goodhart.status, "signal");
    assert.equal(report.goodhart.gateConfigFileChanges, 1);
    assert.equal(report.goodhart.addedExceptions, 1);
    assert.equal(report.goodhart.addedSkips, 1);
    assert.equal(report.goodhart.removedAssertions, 1);
    assert.equal(report.moduleOscillation.hotModules[0].module, "packages/worker");
    assert.equal(report.moduleOscillation.hotModules[0].revertCommits, 1);
    assert.equal(report.moduleOscillation.hotModules[0].rejectedReviews, 1);
    assert.doesNotMatch(
      JSON.stringify(report),
      /task_aaaaaaaa|E:\\Users\\fixture/u,
      "report evidence must redact internal ids and local paths",
    );
    assert.deepEqual(report, auditGoodhart(root, options), "fixed timestamps produce deterministic reports");
    assert.match(formatGoodhartAuditMarkdown(report), /removed assertions: 1/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("empty history windows degrade to a clear report and invalid windows fail", () => {
  const root = makeTempDir();
  try {
    git(root, "init", "--quiet");
    write(path.join(root, "README.md"), "empty window fixture\n");
    commit(root, "old", "2026-01-01T00:00:00.000Z");
    const report = auditGoodhart(root, {
      days: 1,
      now: "2026-12-05T00:00:00.000Z",
      tasksRoot: path.join(root, "missing"),
    });
    assert.equal(report.source.scannedCommits, 0);
    assert.equal(report.goodhart.status, "clear");
    assert.deepEqual(report.moduleOscillation.hotModules, []);
    assert.throws(() => auditGoodhart(root, { days: 0 }), /positive integer/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Goodhart CLI emits JSON and Markdown and rejects repository and ledger destinations", async () => {
  const root = makeTempDir();
  const outside = makeTempDir();
  try {
    git(root, "init", "--quiet");
    write(path.join(root, "README.md"), "fixture\n");
    commit(root, "init", "2026-12-04T00:00:00.000Z");
    const tasks = path.join(root, "ledger/tasks");
    mkdirSync(tasks, { recursive: true });
    const ledgerFile = path.join(tasks, "existing.txt");
    write(ledgerFile, "ledger input");
    const ledgerHardLink = path.join(outside, "ledger-link.txt");
    linkSync(ledgerFile, ledgerHardLink);
    const repositoryAlias = path.join(outside, "repository-alias");
    symlinkSync(root, repositoryAlias, "junction");
    const jsonPath = path.join(outside, "audit.json");
    const markdownPath = path.join(outside, "audit.md");
    const lines = [];
    assert.equal(
      await runCli(
        [
          "goodhart",
          "--repo-root",
          root,
          "--tasks-root",
          tasks,
          "--now",
          "2026-12-05T00:00:00.000Z",
          "--out",
          jsonPath,
          "--markdown",
          markdownPath,
        ],
        {
          stdout: (line) => lines.push(line),
          stderr: (line) => assert.fail(line),
        },
      ),
      0,
    );
    assert.equal(JSON.parse(readFileSync(jsonPath, "utf8")).schema, "retro-goodhart-audit/v1");
    assert.match(readFileSync(markdownPath, "utf8"), /Module rework hotspots/u);
    assert.equal(JSON.parse(lines.join("\n")).schema, "retro-goodhart-audit/v1");
    const repositoryTarget = path.join(root, "report.json");
    assert.equal(
      await runCli(["goodhart", "--repo-root", root, "--tasks-root", tasks, "--out", repositoryTarget], {
        stdout: () => assert.fail("blocked destination must not report success"),
        stderr: (line) => assert.match(line, /outside the repository/u),
      }),
      2,
    );
    assert.equal(
      await runCli(["goodhart", "--repo-root", root, "--tasks-root", tasks, "--out", path.join(tasks, "report.json")], {
        stdout: () => assert.fail("blocked destination must not report success"),
        stderr: (line) => assert.match(line, /outside --tasks-root/u),
      }),
      2,
    );
    assert.equal(
      await runCli(
        [
          "goodhart",
          "--repo-root",
          root,
          "--tasks-root",
          tasks,
          "--out",
          path.join(repositoryAlias, "alias-report.json"),
        ],
        {
          stdout: () => assert.fail("symlink alias must not report success"),
          stderr: (line) => assert.match(line, /outside the repository/u),
        },
      ),
      2,
    );
    assert.equal(
      await runCli(["goodhart", "--repo-root", root, "--tasks-root", tasks, "--markdown", ledgerHardLink], {
        stdout: () => assert.fail("hard-link destination must not report success"),
        stderr: (line) => assert.match(line, /single hard link/u),
      }),
      2,
    );
    assert.equal(existsSync(repositoryTarget), false);
    assert.equal(existsSync(path.join(root, "alias-report.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
