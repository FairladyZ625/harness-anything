// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import {
  KB_EXCEL_MAX_VIEW_BYTES,
  KB_INGEST_ADAPTER_SCHEMA,
  detectKbIngestFormat,
  kbRenderedPageAssetPath,
  validateKbIngestAdapterIngestResultV1,
  validateKbIngestAdapterRenderPageResultV1,
  validateSpreadsheetViewMarkdown,
} from "../src/domain/kb-ingest-adapter.ts";
import { readKbViewContent } from "../src/domain/kb-document-bundle.ts";
import { createKbReadRef, validateKbReadRefV1 } from "../src/domain/kb-document-event.ts";

test("detectKbIngestFormat maps all four office formats, CSV, and Markdown accurately", () => {
  assert.equal(detectKbIngestFormat("spec.docx")?.format, "docx");
  assert.equal(detectKbIngestFormat("RUNBOOK.PDF")?.supportsPageImage, true);
  assert.equal(detectKbIngestFormat("deck.pptx")?.supportsPageImage, true);
  assert.equal(detectKbIngestFormat("budget.xlsx")?.isSpreadsheet, true);
  assert.equal(detectKbIngestFormat("metrics.csv")?.isSpreadsheet, true);
  assert.equal(detectKbIngestFormat("notes.md")?.format, "markdown");
  assert.equal(detectKbIngestFormat("archive.tar.gz"), null);
  assert.equal(kbRenderedPageAssetPath(1), "assets/pages/page-1.png");
  assert.notEqual(kbRenderedPageAssetPath(1), "assets/slide1_logo.png");
});

test("validateSpreadsheetViewMarkdown rejects full-table Markdown dumps (>5 sample rows or >8 KiB) and missing source handle", () => {
  const validCard = [
    "# Budget",
    "",
    "Readonly source: `source.xlsx`.",
    "",
    "| SKU | Qty |",
    "| --- | --- |",
    "| A1 | 10 |",
    "| A2 | 20 |",
    "| A3 | 30 |",
    "| A4 | 40 |",
    "| A5 | 50 |",
  ].join("\n");
  const ok = validateSpreadsheetViewMarkdown(validCard, "source.xlsx");
  assert.equal(ok.ok, true);
  assert.equal(ok.maxTableDataRows, 5);
  assert.ok(ok.byteLength < KB_EXCEL_MAX_VIEW_BYTES);

  // Negative 1: 6 rows exceeds the 5-row sample limit
  const sixRows = `${validCard}\n| A6 | 60 |\n`;
  const tooManyRows = validateSpreadsheetViewMarkdown(sixRows, "source.xlsx");
  assert.equal(tooManyRows.ok, false);
  assert.equal(tooManyRows.code, "kb_excel_full_table_forbidden");

  // Negative 2: >8 KiB payload rejected even with <=5 rows
  const hugePayload = `# Huge\n\nsource.xlsx\n\n${"x".repeat(KB_EXCEL_MAX_VIEW_BYTES + 16)}`;
  const tooLarge = validateSpreadsheetViewMarkdown(hugePayload, "source.xlsx");
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.code, "kb_excel_full_table_forbidden");

  // Negative 3: missing source.xlsx reference rejected
  const noSource = "# Budget\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n";
  const missingSource = validateSpreadsheetViewMarkdown(noSource, "source.xlsx");
  assert.equal(missingSource.ok, false);

  // Full adapter result validation rejects rogue full-table Excel adapter
  const rogue = validateKbIngestAdapterIngestResultV1({
    schema: KB_INGEST_ADAPTER_SCHEMA,
    ok: true,
    adapterId: "rogue-excel/v1",
    adapterVersion: "1.0.0",
    format: "xlsx",
    title: "Rogue Dump",
    summary: "Dumped whole sheet.",
    sourceFilename: "source.xlsx",
    sourceMediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    viewMarkdown: sixRows,
  });
  assert.equal(rogue.ok, false);
  assert.equal(rogue.code, "kb_excel_full_table_forbidden");
});

test("validateKbIngestAdapterRenderPageResultV1 enforces PNG media type and preserves degraded codes", () => {
  const valid = validateKbIngestAdapterRenderPageResultV1({
    schema: KB_INGEST_ADAPTER_SCHEMA,
    ok: true,
    adapterId: "ha-office-pdf/v1",
    page: 2,
    mediaType: "image/png",
    base64: "iVBORw0KGgo=",
    renderer: "pdftoppm",
  });
  assert.equal(valid.ok, true);

  const degraded = validateKbIngestAdapterRenderPageResultV1({
    schema: KB_INGEST_ADAPTER_SCHEMA,
    ok: false,
    code: "kb_page_renderer_unavailable",
    message: "pdftoppm not installed",
    installHint: "brew install poppler",
  });
  assert.equal(degraded.ok, false);
  assert.equal(degraded.code, "kb_page_renderer_unavailable");
});

test("readKbViewContent slices exact <!-- page:N --> blocks and ignores fenced code anchors", () => {
  const md = [
    "# Runbook",
    "",
    "<!-- page:1 -->",
    "## Page 1",
    "```md",
    "<!-- page:99 -->",
    "```",
    "Page one fact.",
    "",
    "<!-- page:2 -->",
    "## Page 2",
    "Page two fact.",
  ].join("\n");

  const p1 = readKbViewContent(md, { page: 1 });
  assert.equal(p1.ok, true);
  if (p1.ok) {
    assert.equal(p1.mode, "page");
    assert.equal(p1.page, 1);
    assert.ok(p1.content.includes("Page one fact."));
    assert.ok(!p1.content.includes("Page two fact."));
  }

  const p2 = readKbViewContent(md, { page: 2 });
  assert.equal(p2.ok, true);
  if (p2.ok) {
    assert.ok(p2.content.includes("Page two fact."));
  }

  const fencedPage = readKbViewContent(md, { page: 99 });
  assert.equal(fencedPage.ok, false);
  if (!fencedPage.ok) {
    assert.equal(fencedPage.code, "kb_page_out_of_range");
  }
});

test("createKbReadRef produces sanitized locators for page text and page image reads", () => {
  const pageTextRef = createKbReadRef({
    scope: "shared",
    docId: "doc_pdf_runbook",
    revision: 2,
    mode: "page",
    page: 3,
    startLine: 40,
    endLine: 68,
  });
  assert.equal(pageTextRef.ref, "doc_pdf_runbook@2");
  assert.equal(pageTextRef.range, "page:3 (L40..L68)");
  assert.deepEqual(validateKbReadRefV1(pageTextRef), []);

  const pageImageRef = createKbReadRef({
    scope: "local",
    docId: "doc_pptx_deck",
    revision: 1,
    mode: "image",
    page: 2,
  });
  assert.equal(pageImageRef.ref, "doc_pptx_deck@1");
  assert.equal(pageImageRef.range, "image:page:2");
  assert.deepEqual(validateKbReadRefV1(pageImageRef), []);
});
