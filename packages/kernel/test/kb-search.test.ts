// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { kbRelationTypes, parseMarkdownOutline } from "../src/domain/kb-document-bundle.ts";
import {
  KB_BM25_WEIGHTS,
  KB_DOCUMENT_MODEL_VERSION,
  buildKbFtsMatchQuery,
  computeTieredBm25Score,
  containsHostAbsolutePath,
  createKbReadRef,
  dedupeKbReadRefs,
  isKbDocumentAllowedForPrincipals,
  locateKbSearchHit,
  prepareKbSearchText,
  tokenizeKbQueryTerms,
  validateKbReadRefV1,
} from "../src/domain/kb-document-event.ts";

test("KB S2 relation types include explicit directed trace edges alongside S1 types", () => {
  for (const rel of ["supersedes", "supports", "contradicts", "related_work", "related_decision"] as const) {
    assert.ok(kbRelationTypes.includes(rel), `Missing S2 relation type: ${rel}`);
  }
});

test("Tiered BM25 weights strictly rank title(4) > aliases(3) > summary(2) > body(1)", () => {
  assert.deepEqual(KB_BM25_WEIGHTS, { title: 4, aliases: 3, summary: 2, body: 1 });
  const base = { corpusSize: 50, avgDocLength: 40, docTotalLength: 40 };
  const titleScore = computeTieredBm25Score({
    ...base,
    terms: [{ docFreq: 4, tfTitle: 1, tfAliases: 0, tfSummary: 0, tfBody: 0 }],
  });
  const aliasScore = computeTieredBm25Score({
    ...base,
    terms: [{ docFreq: 4, tfTitle: 0, tfAliases: 1, tfSummary: 0, tfBody: 0 }],
  });
  const summaryScore = computeTieredBm25Score({
    ...base,
    terms: [{ docFreq: 4, tfTitle: 0, tfAliases: 0, tfSummary: 1, tfBody: 0 }],
  });
  const bodyScore = computeTieredBm25Score({
    ...base,
    terms: [{ docFreq: 4, tfTitle: 0, tfAliases: 0, tfSummary: 0, tfBody: 1 }],
  });
  assert.ok(titleScore > aliasScore, `Expected title (${titleScore}) > aliases (${aliasScore})`);
  assert.ok(aliasScore > summaryScore, `Expected aliases (${aliasScore}) > summary (${summaryScore})`);
  assert.ok(summaryScore > bodyScore, `Expected summary (${summaryScore}) > body (${bodyScore})`);
});

test("locateKbSearchHit resolves deepest heading, exact 1-based line, and page anchor without chunking", () => {
  const md = [
    "<!-- page:1 -->",
    "# Architecture Overview",
    "",
    "Intro paragraph.",
    "",
    "<!-- page:3 -->",
    "## Storage Engine",
    "",
    "### BM25 Ranking",
    "",
    "The tiered BM25 index ranks synonym aliases above generic body text.",
  ].join("\n");
  const outline = parseMarkdownOutline(md);
  const terms = tokenizeKbQueryTerms("synonym aliases");
  assert.equal(buildKbFtsMatchQuery("synonym aliases"), '"synonym" "aliases"');

  const hit = locateKbSearchHit({
    manifest: { title: "KB Spec", aliases: ["synonym guide"], summary: "Summary", outline },
    viewMarkdown: md,
    queryTerms: terms,
  });
  assert.deepEqual(hit.matchedFields, ["aliases", "body"]);
  assert.equal(hit.hitHeading, "BM25 Ranking");
  assert.equal(hit.hitLine, 11);
  assert.equal(hit.hitPage, 3);
});

test("KB readRefs enforce <docId>@<revision> and reject/sanitize host absolute paths", () => {
  const sharedRef = createKbReadRef({
    scope: "shared",
    docId: "doc_charter",
    revision: 3,
    mode: "section",
    section: "1.1 Dual-Scope",
    startLine: 5,
    endLine: 18,
  });
  assert.equal(sharedRef.ref, "doc_charter@3");
  assert.equal(sharedRef.range, "section:1.1 Dual-Scope (L5..L18)");
  assert.deepEqual(validateKbReadRefV1(sharedRef), []);

  // Even if a section title looks like a Windows or POSIX host path, createKbReadRef strips it to L..L.
  const sanitized = createKbReadRef({
    scope: "local",
    docId: "doc_local_1",
    revision: 2,
    mode: "section",
    section: "Notes in C:\\Users\\alice\\secret",
    startLine: 10,
    endLine: 25,
    mountId: "my-vault",
  });
  assert.equal(sanitized.ref, "doc_local_1@2");
  assert.equal(sanitized.range, "L10..L25");
  assert.equal(sanitized.mountId, "my-vault");
  assert.equal(containsHostAbsolutePath(JSON.stringify(sanitized)), false);
  assert.deepEqual(validateKbReadRefV1(sanitized), []);

  const leaky = {
    ref: "doc_local_1@2",
    scope: "local",
    docId: "doc_local_1",
    revision: 2,
    range: "/Users/alice/vault/note.md:1..10",
  };
  assert.ok(validateKbReadRefV1(leaky).length > 0);
  assert.equal(dedupeKbReadRefs([sharedRef, sharedRef, sanitized]).length, 2);
});

test("isKbDocumentAllowedForPrincipals enforces fail-closed pre-filter ACL semantics", () => {
  assert.equal(isKbDocumentAllowedForPrincipals(undefined, ["person:viewer"]), true);
  assert.equal(isKbDocumentAllowedForPrincipals([], []), true);
  assert.equal(isKbDocumentAllowedForPrincipals(["person:admin", "role:maintainer"], ["person:viewer"]), false);
  assert.equal(isKbDocumentAllowedForPrincipals(["person:admin"], []), false);
  assert.equal(isKbDocumentAllowedForPrincipals(["person:admin", "role:maintainer"], ["role:maintainer"]), true);
});

test("prepareKbSearchText keeps non-CJK verbatim, splits CJK/Latin boundaries, and emits bigrams only for L >= 2", () => {
  assert.equal(KB_DOCUMENT_MODEL_VERSION, 3);
  const latin = "Zerochunking_v2 café-bar/path/file.ts";
  assert.equal(prepareKbSearchText(latin), latin);
  assert.deepEqual(tokenizeKbQueryTerms(latin), ["zerochunking", "v2", "cafe", "bar", "path", "file", "ts"]);

  assert.equal(prepareKbSearchText("PG17切换复盘"), "PG17 切换 换复 复盘");
  assert.equal(
    prepareKbSearchText("PG17切换复盘与后续优化路线图"),
    "PG17 切换 换复 复盘 盘与 与后 后续 续优 优化 化路 路线 线图",
  );
  assert.equal(prepareKbSearchText("第1版"), "第 1 版");
  assert.equal(prepareKbSearchText("テスト運用"), "テス スト ト運 運用");
  assert.deepEqual(tokenizeKbQueryTerms("PG17 切换"), ["pg17", "切换"]);
  assert.deepEqual(tokenizeKbQueryTerms("存储迁移"), ["存储", "储迁", "迁移"]);
  assert.deepEqual(tokenizeKbQueryTerms("的"), ["的"]);
  assert.ok(!tokenizeKbQueryTerms("可复用的存储迁移前置").includes("的"));

  const zhMd = [
    "<!-- page:1 -->",
    "# PG17切换复盘与后续优化路线图",
    "",
    "<!-- page:2 -->",
    "## 存储架构",
    "",
    "可复用的存储迁移前置",
  ].join("\n");
  const outline = parseMarkdownOutline(zhMd);
  const hit = locateKbSearchHit({
    manifest: { title: "PG17切换复盘与后续优化路线图", aliases: [], summary: "复盘总结", outline },
    viewMarkdown: zhMd,
    queryTerms: tokenizeKbQueryTerms("存储迁移"),
  });
  assert.deepEqual(hit.matchedFields, ["body"]);
  assert.equal(hit.hitHeading, "存储架构");
  assert.equal(hit.hitLine, 7);
  assert.equal(hit.hitPage, 2);
});
