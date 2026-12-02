#!/usr/bin/env node
/**
 * Offline Knowledge Base Retrieval Evaluation Engine (`tools/retro/kb-eval.mjs`).
 *
 * Implements dec_D75C5F36D3E0C4D2346D4B3961 (CH1, CH4) & KB S4:
 * - Fixed-denominator sanitized benchmark covering five categories:
 *     1. `exact_lookup`          — exact policy/spec/docx/pdf/pptx lookup with section/page localization
 *     2. `multi_hop_trace`       — initial hit + explicit 1–2 hop relation graph traversal
 *     3. `stale_poisoning_guard` — superseded/rejected documents must have 0% default false recall
 *     4. `unrecorded_abstention` — unrecorded topics must yield 0 hits for clean abstention
 *     5. `excel_schema_location` — spreadsheet queries retrieve thin Schema card (<8 KiB) + readonly source handle
 * - Uses Node 24 built-in SQLite FTS5 (`node:sqlite`) with tiered BM25 weights matching S2:
 *   `title (4.0) > aliases (3.0) > summary (2.0) > body (1.0)`, `unicode61 remove_diacritics 2`.
 * - Enforces 0 private leakage via `tools/retro/lib/sanitize.mjs` (`findPrivateLeakage` + `check-private-boundary`).
 * - Computes `Recall@10`, `MRR@10`, `staleRecallRate`, `abstentionAccuracy`, `excelSchemaHitRate`,
 *   `synonymMissRate` (objective `> 10%` trigger for Optional Semantic Slot), and estimated Token usage.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  prepareKbSearchText,
  tokenizeKbQueryTerms,
} from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { sha256Hex } from "./lib/judge-provenance.mjs";
import { SanitizeError, findRetroPrivateLeakage, rejectPrivateLeakage } from "./lib/sanitize.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
export const DEFAULT_KB_EVAL_DATASET_PATH = path.join(REPO_ROOT, "tools", "retro", "datasets", "kb-eval-v1.json");

export const RETRO_KB_EVAL_DATASET_SCHEMA = "retro-kb-eval-dataset/v1";
export const RETRO_KB_EVAL_REPORT_SCHEMA = "retro-kb-eval-report/v1";
export const KB_EVAL_CATEGORIES = Object.freeze([
  "exact_lookup",
  "multi_hop_trace",
  "stale_poisoning_guard",
  "unrecorded_abstention",
  "excel_schema_location",
]);
export const SEMANTIC_SLOT_SYNONYM_MISS_THRESHOLD = 0.1;
export const KB_EVAL_DEFAULT_TOP_K = 10;
export const KB_EVAL_EXCEL_MAX_VIEW_BYTES = 8 * 1024;

const EXIT_OK = 0;
const EXIT_GATE_FAIL = 1;
const EXIT_INVALID = 2;

export class KbEvalError extends Error {
  constructor(message, exitCode = EXIT_INVALID, code = "kb_eval_error") {
    super(message);
    this.name = "KbEvalError";
    this.exitCode = exitCode;
    this.code = code;
  }
}

function estimateTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Build an FTS5 MATCH expression.
 * Uses AND when <= 3 terms for high precision; falls back to OR if AND returns no rows
 * (matching practical keyword queries while keeping exact multi-term matches highest via BM25).
 */
function buildFtsMatchQuery(terms, operator = "AND") {
  if (terms.length === 0) return null;
  const quoted = terms.map((t) => `"${t.replaceAll('"', '""')}"`);
  return operator === "OR" ? quoted.join(" OR ") : quoted.join(" ");
}

/** Validate a `retro-kb-eval-dataset/v1` document including zero private leakage and Excel <8 KiB checks. */
export function collectKbEvalDatasetIssues(dataset, options = {}) {
  const issues = [];
  if (!dataset || typeof dataset !== "object" || Array.isArray(dataset)) {
    return ["KB eval dataset must be a JSON object"];
  }
  if (dataset.schema !== RETRO_KB_EVAL_DATASET_SCHEMA) {
    issues.push(`expected schema ${RETRO_KB_EVAL_DATASET_SCHEMA}, got ${String(dataset.schema)}`);
  }
  if (dataset.version !== 1) {
    issues.push(`expected version 1, got ${String(dataset.version)}`);
  }
  if (!Array.isArray(dataset.documents) || dataset.documents.length === 0) {
    issues.push("documents must be a non-empty array");
  }
  if (!Array.isArray(dataset.queries) || dataset.queries.length === 0) {
    issues.push("queries must be a non-empty array");
  }

  const docIds = new Set();
  for (const [idx, doc] of (dataset.documents ?? []).entries()) {
    const label = doc?.docId ? `doc ${doc.docId}` : `documents[${idx}]`;
    if (!doc || typeof doc !== "object") {
      issues.push(`${label}: must be an object`);
      continue;
    }
    if (typeof doc.docId !== "string" || !/^doc_[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(doc.docId)) {
      issues.push(`${label}: invalid docId`);
    } else if (docIds.has(doc.docId)) {
      issues.push(`${label}: duplicate docId`);
    } else {
      docIds.add(doc.docId);
    }
    if (typeof doc.title !== "string" || !doc.title.trim()) issues.push(`${label}: missing title`);
    if (!["active", "superseded", "rejected"].includes(doc.status)) {
      issues.push(`${label}: invalid status ${String(doc.status)}`);
    }
    if (typeof doc.viewMarkdown !== "string") {
      issues.push(`${label}: viewMarkdown must be a string`);
    }
    const isSpreadsheet =
      doc.sourceMediaType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
      doc.sourceMediaType === "text/csv";
    if (isSpreadsheet && typeof doc.viewMarkdown === "string") {
      const byteLen = Buffer.byteLength(doc.viewMarkdown, "utf8");
      if (byteLen > KB_EVAL_EXCEL_MAX_VIEW_BYTES) {
        issues.push(`${label}: spreadsheet viewMarkdown (${byteLen} bytes) exceeds 8 KiB ceiling`);
      }
    }
  }

  const queryIds = new Set();
  const seenCategories = new Set();
  for (const [idx, q] of (dataset.queries ?? []).entries()) {
    const label = q?.id ? `query ${q.id}` : `queries[${idx}]`;
    if (!q || typeof q !== "object") {
      issues.push(`${label}: must be an object`);
      continue;
    }
    if (typeof q.id !== "string" || !q.id.trim()) {
      issues.push(`${label}: missing id`);
    } else if (queryIds.has(q.id)) {
      issues.push(`${label}: duplicate query id`);
    } else {
      queryIds.add(q.id);
    }
    if (!KB_EVAL_CATEGORIES.includes(q.category)) {
      issues.push(`${label}: invalid category ${String(q.category)}`);
    } else {
      seenCategories.add(q.category);
    }
    if (typeof q.query !== "string" || !q.query.trim()) {
      issues.push(`${label}: missing query text`);
    }
    if (!Array.isArray(q.expectedDocIds)) {
      issues.push(`${label}: expectedDocIds must be an array`);
    }
  }

  if (options.requireAllCategories !== false) {
    for (const cat of KB_EVAL_CATEGORIES) {
      if (!seenCategories.has(cat)) {
        issues.push(`dataset missing required category: ${cat}`);
      }
    }
  }

  const leakScan = findRetroPrivateLeakage(dataset, options);
  if (!leakScan.ok) {
    for (const hit of leakScan.hits) {
      issues.push(`private leakage (${hit.rule}): ${hit.match}`);
    }
  }

  return issues;
}

/**
 * In-memory SQLite FTS5 tiered BM25 search & explicit relation graph tracer.
 * Column weights match S2 (`KB_BM25_WEIGHTS`): title(4) > aliases(3) > summary(2) > body(1).
 */
export function buildKbFtsSearchIndex(documents) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE kb_eval_docs (
      doc_id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      domain TEXT NOT NULL,
      status TEXT NOT NULL,
      source_filename TEXT NOT NULL,
      source_media_type TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE kb_eval_fts USING fts5(
      doc_id UNINDEXED,
      title,
      aliases,
      summary,
      body,
      tokenize='unicode61 remove_diacritics 2'
    );
  `);

  const insertDoc = db.prepare(
    "INSERT INTO kb_eval_docs (doc_id, scope, domain, status, source_filename, source_media_type) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const insertFts = db.prepare(
    "INSERT INTO kb_eval_fts (doc_id, title, aliases, summary, body) VALUES (?, ?, ?, ?, ?)",
  );

  const byId = new Map();
  for (const doc of documents) {
    byId.set(doc.docId, doc);
    insertDoc.all(
      doc.docId,
      doc.scope ?? "shared",
      doc.domain ?? "general",
      doc.status ?? "active",
      doc.sourceFilename ?? "source.md",
      doc.sourceMediaType ?? "text/markdown",
    );
    insertFts.all(
      doc.docId,
      prepareKbSearchText(doc.title ?? ""),
      prepareKbSearchText(Array.isArray(doc.aliases) ? doc.aliases.join(" ") : ""),
      prepareKbSearchText(doc.summary ?? ""),
      prepareKbSearchText(doc.viewMarkdown ?? ""),
    );
  }

  const runSqlSearch = (matchExpr, { domain, includeArchived, limit }) => {
    const whereClauses = ["kb_eval_fts MATCH ?"];
    const params = [matchExpr];
    if (!includeArchived) {
      whereClauses.push("d.status = 'active'");
    }
    if (domain) {
      whereClauses.push("d.domain = ?");
      params.push(domain);
    }
    params.push(limit);

    // SQLite FTS5 bm25() returns negative values where more negative = better match; invert for positive score.
    const stmt = db.prepare(`
      SELECT
        d.doc_id AS docId,
        d.status AS status,
        d.domain AS domain,
        d.source_filename AS sourceFilename,
        d.source_media_type AS sourceMediaType,
        -bm25(kb_eval_fts, 0.0, 4.0, 3.0, 2.0, 1.0) AS score
      FROM kb_eval_fts
      JOIN kb_eval_docs d ON d.doc_id = kb_eval_fts.doc_id
      WHERE ${whereClauses.join(" AND ")}
      ORDER BY score DESC, d.doc_id ASC
      LIMIT ?
    `);
    return stmt.all(...params).map((row) => ({
      docId: String(row.docId),
      status: String(row.status),
      domain: String(row.domain),
      sourceFilename: String(row.sourceFilename),
      sourceMediaType: String(row.sourceMediaType),
      score: Number(row.score),
      doc: byId.get(String(row.docId)),
    }));
  };

  const search = (rawQuery, options = {}) => {
    const terms = tokenizeKbQueryTerms(String(rawQuery ?? ""));
    if (terms.length === 0) return [];
    const limit = Math.max(1, Math.min(100, Number(options.limit ?? KB_EVAL_DEFAULT_TOP_K)));
    const includeArchived = options.includeArchived === true;
    const domain = options.domain;

    const andExpr = buildFtsMatchQuery(terms, "AND");
    const andHits = andExpr ? runSqlSearch(andExpr, { domain, includeArchived, limit }) : [];
    if (andHits.length > 0 || terms.length <= 1) {
      return andHits;
    }

    // Require at least 2 distinct query terms (or >=50% for short queries) when falling back to OR
    // so unrecorded queries with incidental stopword overlap do not create false positives.
    const orExpr = buildFtsMatchQuery(terms, "OR");
    const candidates = orExpr ? runSqlSearch(orExpr, { domain, includeArchived, limit: Math.max(limit * 2, 20) }) : [];
    const minMatchedTerms = Math.max(2, Math.ceil(terms.length * 0.5));
    const filtered = candidates.filter((hit) => {
      const hay = prepareKbSearchText(
        `${hit.doc?.title ?? ""} ${(hit.doc?.aliases ?? []).join(" ")} ${hit.doc?.summary ?? ""} ${hit.doc?.viewMarkdown ?? ""}`,
      )
        .normalize("NFD")
        .replace(/\p{Mn}+/gu, "")
        .toLowerCase();
      const hayTokens = new Set(hay.match(/[\p{L}\p{N}]+/gu) ?? []);
      let matched = 0;
      for (const term of terms) {
        if (hayTokens.has(term) || hay.includes(term)) matched += 1;
      }
      return matched >= minMatchedTerms;
    });
    return filtered.slice(0, limit);
  };

  const traceRelations = (seedDocIds, maxDepth = 2, includeArchived = false) => {
    const visited = new Set();
    const queue = [];
    for (const id of seedDocIds) {
      if (!byId.has(id) || visited.has(id)) continue;
      visited.add(id);
      queue.push({ docId: id, hop: 0 });
    }
    const discovered = [];
    while (queue.length > 0) {
      const current = queue.shift();
      const doc = byId.get(current.docId);
      if (!doc) continue;
      discovered.push({ docId: current.docId, hop: current.hop, status: doc.status });
      if (current.hop >= maxDepth) continue;

      const neighbors = [];
      for (const rel of doc.relations ?? []) {
        if (rel?.target && byId.has(rel.target)) neighbors.push(rel.target);
      }
      if (doc.supersededBy && byId.has(doc.supersededBy)) {
        neighbors.push(doc.supersededBy);
      }
      // Also follow incoming edges so 1-2 hop lineage works bidirectionally like `kb trace`.
      for (const other of documents) {
        if ((other.relations ?? []).some((r) => r?.target === current.docId)) {
          neighbors.push(other.docId);
        }
        if (other.supersededBy === current.docId) {
          neighbors.push(other.docId);
        }
      }

      for (const nextId of neighbors) {
        if (visited.has(nextId)) continue;
        const nextDoc = byId.get(nextId);
        if (!nextDoc) continue;
        if (!includeArchived && nextDoc.status !== "active") continue;
        visited.add(nextId);
        queue.push({ docId: nextId, hop: current.hop + 1 });
      }
    }
    return discovered;
  };

  return {
    byId,
    search,
    traceRelations,
    close: () => db.close(),
  };
}

function extractMatchingPageAnchor(viewMarkdown, queryTerms) {
  const lines = String(viewMarkdown ?? "").split(/\r?\n/u);
  let currentPage = null;
  let bestPage = null;
  let bestHits = 0;
  for (const line of lines) {
    const m = /<!--\s*page:([1-9][0-9]*)\s*-->/iu.exec(line);
    if (m) {
      currentPage = Number(m[1]);
      continue;
    }
    if (currentPage === null || queryTerms.length === 0) continue;
    const preparedLine = prepareKbSearchText(line)
      .normalize("NFD")
      .replace(/\p{Mn}+/gu, "")
      .toLowerCase();
    const lineTokens = new Set(preparedLine.match(/[\p{L}\p{N}]+/gu) ?? []);
    const lower = line.toLowerCase();
    let hits = 0;
    for (const term of queryTerms) {
      if (lineTokens.has(term) || lower.includes(term)) hits += 1;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestPage = currentPage;
      if (bestHits === queryTerms.length) break;
    }
  }
  return bestPage;
}

function evaluateSingleQuery(index, q, topK) {
  const hits = index.search(q.query, {
    domain: q.domain,
    includeArchived: q.includeArchived === true,
    limit: topK,
  });

  const hitDocIds = hits.map((h) => h.docId);
  const staleHits = hits.filter((h) => h.status !== "active").map((h) => h.docId);
  const queryTerms = tokenizeKbQueryTerms(String(q.query ?? ""));

  // Estimate realistic Constitutional Library token usage:
  // compact catalog cards for top-K hits + 1 targeted read slice (or Schema card) for the top hit.
  const catalogCardChars = hits.reduce(
    (sum, h) => sum + `${h.docId} ${h.doc?.title ?? ""} ${h.doc?.summary ?? ""}`.length + 32,
    0,
  );
  const topDoc = hits[0]?.doc;
  const readSliceChars = topDoc ? Math.min(topDoc.viewMarkdown.length, 2400) : 0;
  const catalogCardTokens = estimateTokens("x".repeat(catalogCardChars));
  const readSliceTokens = estimateTokens("x".repeat(readSliceChars));
  const estimatedTokens = catalogCardTokens + readSliceTokens;

  let effectiveDocIds = [...hitDocIds];
  let tracedDocIds = [];

  if (q.category === "multi_hop_trace" && hitDocIds.length > 0) {
    const traced = index.traceRelations(hitDocIds.slice(0, 3), q.maxHops ?? 2, false);
    tracedDocIds = traced.map((entry) => entry.docId);
    for (const id of tracedDocIds) {
      if (!effectiveDocIds.includes(id)) effectiveDocIds.push(id);
    }
  }

  const expected = q.expectedDocIds ?? [];
  let rank = null;
  for (let i = 0; i < effectiveDocIds.length; i += 1) {
    if (expected.includes(effectiveDocIds[i])) {
      rank = i + 1;
      break;
    }
  }

  let passed = false;
  let reason = "";
  let excelSchemaVerified = null;
  let matchedPage = null;

  if (q.category === "exact_lookup") {
    const hitExpected = expected.length > 0 && expected.every((id) => hitDocIds.includes(id));
    if (hitExpected && q.expectedPage !== undefined) {
      const targetDoc = index.byId.get(expected[0]);
      matchedPage = extractMatchingPageAnchor(targetDoc?.viewMarkdown ?? "", queryTerms);
      passed = matchedPage === q.expectedPage;
      reason = passed
        ? "exact hit + page anchor matched"
        : `expected page ${q.expectedPage}, got ${String(matchedPage)}`;
    } else {
      passed = hitExpected;
      reason = passed ? `hit at rank ${rank}` : `missing expected doc(s): ${expected.join(", ")}`;
    }
  } else if (q.category === "multi_hop_trace") {
    passed = expected.length > 0 && expected.every((id) => effectiveDocIds.includes(id));
    reason = passed ? `reached via explicit relation trace (rank ${rank})` : `trace missed: ${expected.join(", ")}`;
  } else if (q.category === "stale_poisoning_guard") {
    const forbidden = new Set(q.forbiddenDocIds ?? []);
    const leakedForbidden = hitDocIds.filter((id) => forbidden.has(id));
    const hasStale = staleHits.length > 0 || leakedForbidden.length > 0;
    const hitExpectedActive = expected.length === 0 || expected.every((id) => hitDocIds.includes(id));
    passed = !hasStale && hitExpectedActive;
    reason = hasStale
      ? `stale/forbidden doc recalled: ${[...new Set([...staleHits, ...leakedForbidden])].join(", ")}`
      : hitExpectedActive
        ? "0 stale hits"
        : `active replacement missing: ${expected.join(", ")}`;
  } else if (q.category === "unrecorded_abstention") {
    passed = hitDocIds.length === 0;
    reason = passed ? "clean abstention (0 hits)" : `spurious hits on unrecorded topic: ${hitDocIds.join(", ")}`;
  } else if (q.category === "excel_schema_location") {
    const hitExpected = expected.length > 0 && expected.every((id) => hitDocIds.includes(id));
    const targetDoc = expected[0] ? index.byId.get(expected[0]) : null;
    const isSheetMedia =
      targetDoc?.sourceMediaType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
      targetDoc?.sourceMediaType === "text/csv";
    const viewBytes = targetDoc ? Buffer.byteLength(targetDoc.viewMarkdown ?? "", "utf8") : Infinity;
    const hasHandle =
      Boolean(targetDoc?.sourceFilename) && (targetDoc?.viewMarkdown ?? "").includes(targetDoc?.sourceFilename ?? "");
    excelSchemaVerified = Boolean(hitExpected && isSheetMedia && viewBytes < KB_EVAL_EXCEL_MAX_VIEW_BYTES && hasHandle);
    passed = excelSchemaVerified;
    reason = passed
      ? `schema card located at rank ${rank} (${viewBytes} bytes, readonly ${targetDoc.sourceFilename})`
      : `excel schema location failed (hit=${hitExpected}, bytes=${viewBytes}, handle=${hasHandle})`;
  }

  return {
    queryId: q.id,
    category: q.category,
    synonymQuery: q.synonymQuery === true,
    passed,
    rank,
    hitDocIds,
    tracedDocIds,
    staleHits,
    ...(matchedPage === null ? {} : { matchedPage }),
    ...(excelSchemaVerified === null ? {} : { excelSchemaVerified }),
    reason,
    tokens: {
      catalogCardTokens,
      readSliceTokens,
      estimatedTokens,
    },
  };
}

/**
 * Evaluate baseline regression gate for KB retrieval benchmark.
 */
export function evaluateKbBaselineGate(currentReport, baselineReport) {
  if (!baselineReport || typeof baselineReport !== "object" || !baselineReport.metrics) {
    throw new KbEvalError("Invalid baseline KB eval report: missing metrics", EXIT_INVALID);
  }
  const reasons = [];
  const deltaRecallAt10 = currentReport.metrics.recallAt10 - Number(baselineReport.metrics.recallAt10 ?? 0);
  if (deltaRecallAt10 < -1e-9) {
    reasons.push(`Recall@10 regressed by ${deltaRecallAt10.toFixed(4)}`);
  }
  const hasStaleRecall = currentReport.metrics.staleHitCount !== 0 || currentReport.metrics.staleGuardFailedCount !== 0;
  if (hasStaleRecall) {
    reasons.push(`staleRecallRate ${currentReport.metrics.staleRecallRate.toFixed(4)} > 0`);
  }
  const deltaAbstention =
    currentReport.metrics.abstentionAccuracy - Number(baselineReport.metrics.abstentionAccuracy ?? 0);
  if (deltaAbstention < -1e-9) {
    reasons.push(`abstentionAccuracy regressed by ${deltaAbstention.toFixed(4)}`);
  }
  return {
    passed: reasons.length === 0,
    deltaRecallAt10,
    deltaAbstention,
    reasons,
  };
}

/**
 * Main programmatic entrypoint for `retro kb-eval`.
 */
export function runKbEval(options = {}) {
  const datasetPath = options.datasetPath ? path.resolve(options.datasetPath) : DEFAULT_KB_EVAL_DATASET_PATH;
  const topK = Number(options.topK ?? KB_EVAL_DEFAULT_TOP_K);
  if (!Number.isSafeInteger(topK) || topK < 1 || topK > 100) {
    throw new KbEvalError(`--top-k must be an integer in 1..100 (got ${String(topK)})`, EXIT_INVALID);
  }

  let dataset = options.dataset;
  let datasetRaw;
  if (!dataset) {
    if (!existsSync(datasetPath)) {
      throw new KbEvalError(`KB eval dataset not found: ${datasetPath}`, EXIT_INVALID);
    }
    datasetRaw = readFileSync(datasetPath, "utf8");
    try {
      dataset = JSON.parse(datasetRaw);
    } catch (error) {
      throw new KbEvalError(`Invalid JSON in ${datasetPath}: ${error.message}`, EXIT_INVALID);
    }
  } else {
    datasetRaw = JSON.stringify(dataset);
  }

  // Fail closed on private leakage before executing queries.
  rejectPrivateLeakage(dataset, "kb-eval-dataset", options.sanitizeOptions);

  const schemaIssues = collectKbEvalDatasetIssues(dataset, {
    requireAllCategories: options.requireAllCategories !== false,
    ...(options.sanitizeOptions ?? {}),
  });
  if (schemaIssues.length > 0) {
    throw new KbEvalError(`KB eval dataset schema invalid:\n- ${schemaIssues.join("\n- ")}`, EXIT_INVALID);
  }

  const index = buildKbFtsSearchIndex(dataset.documents);
  let outcomes;
  try {
    outcomes = dataset.queries.map((q) => evaluateSingleQuery(index, q, topK));
  } finally {
    index.close();
  }

  const byCategory = {};
  for (const cat of KB_EVAL_CATEGORIES) {
    const items = outcomes.filter((o) => o.category === cat);
    const passed = items.filter((o) => o.passed).length;
    byCategory[cat] = {
      total: items.length,
      passed,
      failed: items.length - passed,
      passRate: items.length > 0 ? passed / items.length : 1,
    };
  }

  const positiveCategories = new Set(["exact_lookup", "multi_hop_trace", "excel_schema_location"]);
  const positiveOutcomes = outcomes.filter((o) => positiveCategories.has(o.category));
  const positiveHits = positiveOutcomes.filter((o) => o.rank !== null && o.rank <= topK).length;
  const recallAt10 = positiveOutcomes.length > 0 ? positiveHits / positiveOutcomes.length : 1;
  const mrrAt10 =
    positiveOutcomes.length > 0
      ? positiveOutcomes.reduce((sum, o) => sum + (o.rank !== null && o.rank <= topK ? 1 / o.rank : 0), 0) /
        positiveOutcomes.length
      : 1;

  const staleGuardOutcomes = outcomes.filter((o) => o.category === "stale_poisoning_guard");
  const totalReturnedHits = outcomes.reduce((sum, o) => sum + o.hitDocIds.length, 0);
  const staleHitCount = outcomes.reduce((sum, o) => sum + o.staleHits.length, 0);
  const staleGuardFailedCount = staleGuardOutcomes.filter((o) => !o.passed).length;
  const staleRecallRate =
    staleGuardOutcomes.length > 0
      ? staleGuardOutcomes.filter((o) => o.staleHits.length > 0).length / staleGuardOutcomes.length
      : totalReturnedHits > 0
        ? staleHitCount / totalReturnedHits
        : 0;

  const abstentionOutcomes = outcomes.filter((o) => o.category === "unrecorded_abstention");
  const abstentionAccuracy =
    abstentionOutcomes.length > 0 ? abstentionOutcomes.filter((o) => o.passed).length / abstentionOutcomes.length : 1;

  const excelOutcomes = outcomes.filter((o) => o.category === "excel_schema_location");
  const excelSchemaHitRate =
    excelOutcomes.length > 0 ? excelOutcomes.filter((o) => o.passed).length / excelOutcomes.length : 1;

  const synonymOutcomes = outcomes.filter((o) => o.synonymQuery);
  const synonymMissCount = synonymOutcomes.filter((o) => !o.passed).length;
  const synonymMissRate = synonymOutcomes.length > 0 ? synonymMissCount / synonymOutcomes.length : 0;
  const semanticSlotRecommended = synonymMissRate > SEMANTIC_SLOT_SYNONYM_MISS_THRESHOLD;

  const totalCatalogCardTokens = outcomes.reduce((sum, o) => sum + o.tokens.catalogCardTokens, 0);
  const totalReadSliceTokens = outcomes.reduce((sum, o) => sum + o.tokens.readSliceTokens, 0);
  const totalEstimatedTokens = totalCatalogCardTokens + totalReadSliceTokens;

  const totalQueries = outcomes.length;
  const passedQueries = outcomes.filter((o) => o.passed).length;

  const datasetSha256 = sha256Hex(datasetRaw);

  const report = {
    schema: RETRO_KB_EVAL_REPORT_SCHEMA,
    version: 1,
    datasetId: dataset.datasetId ?? "kb-eval-v1",
    datasetSha256,
    documentCount: dataset.documents.length,
    totalQueries,
    passedQueries,
    failedQueries: totalQueries - passedQueries,
    topK,
    metrics: {
      recallAt10,
      mrrAt10,
      staleRecallRate,
      staleHitCount,
      staleGuardFailedCount,
      abstentionAccuracy,
      excelSchemaHitRate,
      synonymQueryCount: synonymOutcomes.length,
      synonymMissCount,
      synonymMissRate,
      semanticSlotTriggerThreshold: SEMANTIC_SLOT_SYNONYM_MISS_THRESHOLD,
      semanticSlotRecommended,
      tokenUsage: {
        totalEstimatedTokens,
        meanTokensPerQuery: totalQueries > 0 ? Math.round((totalEstimatedTokens / totalQueries) * 100) / 100 : 0,
        catalogCardTokens: totalCatalogCardTokens,
        readSliceTokens: totalReadSliceTokens,
      },
    },
    byCategory,
    privateLeakageHits: 0,
    baselineGate: null,
    outcomes,
  };

  if (options.baselinePath) {
    const resolvedBaseline = path.resolve(options.baselinePath);
    if (!existsSync(resolvedBaseline)) {
      throw new KbEvalError(`Baseline report not found: ${resolvedBaseline}`, EXIT_INVALID);
    }
    const baseline = JSON.parse(readFileSync(resolvedBaseline, "utf8"));
    report.baselineGate = evaluateKbBaselineGate(report, baseline);
  }

  // Final output boundary check: zero private leakage in generated report.
  rejectPrivateLeakage(report, "kb-eval-report", options.sanitizeOptions);

  if (options.outputPath) {
    const resolvedOut = path.resolve(options.outputPath);
    mkdirSync(path.dirname(resolvedOut), { recursive: true });
    const fd = openSync(resolvedOut, "w");
    try {
      writeSync(fd, `${JSON.stringify(report, null, 2)}\n`, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  const minRecall = Number(options.minRecall ?? 0.9);
  const gateFailed =
    report.metrics.staleRecallRate > 0 ||
    report.metrics.recallAt10 < minRecall ||
    report.metrics.abstentionAccuracy < 1 ||
    report.metrics.excelSchemaHitRate < 1 ||
    (report.baselineGate !== null && !report.baselineGate.passed);

  return {
    exitCode: gateFailed ? EXIT_GATE_FAIL : EXIT_OK,
    report,
  };
}

function formatHumanSummary(report) {
  const m = report.metrics;
  const lines = [
    `retro kb-eval (${report.datasetId}, docs=${report.documentCount}, queries=${report.totalQueries}, topK=${report.topK}):`,
    `  Recall@10:           ${(m.recallAt10 * 100).toFixed(2)}% (MRR@10=${m.mrrAt10.toFixed(4)})`,
    `  Stale Recall Rate:   ${(m.staleRecallRate * 100).toFixed(2)}% (staleHits=${m.staleHitCount})`,
    `  Abstention Accuracy: ${(m.abstentionAccuracy * 100).toFixed(2)}%`,
    `  Excel Schema Rate:   ${(m.excelSchemaHitRate * 100).toFixed(2)}%`,
    `  Synonym Miss Rate:   ${(m.synonymMissRate * 100).toFixed(2)}% (${m.synonymMissCount}/${m.synonymQueryCount}, threshold>${(m.semanticSlotTriggerThreshold * 100).toFixed(0)}%, semanticSlotRecommended=${String(m.semanticSlotRecommended)})`,
    `  Token Usage:         total=${m.tokenUsage.totalEstimatedTokens}, mean=${m.tokenUsage.meanTokensPerQuery}/query (cards=${m.tokenUsage.catalogCardTokens}, slices=${m.tokenUsage.readSliceTokens})`,
    `  Private Leakage:     ${report.privateLeakageHits} hits`,
    "  By Category:",
    ...KB_EVAL_CATEGORIES.map((cat) => {
      const c = report.byCategory[cat];
      return `    - ${cat}: ${c.passed}/${c.total} (${(c.passRate * 100).toFixed(1)}%)`;
    }),
  ];
  if (report.baselineGate) {
    lines.push(
      `  Baseline Gate:       ${report.baselineGate.passed ? "PASSED" : `FAILED (${report.baselineGate.reasons.join("; ")})`}`,
    );
  }
  return lines.join("\n");
}

export function runKbEvalCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        dataset: { type: "string" },
        "top-k": { type: "string" },
        "min-recall": { type: "string" },
        baseline: { type: "string" },
        output: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (error) {
    stderr(`Invalid arguments: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_INVALID;
  }

  if (parsed.values.help) {
    stdout(
      [
        "Usage: node tools/retro/cli.mjs kb-eval [options]",
        "",
        "Options:",
        "  --dataset <path>     Path to retro-kb-eval-dataset/v1 JSON (default: tools/retro/datasets/kb-eval-v1.json)",
        "  --top-k <n>          Retrieval cutoff K (default: 10)",
        "  --min-recall <0..1>  Minimum Recall@K gate threshold (default: 0.90)",
        "  --baseline <path>    Compare against a prior retro-kb-eval-report/v1 JSON (vetoes regressions)",
        "  --output <path>      Write sanitized JSON report to file",
        "  --json               Emit JSON report to stdout",
      ].join("\n"),
    );
    return EXIT_OK;
  }

  try {
    const topK = parsed.values["top-k"] !== undefined ? Number(parsed.values["top-k"]) : KB_EVAL_DEFAULT_TOP_K;
    const minRecall = parsed.values["min-recall"] !== undefined ? Number(parsed.values["min-recall"]) : 0.9;
    const { exitCode, report } = runKbEval({
      datasetPath: parsed.values.dataset,
      topK,
      minRecall,
      baselinePath: parsed.values.baseline,
      outputPath: parsed.values.output,
    });
    if (parsed.values.json) {
      stdout(JSON.stringify(report, null, 2));
    } else {
      stdout(formatHumanSummary(report));
    }
    return exitCode;
  } catch (error) {
    if (error instanceof SanitizeError) {
      stderr(`Private leakage detected: ${error.message}`);
      return EXIT_GATE_FAIL;
    }
    if (error instanceof KbEvalError) {
      stderr(error.message);
      return error.exitCode;
    }
    stderr(error instanceof Error ? error.message : String(error));
    return EXIT_GATE_FAIL;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runKbEvalCli(process.argv.slice(2));
}
