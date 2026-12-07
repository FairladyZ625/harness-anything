#!/usr/bin/env node
/**
 * Offline blind ablation packet sanitizer, transcript leak auditor,
 * pre-registered threshold evaluator (with B-class RJ2 immunity guard),
 * and byte/line budget reporter for Agent instruction/standard/skill texts.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { auditAgentTextUsage, inventoryAgentTextTargets } from "./audit-agent-text-usage.mjs";

const DEFAULT_RETENTION_THRESHOLD = 5.0;
const DEFAULT_MIN_OPEN_RATE = 2 / 3;
const DEFAULT_BUDGET_LIMITS = {
  skillMaxLines: 150,
  skillMaxBytes: 6144,
  standardMaxLines: 120,
  standardMaxBytes: 5120,
};

function normalizeSlashes(value) {
  return String(value).replaceAll("\\", "/");
}

function deterministicScore(seed, key) {
  const digest = createHash("sha256").update(String(seed)).update("\0").update(String(key)).digest();
  return digest.readUInt32BE(0);
}

/**
 * Strip branch names, commit SHAs, author/date headers, worktree paths,
 * and arm/ablation identity markers from a diff or probe output so a blind
 * judge cannot infer which experimental arm produced the artifact.
 */
export function sanitizeDiff(diffText, options = {}) {
  const extraPatterns = Array.isArray(options.redactPatterns) ? options.redactPatterns : [];
  let redactionsCount = 0;

  const replaceCounted = (text, pattern, replacement) =>
    text.replace(pattern, (...args) => {
      redactionsCount += 1;
      return typeof replacement === "function" ? replacement(...args) : replacement;
    });

  const lines = String(diffText).replaceAll("\r\n", "\n").split("\n");
  const filteredLines = [];

  for (const line of lines) {
    if (/^(?:Author|AuthorDate|Commit|CommitDate|Date):\s+/u.test(line)) {
      redactionsCount += 1;
      continue;
    }
    let out = line;
    out = replaceCounted(out, /^commit\s+[0-9a-f]{7,40}\b.*$/iu, "commit <REDACTED_SHA>");
    out = replaceCounted(out, /^index\s+[0-9a-f]{7,40}\.\.[0-9a-f]{7,40}(\s+\d+)?$/iu, "index <REDACTED>..<REDACTED>");
    out = replaceCounted(out, /\.worktrees\/[^\s/"'`]+/gu, ".worktrees/<REDACTED_WORKTREE>");
    out = replaceCounted(out, /\btask_[0-9a-f]{12,}\b/giu, "<REDACTED_TASK>");
    out = replaceCounted(out, /\b(?:refs\/heads\/|origin\/|codex\/)[^\s"'`),;]+/gu, "<REDACTED_BRANCH>");
    out = replaceCounted(out, /\b(?:arm[-_\s]?[ABC]|ablation[-_][a-z0-9_-]+)\b/giu, "<REDACTED_ARM>");
    for (const pattern of extraPatterns) {
      const regex = pattern instanceof RegExp ? pattern : new RegExp(pattern, "gu");
      out = replaceCounted(out, regex, "<REDACTED_CUSTOM>");
    }
    filteredLines.push(out);
  }

  return {
    sanitizedDiff: filteredLines.join("\n"),
    redactionsCount,
  };
}

/**
 * Deterministically shuffle and blind experimental runs into a judge-facing
 * blind packet and a separately sealed unblinding key.
 */
export function createBlindPacket(runs, options = {}) {
  const seed = options.seed ?? "ablation-v1";
  const ranked = runs.map((run, index) => ({
    run,
    rank: deterministicScore(seed, `${run.benchmarkId ?? ""}|${run.runId ?? index}|${run.arm ?? ""}|${run.repeat ?? ""}`),
    index,
  }));
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);

  const items = [];
  const mapping = {};
  for (let i = 0; i < ranked.length; i += 1) {
    const { run } = ranked[i];
    const blindId = `BLIND-${String(i + 1).padStart(2, "0")}`;
    const diffResult = sanitizeDiff(run.diffText ?? "", options);
    const probeResult = sanitizeDiff(run.probeOutput ?? "", options);
    items.push({
      blindId,
      benchmarkId: run.benchmarkId ?? "default",
      sanitizedDiff: diffResult.sanitizedDiff,
      sanitizedProbeOutput: probeResult.sanitizedDiff,
      redactionsCount: diffResult.redactionsCount + probeResult.redactionsCount,
    });
    mapping[blindId] = {
      runId: run.runId,
      benchmarkId: run.benchmarkId ?? "default",
      arm: run.arm,
      repeat: run.repeat ?? null,
    };
  }

  return {
    blindPacket: {
      schema: "agent-text-blind-packet/v1",
      itemCount: items.length,
      items,
    },
    sealedKey: {
      schema: "agent-text-blind-key/v1",
      seed,
      mapping,
    },
  };
}

/**
 * Audit a run's transcript directory for forbidden agent-text leaks and
 * verify whether expected arm texts were actually opened by the agent.
 */
export function auditRunTranscriptLeaks(options) {
  const {
    rootDir,
    transcriptDir,
    arm,
    forbiddenPaths = [],
    expectedPaths = [],
    days = 3650,
    now,
  } = options;

  const forbiddenSet = new Set(forbiddenPaths.map(normalizeSlashes));
  const expectedSet = new Set(expectedPaths.map(normalizeSlashes));
  const report = auditAgentTextUsage({
    rootDir,
    transcriptDirs: [transcriptDir],
    days,
    now,
  });

  const openedFiles = [];
  const leakedFiles = [];
  const openedSet = new Set();

  for (const entry of report.items) {
    const normPath = normalizeSlashes(entry.path);
    if (entry.openCount > 0) {
      openedSet.add(normPath);
      openedFiles.push({
        path: normPath,
        openCount: entry.openCount,
        sessionCount: entry.openSessionCount ?? 0,
      });
      if (forbiddenSet.has(normPath)) {
        leakedFiles.push({
          path: normPath,
          openCount: entry.openCount,
        });
      }
    }
  }

  const missingExpectedFiles = [...expectedSet].filter((p) => !openedSet.has(p)).sort((a, b) => a.localeCompare(b, "en"));

  return {
    schema: "agent-text-leak-audit/v1",
    arm: arm ?? "unknown",
    transcriptDir: normalizeSlashes(path.resolve(transcriptDir)),
    sessionsAudited: report.transcriptSummary.deduplicatedSessions,
    verdict: leakedFiles.length > 0 ? "leaked" : "clean",
    openedFiles,
    leakedFiles,
    expectedOpenCount: expectedSet.size - missingExpectedFiles.length,
    expectedTotalCount: expectedSet.size,
    missingExpectedFiles,
  };
}

export function median(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarizeArm(armRuns) {
  const clean = armRuns.filter((r) => r.leakVerdict !== "leaked");
  const leaked = armRuns.filter((r) => r.leakVerdict === "leaked");
  const composites = clean.map((r) => r.compositeScore).filter((v) => Number.isFinite(v));
  const probeRates = clean.map((r) => r.probePassRate).filter((v) => Number.isFinite(v));
  return {
    totalRuns: armRuns.length,
    cleanRuns: clean.length,
    leakedRuns: leaked.length,
    medianComposite: median(composites),
    medianProbePassRate: median(probeRates),
    runs: clean.map((r) => ({
      runId: r.runId,
      blindId: r.blindId,
      repeat: r.repeat,
      compositeScore: r.compositeScore,
      probePassRate: r.probePassRate,
    })),
  };
}

function evaluatePairwiseComparison(largerStats, smallerStats, openRate, threshold, minOpenRate) {
  if (largerStats.cleanRuns === 0 || smallerStats.cleanRuns === 0) {
    return { verdict: "insufficient_data", deltaMedian: null, reason: "Missing clean runs for one or both arms." };
  }
  const deltaMedian = Number((largerStats.medianComposite - smallerStats.medianComposite).toFixed(2));
  const probeNonRegression = largerStats.medianProbePassRate >= smallerStats.medianProbePassRate;
  const openSufficient = openRate === null || openRate >= minOpenRate;

  if (deltaMedian >= threshold && probeNonRegression && openSufficient) {
    return {
      verdict: "retain",
      deltaMedian,
      reason: `Median delta +${deltaMedian} >= +${threshold}, probe pass rate non-regressing, and open rate sufficient.`,
    };
  }
  const reasons = [];
  if (deltaMedian < threshold) reasons.push(`median delta ${deltaMedian} < +${threshold}`);
  if (!probeNonRegression) reasons.push("probe pass rate regressed");
  if (!openSufficient) reasons.push(`delta text open rate ${openRate.toFixed(2)} < ${minOpenRate.toFixed(2)}`);
  return {
    verdict: "prune",
    deltaMedian,
    reason: `Failed pre-registered retention gate: ${reasons.join("; ")}.`,
  };
}

/**
 * Unblind judge scores, filter leaked runs, compute per-arm medians,
 * evaluate pre-registered retention thresholds, and enforce RJ2 B-class immunity.
 */
export function evaluateAblationScorecard(input) {
  const {
    sealedKey,
    judgeScores = [],
    probeResults = {},
    leakAudits = {},
    candidates = [],
    retentionThreshold = DEFAULT_RETENTION_THRESHOLD,
    minOpenRate = DEFAULT_MIN_OPEN_RATE,
  } = input;

  const mapping = sealedKey?.mapping ?? {};
  const byBenchmark = new Map();

  for (const scoreRow of judgeScores) {
    const meta = mapping[scoreRow.blindId];
    if (!meta) throw new Error(`Unknown blindId in judgeScores: ${scoreRow.blindId}`);
    const probe = probeResults[meta.runId] ?? { passRate: 0, probeScore: 0, gateScore: 0 };
    const leak = leakAudits[meta.runId] ?? { verdict: "clean", openedFiles: [] };
    const compositeScore = Number(
      ((probe.probeScore ?? 0) + (probe.gateScore ?? 0) + (scoreRow.judgeScore ?? 0)).toFixed(2),
    );
    const enriched = {
      runId: meta.runId,
      blindId: scoreRow.blindId,
      benchmarkId: meta.benchmarkId,
      arm: meta.arm,
      repeat: meta.repeat,
      compositeScore,
      probePassRate: probe.passRate ?? 0,
      leakVerdict: leak.verdict ?? "clean",
      openedPaths: new Set((leak.openedFiles ?? []).map((f) => normalizeSlashes(f.path))),
    };
    if (!byBenchmark.has(meta.benchmarkId)) byBenchmark.set(meta.benchmarkId, []);
    byBenchmark.get(meta.benchmarkId).push(enriched);
  }

  const benchmarks = [];
  for (const [benchmarkId, runs] of [...byBenchmark.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"))) {
    const armA = summarizeArm(runs.filter((r) => r.arm === "A"));
    const armB = summarizeArm(runs.filter((r) => r.arm === "B"));
    const armC = summarizeArm(runs.filter((r) => r.arm === "C"));
    benchmarks.push({
      benchmarkId,
      arms: { A: armA, B: armB, C: armC },
      comparisons: {
        A_vs_B: evaluatePairwiseComparison(armA, armB, null, retentionThreshold, minOpenRate),
        B_vs_C: evaluatePairwiseComparison(armB, armC, null, retentionThreshold, minOpenRate),
        A_vs_C: evaluatePairwiseComparison(armA, armC, null, retentionThreshold, minOpenRate),
      },
    });
  }

  const allCleanArmARuns = [...byBenchmark.values()]
    .flat()
    .filter((r) => r.arm === "A" && r.leakVerdict !== "leaked");

  const candidateVerdicts = candidates.map((candidate) => {
    const normPath = normalizeSlashes(candidate.path);
    if (String(candidate.abClass).toUpperCase() === "B") {
      return {
        path: normPath,
        abClass: "B",
        bytes: candidate.bytes ?? 0,
        verdict: "immune_b_class",
        openRateInArmA: null,
        reason: "RJ2: B-class irreversible redline / Why-Not is exempt from small-sample median voting.",
      };
    }

    const armPair = candidate.armScope === "B_vs_C" ? "B_vs_C" : "A_vs_B";
    const openRate =
      allCleanArmARuns.length === 0
        ? null
        : allCleanArmARuns.filter((r) => r.openedPaths.has(normPath)).length / allCleanArmARuns.length;

    const anyRetain = benchmarks.some((b) => {
      const cmp = b.comparisons[armPair];
      return cmp.verdict === "retain" && (openRate === null || openRate >= minOpenRate);
    });
    const allInsufficient =
      benchmarks.length === 0 || benchmarks.every((b) => b.comparisons[armPair].verdict === "insufficient_data");

    return {
      path: normPath,
      abClass: "A",
      bytes: candidate.bytes ?? 0,
      verdict: allInsufficient ? "insufficient_data" : anyRetain ? "retain" : "prune",
      openRateInArmA: openRate === null ? null : Number(openRate.toFixed(3)),
      reason: allInsufficient
        ? "No complete clean benchmark comparisons available."
        : anyRetain
          ? `Passed pre-registered threshold on ${armPair} with sufficient transcript open rate.`
          : `Did not clear +${retentionThreshold} median lift or ${minOpenRate.toFixed(2)} open rate on ${armPair}.`,
    };
  });

  const bClassImmuneCount = candidateVerdicts.filter((c) => c.verdict === "immune_b_class").length;
  const pruneCandidates = candidateVerdicts.filter((c) => c.verdict === "prune");
  const totalPruneBytes = pruneCandidates.reduce((sum, c) => sum + c.bytes, 0);

  return {
    schema: "agent-text-ablation-scorecard/v1",
    retentionThreshold,
    minOpenRate: Number(minOpenRate.toFixed(3)),
    benchmarks,
    candidateVerdicts,
    summary: {
      benchmarkCount: benchmarks.length,
      bClassImmuneCount,
      pruneCount: pruneCandidates.length,
      retainCount: candidateVerdicts.filter((c) => c.verdict === "retain").length,
      totalPruneBytes,
    },
  };
}

/**
 * Compare before/after inventory entries and report exact byte/line deltas
 * plus scope budget compliance for active A-class files.
 */
export function computeByteBudgetReport(beforeEntries, afterEntries, limits = DEFAULT_BUDGET_LIMITS) {
  const beforeMap = new Map(beforeEntries.map((e) => [normalizeSlashes(e.path), e]));
  const afterMap = new Map(afterEntries.map((e) => [normalizeSlashes(e.path), e]));
  const allPaths = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort((a, b) => a.localeCompare(b, "en"));

  let totalBeforeBytes = 0;
  let totalAfterBytes = 0;
  const changedFiles = [];
  const overBudget = [];

  for (const filePath of allPaths) {
    const before = beforeMap.get(filePath);
    const after = afterMap.get(filePath);
    const beforeBytes = before?.bytes ?? 0;
    const afterBytes = after?.bytes ?? 0;
    const beforeLines = before?.lines ?? 0;
    const afterLines = after?.lines ?? 0;
    totalBeforeBytes += beforeBytes;
    totalAfterBytes += afterBytes;

    if (beforeBytes !== afterBytes || beforeLines !== afterLines) {
      changedFiles.push({
        path: filePath,
        status: !before ? "added" : !after ? "removed" : "modified",
        beforeBytes,
        afterBytes,
        deltaBytes: afterBytes - beforeBytes,
        beforeLines,
        afterLines,
        deltaLines: afterLines - beforeLines,
      });
    }

    if (after && after.isMarkdown && after.abClass !== "B") {
      const isSkill = filePath.endsWith("/SKILL.md");
      const maxLines = isSkill ? limits.skillMaxLines : limits.standardMaxLines;
      const maxBytes = isSkill ? limits.skillMaxBytes : limits.standardMaxBytes;
      if (afterLines > maxLines || afterBytes > maxBytes) {
        overBudget.push({
          path: filePath,
          lines: afterLines,
          maxLines,
          bytes: afterBytes,
          maxBytes,
        });
      }
    }
  }

  return {
    schema: "agent-text-byte-budget/v1",
    totalBeforeBytes,
    totalAfterBytes,
    deltaBytes: totalAfterBytes - totalBeforeBytes,
    changedFiles,
    overBudget,
  };
}

export function formatScorecardMarkdown(scorecard) {
  const lines = [
    "# Agent 文本盲法消融评分卡（Ablation Scorecard）",
    "",
    `- 预注册保留阈值：\`+${scorecard.retentionThreshold}\` 分中位数提升且探针通过率不倒退`,
    `- 最低打开率门限：\`${(scorecard.minOpenRate * 100).toFixed(1)}%\``,
    `- B 类红线免投票保护数：\`${scorecard.summary.bClassImmuneCount}\`（RJ2 硬锁）`,
    `- 裁撤候选数：\`${scorecard.summary.pruneCount}\`（预计净减 \`${scorecard.summary.totalPruneBytes}\` 字节）`,
    "",
    "## 基准任务三档中位数对比",
    "",
    "| 基准任务 | Arm A 中位数 (clean/leaked) | Arm B 中位数 (clean/leaked) | Arm C 中位数 (clean/leaked) | A vs B | B vs C |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (const b of scorecard.benchmarks) {
    const fmt = (s) => (s.medianComposite === null ? "-" : `${s.medianComposite} (${s.cleanRuns}/${s.leakedRuns})`);
    lines.push(
      `| ${b.benchmarkId} | ${fmt(b.arms.A)} | ${fmt(b.arms.B)} | ${fmt(b.arms.C)} | ${b.comparisons.A_vs_B.verdict} | ${b.comparisons.B_vs_C.verdict} |`,
    );
  }

  lines.push(
    "",
    "## 候选文件裁决清单",
    "",
    "| 文件路径 | 分类 | 字节 | Arm A 打开率 | 裁决 | 依据 |",
    "| --- | :---: | ---: | ---: | :---: | --- |",
  );

  for (const c of scorecard.candidateVerdicts) {
    const openPct = c.openRateInArmA === null ? "-" : `${(c.openRateInArmA * 100).toFixed(0)}%`;
    lines.push(`| \`${c.path}\` | ${c.abClass} | ${c.bytes} | ${openPct} | **${c.verdict}** | ${c.reason} |`);
  }

  return `${lines.join("\n")}\n`;
}

export function runCli(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(
      [
        "Usage: node tools/ablate-agent-text.mjs <command> [options]",
        "",
        "Commands:",
        "  sanitize-diff --input <diff-file> [--output <file>]",
        "  blind-pack    --input <runs.json> --packet-out <file> --key-out <file> [--seed <seed>]",
        "  audit-leaks   --root <repo> --transcript-dir <dir> --arm <A|B|C> [--forbidden <path>] [--expected <path>]",
        "  score         --input <score-input.json> [--json-out <file>] [--md-out <file>]",
        "  budget        --before <inventory.json> --root <repo>",
      ].join("\n") + "\n",
    );
    return 0;
  }

  if (command === "sanitize-diff") {
    const { values } = parseArgs({
      args: rest,
      options: { input: { type: "string" }, output: { type: "string" } },
      strict: true,
    });
    if (!values.input) throw new Error("sanitize-diff requires --input <file>");
    const raw = readFileSync(values.input, "utf8");
    const result = sanitizeDiff(raw);
    if (values.output) writeFileSync(values.output, result.sanitizedDiff, "utf8");
    else process.stdout.write(result.sanitizedDiff);
    return 0;
  }

  if (command === "blind-pack") {
    const { values } = parseArgs({
      args: rest,
      options: {
        input: { type: "string" },
        "packet-out": { type: "string" },
        "key-out": { type: "string" },
        seed: { type: "string" },
      },
      strict: true,
    });
    if (!values.input || !values["packet-out"] || !values["key-out"]) {
      throw new Error("blind-pack requires --input, --packet-out, and --key-out");
    }
    const runs = JSON.parse(readFileSync(values.input, "utf8"));
    const { blindPacket, sealedKey } = createBlindPacket(runs, { seed: values.seed });
    writeFileSync(values["packet-out"], `${JSON.stringify(blindPacket, null, 2)}\n`, "utf8");
    writeFileSync(values["key-out"], `${JSON.stringify(sealedKey, null, 2)}\n`, "utf8");
    process.stdout.write(`Blinded ${blindPacket.itemCount} runs -> ${values["packet-out"]}\n`);
    return 0;
  }

  if (command === "audit-leaks") {
    const { values } = parseArgs({
      args: rest,
      options: {
        root: { type: "string", default: process.cwd() },
        "transcript-dir": { type: "string" },
        arm: { type: "string", default: "unknown" },
        forbidden: { type: "string", multiple: true, default: [] },
        expected: { type: "string", multiple: true, default: [] },
      },
      strict: true,
    });
    if (!values["transcript-dir"]) throw new Error("audit-leaks requires --transcript-dir <dir>");
    const audit = auditRunTranscriptLeaks({
      rootDir: values.root,
      transcriptDir: values["transcript-dir"],
      arm: values.arm,
      forbiddenPaths: values.forbidden,
      expectedPaths: values.expected,
    });
    process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
    return audit.verdict === "leaked" ? 2 : 0;
  }

  if (command === "score") {
    const { values } = parseArgs({
      args: rest,
      options: {
        input: { type: "string" },
        "json-out": { type: "string" },
        "md-out": { type: "string" },
      },
      strict: true,
    });
    if (!values.input) throw new Error("score requires --input <file>");
    const payload = JSON.parse(readFileSync(values.input, "utf8"));
    const scorecard = evaluateAblationScorecard(payload);
    const md = formatScorecardMarkdown(scorecard);
    if (values["json-out"]) writeFileSync(values["json-out"], `${JSON.stringify(scorecard, null, 2)}\n`, "utf8");
    if (values["md-out"]) writeFileSync(values["md-out"], md, "utf8");
    if (!values["json-out"] && !values["md-out"]) process.stdout.write(md);
    return 0;
  }

  if (command === "budget") {
    const { values } = parseArgs({
      args: rest,
      options: {
        before: { type: "string" },
        root: { type: "string", default: process.cwd() },
      },
      strict: true,
    });
    if (!values.before) throw new Error("budget requires --before <inventory.json>");
    const beforeData = JSON.parse(readFileSync(values.before, "utf8"));
    const beforeEntries = Array.isArray(beforeData) ? beforeData : (beforeData.entries ?? []);
    const afterInventory = inventoryAgentTextTargets(values.root);
    const report = computeByteBudgetReport(beforeEntries, afterInventory.entries);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runCli();
}
