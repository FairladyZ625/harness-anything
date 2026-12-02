// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findPrivateLeakage } from "../../evals/closeout-reviewer/run-eval.mjs";
import { runCli } from "../cli.mjs";
import {
  DEFAULT_KB_EVAL_DATASET_PATH,
  KB_EVAL_CATEGORIES,
  RETRO_KB_EVAL_DATASET_SCHEMA,
  RETRO_KB_EVAL_REPORT_SCHEMA,
  SEMANTIC_SLOT_SYNONYM_MISS_THRESHOLD,
  collectKbEvalDatasetIssues,
  runKbEval,
  runKbEvalCli,
} from "../kb-eval.mjs";
import { SanitizeError, findRetroPrivateLeakage } from "../lib/sanitize.mjs";

test("kb-eval-v1 dataset has fixed 60-query denominator across all 5 categories and passes 0-private-leakage checks", () => {
  const raw = readFileSync(DEFAULT_KB_EVAL_DATASET_PATH, "utf8");
  const dataset = JSON.parse(raw);

  assert.equal(dataset.schema, RETRO_KB_EVAL_DATASET_SCHEMA);
  assert.equal(dataset.queries.length, 60);
  for (const category of KB_EVAL_CATEGORIES) {
    const count = dataset.queries.filter((q) => q.category === category).length;
    assert.equal(count, 12, `Expected 12 queries for category ${category}, got ${count}`);
  }

  assert.deepEqual(findPrivateLeakage(raw), []);
  assert.equal(findRetroPrivateLeakage(dataset).ok, true);
  assert.deepEqual(collectKbEvalDatasetIssues(dataset), []);
});

test("runKbEval produces deterministic Recall@10, staleRecallRate = 0, abstention = 1.0, excel schema = 1.0, and token usage", () => {
  const first = runKbEval({ datasetPath: DEFAULT_KB_EVAL_DATASET_PATH });
  const second = runKbEval({ datasetPath: DEFAULT_KB_EVAL_DATASET_PATH });

  assert.equal(first.exitCode, 0);
  assert.equal(first.report.schema, RETRO_KB_EVAL_REPORT_SCHEMA);
  assert.equal(first.report.totalQueries, 60);
  assert.equal(first.report.metrics.recallAt10, 1);
  assert.equal(first.report.metrics.staleRecallRate, 0);
  assert.equal(first.report.metrics.staleHitCount, 0);
  assert.equal(first.report.metrics.abstentionAccuracy, 1);
  assert.equal(first.report.metrics.excelSchemaHitRate, 1);
  assert.equal(first.report.metrics.synonymMissRate, 0);
  assert.equal(first.report.metrics.semanticSlotTriggerThreshold, SEMANTIC_SLOT_SYNONYM_MISS_THRESHOLD);
  assert.equal(first.report.metrics.semanticSlotRecommended, false);
  assert.equal(first.report.privateLeakageHits, 0);
  assert.ok(first.report.metrics.tokenUsage.totalEstimatedTokens > 0);
  assert.ok(first.report.metrics.tokenUsage.meanTokensPerQuery > 0);

  // Strict determinism check across repeated offline runs
  assert.deepEqual(first.report, second.report);
});

test("retro cli kb-eval subcommand emits valid JSON report and enforces baseline regression veto", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ha-retro-kb-eval-"));
  try {
    const outPath = path.join(dir, "baseline.json");
    const lines = [];
    const errors = [];
    const exitCode = await runCli(["kb-eval", "--json", "--output", outPath], {
      stdout: (line) => lines.push(line),
      stderr: (line) => errors.push(line),
    });
    assert.equal(exitCode, 0, errors.join("\n"));
    const report = JSON.parse(lines.join("\n"));
    assert.equal(report.schema, RETRO_KB_EVAL_REPORT_SCHEMA);
    assert.equal(report.metrics.staleRecallRate, 0);

    // Same dataset against baseline passes
    const sameRes = runKbEval({ datasetPath: DEFAULT_KB_EVAL_DATASET_PATH, baselinePath: outPath });
    assert.equal(sameRes.exitCode, 0);
    assert.equal(sameRes.report.baselineGate.passed, true);

    // Negative control: degraded dataset fails baseline regression veto
    const degradedDataset = JSON.parse(readFileSync(DEFAULT_KB_EVAL_DATASET_PATH, "utf8"));
    degradedDataset.queries[0].query = "totally_unmatched_regression_token_xyz";
    const regressedRes = runKbEval({ dataset: degradedDataset, baselinePath: outPath });
    assert.equal(regressedRes.exitCode, 1);
    assert.equal(regressedRes.report.baselineGate.passed, false);
    assert.ok(regressedRes.report.baselineGate.reasons.some((r) => r.includes("Recall@10 regressed")));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

test("runKbEval rejects private leakage fail-closed and flags semanticSlotRecommended when synonymMissRate > 10%", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ha-retro-kb-eval-neg-"));
  try {
    // Negative control 1: private local path inside dataset triggers SanitizeError / exit 1
    const leakyDataset = JSON.parse(readFileSync(DEFAULT_KB_EVAL_DATASET_PATH, "utf8"));
    leakyDataset.documents[0].summary = "Copied from /Users/alice/private-vault/secret.md";
    assert.throws(() => runKbEval({ dataset: leakyDataset }), SanitizeError);

    const leakyFile = path.join(dir, "leaky.json");
    writeFileSync(leakyFile, JSON.stringify(leakyDataset), "utf8");
    const stderrLines = [];
    const cliExit = runKbEvalCli(["--dataset", leakyFile], {
      stdout: () => {},
      stderr: (line) => stderrLines.push(line),
    });
    assert.equal(cliExit, 1);
    assert.ok(stderrLines.some((line) => line.includes("Private leakage detected")));

    // Negative control 2: synonymMissRate > 10% (2/10 = 20%) flips semanticSlotRecommended = true
    const synonymDataset = {
      schema: RETRO_KB_EVAL_DATASET_SCHEMA,
      version: 1,
      datasetId: "synonym-trigger-probe",
      documents: [
        {
          docId: "doc_alpha",
          scope: "shared",
          domain: "architecture",
          status: "active",
          title: "Database Connection Pooling",
          aliases: [],
          summary: "Controls PostgreSQL connection pool sizing.",
          sourceFilename: "source.md",
          sourceMediaType: "text/markdown",
          relations: [],
          viewMarkdown: "# Database Connection Pooling\n\nConfigure maximum pool sockets.\n",
        },
      ],
      queries: [
        ...Array.from({ length: 8 }, (_, idx) => ({
          id: `syn_hit_${idx + 1}`,
          category: "exact_lookup",
          query: "database connection pooling",
          expectedDocIds: ["doc_alpha"],
          synonymQuery: true,
        })),
        {
          id: "syn_miss_1",
          category: "exact_lookup",
          query: "rdbms socket multiplexor tuning",
          expectedDocIds: ["doc_alpha"],
          synonymQuery: true,
        },
        {
          id: "syn_miss_2",
          category: "exact_lookup",
          query: "sql client session reuse ceiling",
          expectedDocIds: ["doc_alpha"],
          synonymQuery: true,
        },
      ],
    };
    const synRes = runKbEval({ dataset: synonymDataset, requireAllCategories: false, minRecall: 0.7 });
    assert.equal(synRes.report.metrics.synonymQueryCount, 10);
    assert.equal(synRes.report.metrics.synonymMissCount, 2);
    assert.equal(synRes.report.metrics.synonymMissRate, 0.2);
    assert.equal(synRes.report.metrics.semanticSlotRecommended, true);

    // CJK bigram + mixed CJK/Latin recall and single-char/unrecorded abstention check
    const cjkDataset = {
      schema: RETRO_KB_EVAL_DATASET_SCHEMA,
      version: 1,
      datasetId: "cjk-bigram-eval-probe",
      documents: [
        {
          docId: "doc_cjk_pg17",
          scope: "shared",
          domain: "ops",
          status: "active",
          title: "PG17切换复盘与后续优化路线图",
          aliases: ["PG17切换复盘"],
          summary: "可复用的存储迁移前置",
          sourceFilename: "source.md",
          sourceMediaType: "text/markdown",
          relations: [],
          viewMarkdown: "# PG17切换复盘与后续优化路线图\n\n<!-- page:2 -->\n## 迁移方案\n\n可复用的存储迁移前置\n",
        },
      ],
      queries: [
        { id: "cjk_1", category: "exact_lookup", query: "切换", expectedDocIds: ["doc_cjk_pg17"] },
        { id: "cjk_2", category: "exact_lookup", query: "存储迁移", expectedDocIds: ["doc_cjk_pg17"], expectedPage: 2 },
        { id: "cjk_3", category: "exact_lookup", query: "PG17 切换", expectedDocIds: ["doc_cjk_pg17"] },
        { id: "cjk_abs_1", category: "unrecorded_abstention", query: "量子纠缠", expectedDocIds: [] },
        { id: "cjk_abs_2", category: "unrecorded_abstention", query: "的", expectedDocIds: [] },
      ],
    };
    const cjkRes = runKbEval({ dataset: cjkDataset, requireAllCategories: false });
    assert.equal(cjkRes.exitCode, 0);
    assert.equal(cjkRes.report.passedQueries, 5);
    assert.equal(cjkRes.report.metrics.recallAt10, 1);
    assert.equal(cjkRes.report.metrics.abstentionAccuracy, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
