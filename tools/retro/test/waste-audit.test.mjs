// harness-test-tier: fast
import assert from "node:assert/strict";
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
import { auditTaskWaste, formatWasteAuditMarkdown } from "../waste-audit.mjs";
import { runCli } from "../cli.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "retro-waste-audit-"));
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

function fixtureLedger(root) {
  const task = path.join(root, "task_aaaaaaaaaaaaaaaaaaaaaaaaaa-demo");
  mkdirSync(path.join(task, "reviews"), { recursive: true });
  writeFileSync(path.join(task, "INDEX.md"), "---\nlifecycle:\n  status: active\n---\n", "utf8");
  writeJson(path.join(task, "artifacts", "dispatches", "dispatch_111111111111111111111111.json"), {
    schema: "runtime-dispatch/v1",
    startedAt: "2026-12-03T00:00:00.000Z",
    endedAt: "2026-12-03T00:00:01.000Z",
    outcome: "succeeded",
    exitCode: 0,
    attemptIndex: 0,
  });
  mkdirSync(path.join(task, "artifacts", "dispatches", "dispatch_111111111111111111111111"), { recursive: true });
  writeFileSync(
    path.join(task, "artifacts", "dispatches", "dispatch_111111111111111111111111", "stream.jsonl"),
    `${JSON.stringify({
      schema: "runtime-dispatch-stream/v1",
      kind: "runtime_metrics",
      inputTokens: 70,
      outputTokens: 30,
      totalTokens: 100,
      usageUnavailable: false,
    })}\n`,
    "utf8",
  );
  writeJson(path.join(task, "artifacts", "dispatches", "dispatch_222222222222222222222222.json"), {
    schema: "runtime-dispatch/v1",
    startedAt: "2026-12-03T00:00:02.000Z",
    endedAt: "2026-12-03T00:00:02.500Z",
    outcome: "failed",
    exitCode: 1,
    attemptIndex: 1,
  });
  mkdirSync(path.join(task, "artifacts", "dispatches", "dispatch_222222222222222222222222"), { recursive: true });
  writeFileSync(
    path.join(task, "artifacts", "dispatches", "dispatch_222222222222222222222222", "stream.jsonl"),
    '{"kind":"provider_event"}\nnot-json\n',
    "utf8",
  );
  for (const id of ["a", "b"]) {
    writeFileSync(
      path.join(task, "reviews", `${id}.md`),
      "# Review\n- Reviewed at: 2026-12-04T00:00:00.000Z\n- Verdict: changes_requested\n\n" +
        "Repeated contract schema acceptance requirement, repeated scan, and flaky rerun.\n",
      "utf8",
    );
  }
  writeFileSync(
    path.join(task, "reviews", "approved.md"),
    "# Review\n- Reviewed at: 2026-12-04T00:00:00.000Z\n- Verdict: approved\n\nRepeated format heading section.\n",
    "utf8",
  );
}

test("waste audit measures retry duration and tokens, classifies repeated themes, and proposes a static gate", () => {
  const root = makeTempDir();
  try {
    fixtureLedger(root);
    const options = { now: "2026-12-05T00:00:00.000Z", days: 7 };
    const result = auditTaskWaste(root, options);
    assert.equal(result.schema, "retro-waste-audit/v1");
    assert.equal(result.source.scannedDispatches, 2);
    assert.equal(result.rework.totalReworkRounds, 2, "both distinct changes-requested reviews count as rework rounds");
    assert.equal(result.rework.topTasks[0].reworkDurationShare, 0.3333);
    assert.equal(result.rework.topTasks[0].totalTokens, 100);
    assert.equal(
      result.rework.topTasks[0].reworkTokenShare,
      null,
      "unknown retry telemetry must not be reported as zero waste",
    );
    assert.equal(result.tokenWaste.attributableDispatchTokens, 100);
    assert.equal(result.tokenWaste.outputTokens, 30);
    assert.equal(result.highCostLowOutput[0].tokenOutputRatio, 0.3);
    assert.equal(result.tokenWaste.missingTelemetrySources, 1);
    assert.equal(result.limitations.streamTruncatedCount, 1);
    assert.deepEqual(result.repeatedReviewThemes, [
      { theme: "contract", count: 2 },
      { theme: "repeated_exploration", count: 2 },
      { theme: "test_retry", count: 2 },
    ]);
    assert.deepEqual(
      result.proposals.map(({ theme, target }) => [theme, target]),
      [
        ["contract", "static-gate"],
        ["repeated_exploration", "template-or-skill"],
        ["test_retry", "inspection-threshold"],
      ],
    );
    assert.equal(result.idle.failedDispatches, 1);
    assert.deepEqual(result, auditTaskWaste(root, options), "same snapshot and timestamp must produce stable output");
    const markdown = formatWasteAuditMarkdown(result);
    assert.match(markdown, /static-gate: contract \(2\)/u);
    assert.doesNotMatch(markdown, /task_aaaaaaaa/u, "task ids must not be emitted in reports");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing token fields degrade to missing_telemetry and CLI emits JSON and Markdown to requested paths", async () => {
  const root = makeTempDir();
  try {
    const ledgerRoot = path.join(root, "ledger");
    fixtureLedger(ledgerRoot);
    const outputJson = path.join(root, "out", "audit.json");
    const outputMarkdown = path.join(root, "out", "audit.md");
    const lines = [];
    const status = await runCli(
      [
        "waste",
        "--tasks-root",
        ledgerRoot,
        "--days",
        "7",
        "--now",
        "2026-12-05T00:00:00.000Z",
        "--out",
        outputJson,
        "--markdown",
        outputMarkdown,
      ],
      { stdout: (line) => lines.push(line), stderr: (line) => assert.fail(line) },
    );
    assert.equal(status, 0);
    const report = JSON.parse(readFileSync(outputJson, "utf8"));
    assert.equal(report.tokenWaste.telemetryCoverage, "partial");
    assert.match(readFileSync(outputMarkdown, "utf8"), /Rule distillation proposals/u);
    assert.equal(JSON.parse(lines.join("\n")).schema, "retro-waste-audit/v1");
    const rejected = await runCli(
      ["waste", "--tasks-root", ledgerRoot, "--out", path.join(ledgerRoot, "report.json")],
      { stdout: () => {}, stderr: (line) => assert.match(line, /outside --tasks-root/u) },
    );
    assert.equal(rejected, 2, "output paths inside the source ledger must be rejected");
    const trackedRepositoryTarget = path.resolve("tools/retro/waste-audit-report.json");
    const trackedRepositoryMarkdown = path.resolve("tools/retro/waste-audit-report.md");
    const rejectedTrackedOutput = await runCli(
      ["waste", "--tasks-root", ledgerRoot, "--out", trackedRepositoryTarget],
      { stdout: () => {}, stderr: (line) => assert.match(line, /outside the repository/u) },
    );
    const rejectedTrackedMarkdown = await runCli(
      ["waste", "--tasks-root", ledgerRoot, "--markdown", trackedRepositoryMarkdown],
      { stdout: () => {}, stderr: (line) => assert.match(line, /outside the repository/u) },
    );
    assert.equal(rejectedTrackedOutput, 2, "JSON outputs in tracked repository directories must be rejected");
    assert.equal(rejectedTrackedMarkdown, 2, "Markdown outputs in tracked repository directories must be rejected");
    assert.equal(existsSync(trackedRepositoryTarget), false, "rejected output paths must not be created");
    assert.equal(existsSync(trackedRepositoryMarkdown), false, "rejected Markdown paths must not be created");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid time windows and absent task roots fail without writing ledger data", () => {
  assert.throws(() => auditTaskWaste("missing-task-ledger", { days: 0 }), /Tasks directory not found/u);
  const root = makeTempDir();
  try {
    assert.throws(() => auditTaskWaste(root, { days: 0 }), /positive integer/u);
    assert.throws(() => auditTaskWaste(root, { now: "invalid" }), /Invalid audit timestamp/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("report destinations cannot write into the ledger through filesystem aliases", async () => {
  const root = makeTempDir();
  try {
    const ledger = path.join(root, "ledger");
    const alias = path.join(root, "alias");
    const ledgerFile = path.join(ledger, "existing.txt");
    const hardLink = path.join(root, "hard-link.md");
    const jsonTarget = path.join(alias, "missing-parent", "report.json");
    mkdirSync(ledger);
    writeFileSync(ledgerFile, "original", "utf8");
    symlinkSync(ledger, alias, "junction");
    linkSync(ledgerFile, hardLink);

    const stdout = () => assert.fail("a rejected destination must not emit a report");
    assert.equal(
      await runCli(["waste", "--tasks-root", ledger, "--out", jsonTarget], {
        stdout,
        stderr: (line) => assert.match(line, /outside --tasks-root/u),
      }),
      2,
    );
    assert.equal(
      await runCli(["waste", "--tasks-root", ledger, "--markdown", hardLink], {
        stdout,
        stderr: (line) => assert.match(line, /single hard link/u),
      }),
      2,
    );
    assert.equal(existsSync(path.dirname(jsonTarget)), false);
    assert.equal(readFileSync(ledgerFile, "utf8"), "original");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
