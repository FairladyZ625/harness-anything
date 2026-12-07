// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  auditRunTranscriptLeaks,
  computeByteBudgetReport,
  createBlindPacket,
  evaluateAblationScorecard,
  formatScorecardMarkdown,
  median,
  runCli,
  sanitizeDiff,
} from "./ablate-agent-text.mjs";

test("sanitizeDiff strips SHAs, author/date headers, branches, worktrees, and arm markers", () => {
  const raw = [
    "commit 65302c890d2dd46a96be6b9cded44217f3ed3606",
    "Author: Alice <alice@example.com>",
    "Date:   Mon Dec 7 15:00:00 2026 +0800",
    "index 1234567..89abcdef 100644",
    "// built in .worktrees/task_35e4670850f1a2700e0d0d105d on origin/task_35e4670850f1a2700e0d0d105d",
    "// Arm A ablation_full_pack run for task_35e4670850f1a2700e0d0d105d",
    "+export const answer = 42;",
  ].join("\n");

  const { sanitizedDiff, redactionsCount } = sanitizeDiff(raw, { redactPatterns: ["SECRET_MARKER"] });
  assert.ok(redactionsCount >= 6);
  assert.doesNotMatch(sanitizedDiff, /65302c890/u);
  assert.doesNotMatch(sanitizedDiff, /Author:/u);
  assert.doesNotMatch(sanitizedDiff, /Date:/u);
  assert.doesNotMatch(sanitizedDiff, /task_35e4670850f1a2700e0d0d105d/u);
  assert.doesNotMatch(sanitizedDiff, /origin\//u);
  assert.doesNotMatch(sanitizedDiff, /Arm A/u);
  assert.doesNotMatch(sanitizedDiff, /ablation_full_pack/u);
  assert.match(sanitizedDiff, /\+export const answer = 42;/u);
});

test("createBlindPacket deterministically shuffles and keeps blindPacket free of arm metadata", () => {
  const runs = [
    {
      runId: "r-a1",
      benchmarkId: "BM-1",
      arm: "A",
      repeat: 1,
      diffText: "+// Arm A\n+const x = 1;",
      probeOutput: "pass",
    },
    {
      runId: "r-b1",
      benchmarkId: "BM-1",
      arm: "B",
      repeat: 1,
      diffText: "+// Arm B\n+const x = 2;",
      probeOutput: "pass",
    },
    {
      runId: "r-c1",
      benchmarkId: "BM-1",
      arm: "C",
      repeat: 1,
      diffText: "+// Arm C\n+const x = 3;",
      probeOutput: "pass",
    },
  ];

  const first = createBlindPacket(runs, { seed: "fixed-seed-42" });
  const second = createBlindPacket(runs, { seed: "fixed-seed-42" });
  assert.deepEqual(first, second);
  assert.equal(first.blindPacket.itemCount, 3);
  assert.deepEqual(
    first.blindPacket.items.map((i) => i.blindId),
    ["BLIND-01", "BLIND-02", "BLIND-03"],
  );
  const serializedPacket = JSON.stringify(first.blindPacket);
  assert.doesNotMatch(serializedPacket, /r-a1|r-b1|r-c1|Arm A|Arm B|Arm C/u);
  assert.equal(Object.keys(first.sealedKey.mapping).length, 3);
});

test("auditRunTranscriptLeaks detects forbidden file opens and missing expected files", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ablate-leak-test-"));
  try {
    mkdirSync(path.join(tmpDir, "skills", "self-iteration"), { recursive: true });
    mkdirSync(path.join(tmpDir, "skills", "preset-creator"), { recursive: true });
    writeFileSync(path.join(tmpDir, "skills", "self-iteration", "SKILL.md"), "# self-iteration\n", "utf8");
    writeFileSync(path.join(tmpDir, "skills", "preset-creator", "SKILL.md"), "# preset-creator\n", "utf8");

    const cleanDir = path.join(tmpDir, "transcripts-clean");
    const leakedDir = path.join(tmpDir, "transcripts-leaked");
    mkdirSync(cleanDir, { recursive: true });
    mkdirSync(leakedDir, { recursive: true });

    const now = "2026-12-07T08:00:00.000Z";
    const mkDispatchJsonl = (dispatchId, filePath) =>
      [
        {
          schema: "runtime-dispatch-stream/v1",
          kind: "dispatch",
          dispatchId,
          instanceId: "agy-yr",
          startedAt: now,
        },
        {
          schema: "runtime-dispatch-stream/v1",
          kind: "provider_event",
          occurredAt: now,
          event: {
            event: "step_update",
            step_update: {
              step_index: 1,
              state: "DONE",
              step_type: "tool",
              tool_name: "read_file",
              tool_info: { parameters: { Path: filePath } },
            },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n";

    writeFileSync(path.join(cleanDir, "run.jsonl"), mkDispatchJsonl("d-clean", path.join(tmpDir, "README.md")), "utf8");
    writeFileSync(
      path.join(leakedDir, "run.jsonl"),
      mkDispatchJsonl("d-leaked", path.join(tmpDir, "skills", "self-iteration", "SKILL.md")),
      "utf8",
    );

    const cleanAudit = auditRunTranscriptLeaks({
      rootDir: tmpDir,
      transcriptDir: cleanDir,
      arm: "C",
      forbiddenPaths: ["skills/self-iteration/SKILL.md"],
      now,
    });
    assert.equal(cleanAudit.verdict, "clean");
    assert.equal(cleanAudit.leakedFiles.length, 0);

    const leakedAudit = auditRunTranscriptLeaks({
      rootDir: tmpDir,
      transcriptDir: leakedDir,
      arm: "C",
      forbiddenPaths: ["skills/self-iteration/SKILL.md"],
      expectedPaths: ["skills/preset-creator/SKILL.md"],
      now,
    });
    assert.equal(leakedAudit.verdict, "leaked");
    assert.deepEqual(leakedAudit.leakedFiles, [{ path: "skills/self-iteration/SKILL.md", openCount: 1 }]);
    assert.deepEqual(leakedAudit.missingExpectedFiles, ["skills/preset-creator/SKILL.md"]);

    const exitCode = runCli([
      "audit-leaks",
      "--root",
      tmpDir,
      "--transcript-dir",
      leakedDir,
      "--arm",
      "C",
      "--forbidden",
      "skills/self-iteration/SKILL.md",
    ]);
    assert.equal(exitCode, 2);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("evaluateAblationScorecard filters leaked runs, applies pre-registered threshold, and enforces RJ2 B-class immunity", () => {
  const runs = [
    { runId: "a1", benchmarkId: "BM-1", arm: "A", repeat: 1, diffText: "a1" },
    { runId: "a2", benchmarkId: "BM-1", arm: "A", repeat: 2, diffText: "a2" },
    { runId: "a3", benchmarkId: "BM-1", arm: "A", repeat: 3, diffText: "a3" },
    { runId: "b1", benchmarkId: "BM-1", arm: "B", repeat: 1, diffText: "b1" },
    { runId: "b2", benchmarkId: "BM-1", arm: "B", repeat: 2, diffText: "b2" },
    { runId: "b3", benchmarkId: "BM-1", arm: "B", repeat: 3, diffText: "b3" },
    { runId: "c1", benchmarkId: "BM-1", arm: "C", repeat: 1, diffText: "c1" },
    { runId: "c2", benchmarkId: "BM-1", arm: "C", repeat: 2, diffText: "c2" },
    { runId: "c3", benchmarkId: "BM-1", arm: "C", repeat: 3, diffText: "c3" },
  ];
  const { sealedKey } = createBlindPacket(runs, { seed: "score-seed" });
  const runToBlind = Object.fromEntries(Object.entries(sealedKey.mapping).map(([b, m]) => [m.runId, b]));

  // Arm A median = 82 (clean), Arm B median = 80 (clean), Arm C median = 70 (c3 is leaked with 99 and excluded!)
  const judgeScores = [
    { blindId: runToBlind.a1, judgeScore: 42 },
    { blindId: runToBlind.a2, judgeScore: 42 },
    { blindId: runToBlind.a3, judgeScore: 40 },
    { blindId: runToBlind.b1, judgeScore: 40 },
    { blindId: runToBlind.b2, judgeScore: 40 },
    { blindId: runToBlind.b3, judgeScore: 38 },
    { blindId: runToBlind.c1, judgeScore: 30 },
    { blindId: runToBlind.c2, judgeScore: 30 },
    { blindId: runToBlind.c3, judgeScore: 59 },
  ];
  const probeResults = Object.fromEntries(runs.map((r) => [r.runId, { passRate: 1.0, probeScore: 25, gateScore: 15 }]));
  const leakAudits = {
    a1: { verdict: "clean", openedFiles: [{ path: "skills/domain-helper/SKILL.md" }] },
    a2: { verdict: "clean", openedFiles: [{ path: "skills/domain-helper/SKILL.md" }] },
    a3: { verdict: "clean", openedFiles: [] },
    c3: { verdict: "leaked", openedFiles: [{ path: "skills/self-iteration/SKILL.md" }] },
  };

  const scorecard = evaluateAblationScorecard({
    sealedKey,
    judgeScores,
    probeResults,
    leakAudits,
    candidates: [
      { path: "skills/self-iteration/SKILL.md", abClass: "A", bytes: 8038, armScope: "A_vs_B" },
      { path: "skills/domain-helper/SKILL.md", abClass: "A", bytes: 3200, armScope: "B_vs_C" },
      { path: "harness/skills/data-migration-review/SKILL.md", abClass: "B", bytes: 4132, armScope: "A_vs_B" },
    ],
  });

  const bm1 = scorecard.benchmarks[0];
  assert.equal(bm1.arms.A.medianComposite, 82);
  assert.equal(bm1.arms.B.medianComposite, 80);
  assert.equal(bm1.arms.C.medianComposite, 70);
  assert.equal(bm1.arms.C.leakedRuns, 1);
  assert.equal(bm1.comparisons.A_vs_B.verdict, "prune");
  assert.equal(bm1.comparisons.B_vs_C.verdict, "retain");

  const byPath = Object.fromEntries(scorecard.candidateVerdicts.map((v) => [v.path, v]));
  assert.equal(byPath["skills/self-iteration/SKILL.md"].verdict, "prune");
  assert.equal(byPath["skills/domain-helper/SKILL.md"].verdict, "retain");
  assert.equal(byPath["harness/skills/data-migration-review/SKILL.md"].verdict, "immune_b_class");
  assert.equal(scorecard.summary.bClassImmuneCount, 1);
  assert.equal(scorecard.summary.totalPruneBytes, 8038);

  const md = formatScorecardMarkdown(scorecard);
  assert.match(md, /immune_b_class/u);
  assert.match(md, /BM-1/u);
});

test("computeByteBudgetReport tracks byte deltas and flags over-budget A-class files only", () => {
  const before = [
    { path: "skills/dup/SKILL.md", isMarkdown: true, abClass: "A", bytes: 10000, lines: 220 },
    { path: "skills/big-b/SKILL.md", isMarkdown: true, abClass: "B", bytes: 20000, lines: 400 },
  ];
  const after = [
    { path: "skills/dup/SKILL.md", isMarkdown: true, abClass: "A", bytes: 7000, lines: 180 },
    { path: "skills/big-b/SKILL.md", isMarkdown: true, abClass: "B", bytes: 20000, lines: 400 },
  ];
  const report = computeByteBudgetReport(before, after);
  assert.equal(report.deltaBytes, -3000);
  assert.equal(report.changedFiles.length, 1);
  assert.equal(report.overBudget.length, 1);
  assert.equal(report.overBudget[0].path, "skills/dup/SKILL.md");
  assert.equal(median([10, 30, 20]), 20);
  assert.equal(median([10, 20, 30, 40]), 25);
});
