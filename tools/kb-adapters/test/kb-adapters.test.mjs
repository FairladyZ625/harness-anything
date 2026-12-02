// harness-test-tier: fast
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleAdapterRequest } from "../cli.mjs";
import { SAMPLE_PNG_BYTES, writeAllOfficeFixtures } from "../fixtures/generate-office-fixtures.mjs";
import {
  KB_EXCEL_MAX_SAMPLE_ROWS,
  KB_EXCEL_MAX_VIEW_BYTES,
  validateKbIngestAdapterIngestResultV1,
  validateKbIngestAdapterRenderPageResultV1,
} from "@harness-anything/kernel/internal/domain/kb-ingest-adapter.ts";
import {
  parseMarkdownOutline,
  readKbViewContent,
} from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

function runCliStdio(request, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [CLI_PATH],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env, windowsHide: true },
      (error, stdout, stderr) => {
        if (!stdout?.trim() && error) {
          reject(new Error(stderr || error.message));
          return;
        }
        resolve({ exitCode: error?.code ?? 0, parsed: JSON.parse(stdout.trim()) });
      },
    );
    child.stdin.end(`${JSON.stringify(request)}\n`, "utf8");
  });
}

test("Office four-format adapters ingest real .docx/.pdf/.pptx/.xlsx/.csv fixtures with strict Excel <8 KiB Schema card", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ha-kb-adapters-test-"));
  try {
    const fixtures = writeAllOfficeFixtures(dir, { xlsxRowCount: 5000 });

    // 1. Word (.docx): heading tree + regular table + embedded PNG asset + comments appendix
    const docxRes = await handleAdapterRequest({
      schema: "kb-ingest-adapter/v1",
      operation: "ingest",
      filePath: fixtures.docxPath,
      filename: "architecture-spec.docx",
      extension: ".docx",
    });
    assert.equal(docxRes.ok, true);
    assert.equal(validateKbIngestAdapterIngestResultV1(docxRes).ok, true);
    assert.equal(docxRes.sourceFilename, "source.docx");
    assert.ok(docxRes.viewMarkdown.includes("# Constitutional Library Architecture Spec"));
    assert.ok(docxRes.viewMarkdown.includes("## Format Routing Matrix"));
    assert.ok(docxRes.viewMarkdown.includes("| Word (.docx) |"));
    assert.ok(docxRes.viewMarkdown.includes("## Comments Appendix"));
    assert.ok(docxRes.viewMarkdown.includes("Reviewer A"));
    assert.ok(docxRes.viewMarkdown.includes("![topology.png](assets/topology.png)"));
    assert.equal(docxRes.assets.length, 1);
    assert.equal(docxRes.assets[0].path, "assets/topology.png");
    assert.equal(docxRes.assets[0].mediaType, "image/png");
    assert.deepEqual(Buffer.from(docxRes.assets[0].base64, "base64"), SAMPLE_PNG_BYTES);
    const docxOutline = parseMarkdownOutline(docxRes.viewMarkdown);
    assert.ok(docxOutline.some((h) => h.heading === "Format Routing Matrix" && h.level === 2));
    assert.ok(docxOutline.some((h) => h.heading === "Comments Appendix" && h.level === 2));

    // 2. PDF (.pdf): page anchors + page slicing via readKbViewContent
    const pdfRes = await handleAdapterRequest({
      schema: "kb-ingest-adapter/v1",
      operation: "ingest",
      filePath: fixtures.pdfPath,
      filename: "incident-runbook.pdf",
      extension: ".pdf",
    });
    assert.equal(pdfRes.ok, true);
    assert.equal(validateKbIngestAdapterIngestResultV1(pdfRes).ok, true);
    assert.equal(pdfRes.pageCount, 3);
    assert.equal(pdfRes.title, "Production Incident Runbook");
    assert.ok(pdfRes.viewMarkdown.includes("<!-- page:1 -->"));
    assert.ok(pdfRes.viewMarkdown.includes("<!-- page:2 -->"));
    assert.ok(pdfRes.viewMarkdown.includes("<!-- page:3 -->"));
    const page2 = readKbViewContent(pdfRes.viewMarkdown, { page: 2 });
    assert.equal(page2.ok, true);
    if (page2.ok) {
      assert.equal(page2.mode, "page");
      assert.equal(page2.page, 2);
      assert.ok(page2.content.includes("Failover Recovery Procedure"));
      assert.ok(!page2.content.includes("Postmortem Audit Trail"));
    }

    // 3. PPT (.pptx): slide sections + page anchors + Speaker Notes + slide image asset
    const pptxRes = await handleAdapterRequest({
      schema: "kb-ingest-adapter/v1",
      operation: "ingest",
      filePath: fixtures.pptxPath,
      filename: "kb-overview.pptx",
      extension: ".pptx",
    });
    assert.equal(pptxRes.ok, true);
    assert.equal(validateKbIngestAdapterIngestResultV1(pptxRes).ok, true);
    assert.equal(pptxRes.pageCount, 3);
    assert.ok(pptxRes.viewMarkdown.includes("<!-- page:2 -->"));
    assert.ok(pptxRes.viewMarkdown.includes("## Slide 2: Document Bundle Design"));
    assert.ok(pptxRes.viewMarkdown.includes("### Speaker Notes (Slide 2)"));
    assert.ok(pptxRes.viewMarkdown.includes("--page N --mode image"));
    assert.equal(pptxRes.assets.length, 1);
    assert.equal(pptxRes.assets[0].page, 1);
    const slide3 = readKbViewContent(pptxRes.viewMarkdown, { page: 3 });
    assert.equal(slide3.ok, true);
    if (slide3.ok) {
      assert.ok(slide3.content.includes("Offline Retrieval Evaluation"));
      assert.ok(slide3.content.includes("stale poisoning guard"));
    }

    // 4. Excel (.xlsx): 5,000 rows + formulas -> Schema card strictly < 8 KiB, <= 5 sample rows, original SHA-256 intact
    const xlsxBytes = readFileSync(fixtures.xlsxPath);
    const xlsxSha = createHash("sha256").update(xlsxBytes).digest("hex");
    const xlsxRes = await runCliStdio({
      schema: "kb-ingest-adapter/v1",
      operation: "ingest",
      filePath: fixtures.xlsxPath,
      filename: "quarterly-ledger.xlsx",
      extension: ".xlsx",
    });
    assert.equal(xlsxRes.exitCode, 0);
    assert.equal(xlsxRes.parsed.ok, true);
    assert.equal(validateKbIngestAdapterIngestResultV1(xlsxRes.parsed).ok, true);
    const viewBytes = Buffer.byteLength(xlsxRes.parsed.viewMarkdown, "utf8");
    assert.ok(
      viewBytes < KB_EXCEL_MAX_VIEW_BYTES,
      `Expected 5,000-row Excel view.md < ${KB_EXCEL_MAX_VIEW_BYTES} bytes, got ${viewBytes}`,
    );
    assert.equal(xlsxRes.parsed.spreadsheetMeta.sheetCount, 2);
    assert.equal(xlsxRes.parsed.spreadsheetMeta.totalRows, 5003);
    assert.equal(xlsxRes.parsed.spreadsheetMeta.formulaCount, fixtures.xlsxExpected.formulaCount);
    assert.equal(xlsxRes.parsed.spreadsheetMeta.fullTableMarkdownProhibited, true);
    assert.equal(xlsxRes.parsed.spreadsheetMeta.sheets[0].sampleRowCount, KB_EXCEL_MAX_SAMPLE_ROWS);
    assert.ok(xlsxRes.parsed.viewMarkdown.includes("source.xlsx"));
    assert.ok(xlsxRes.parsed.viewMarkdown.includes("SUM(Ledger!E2:E5001)"));
    assert.ok(!xlsxRes.parsed.viewMarkdown.includes("SKU-05000"));
    assert.equal(createHash("sha256").update(readFileSync(fixtures.xlsxPath)).digest("hex"), xlsxSha);

    // 5. CSV (.csv): 5,000 rows -> Schema card strictly < 8 KiB
    const csvRes = await handleAdapterRequest({
      schema: "kb-ingest-adapter/v1",
      operation: "ingest",
      filePath: fixtures.csvPath,
      filename: "quarterly-ledger.csv",
      extension: ".csv",
    });
    assert.equal(csvRes.ok, true);
    assert.equal(validateKbIngestAdapterIngestResultV1(csvRes).ok, true);
    assert.ok(Buffer.byteLength(csvRes.viewMarkdown, "utf8") < KB_EXCEL_MAX_VIEW_BYTES);
    assert.equal(csvRes.spreadsheetMeta.totalRows, 5000);
    assert.ok(!csvRes.viewMarkdown.includes("SKU-04999"));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

test("PDF and PPTX --mode image rendering: deterministic degradation when renderer absent & valid PNG when configured", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ha-kb-render-test-"));
  try {
    const fixtures = writeAllOfficeFixtures(dir, { xlsxRowCount: 20 });

    // Negative control 1: no external renderer installed -> deterministic kb_page_renderer_unavailable
    const pdfDegraded = await handleAdapterRequest(
      {
        schema: "kb-ingest-adapter/v1",
        operation: "render-page",
        filePath: fixtures.pdfPath,
        filename: "incident-runbook.pdf",
        extension: ".pdf",
        page: 2,
        format: "png",
      },
      { env: { ...process.env, HA_KB_DISABLE_EXTERNAL_RENDERERS: "1" } },
    );
    assert.equal(pdfDegraded.ok, false);
    assert.equal(pdfDegraded.code, "kb_page_renderer_unavailable");
    assert.ok(pdfDegraded.installHint.includes("poppler"));
    assert.ok(pdfDegraded.fallbackAction.includes("--mode text"));

    const pptxDegraded = await handleAdapterRequest(
      {
        schema: "kb-ingest-adapter/v1",
        operation: "render-page",
        filePath: fixtures.pptxPath,
        filename: "kb-overview.pptx",
        extension: ".pptx",
        page: 1,
        format: "png",
      },
      { env: { ...process.env, HA_KB_DISABLE_EXTERNAL_RENDERERS: "1" } },
    );
    assert.equal(pptxDegraded.ok, false);
    assert.equal(pptxDegraded.code, "kb_page_renderer_unavailable");
    assert.ok(pptxDegraded.installHint.includes("LibreOffice"));

    // Negative control 2: out-of-range page rejected deterministically
    const outOfRange = await handleAdapterRequest(
      {
        schema: "kb-ingest-adapter/v1",
        operation: "render-page",
        filePath: fixtures.pdfPath,
        filename: "incident-runbook.pdf",
        extension: ".pdf",
        page: 99,
        format: "png",
      },
      { env: { ...process.env, HA_KB_DISABLE_EXTERNAL_RENDERERS: "1" } },
    );
    assert.equal(outOfRange.ok, false);
    assert.equal(outOfRange.code, "kb_page_out_of_range");

    // Positive control: custom renderer emits a real 1x1 PNG
    const mockRenderer = path.join(dir, "mock-renderer.mjs");
    writeFileSync(
      mockRenderer,
      [
        'import { writeFileSync } from "node:fs";',
        `const PNG = Buffer.from("${SAMPLE_PNG_BYTES.toString("base64")}", "base64");`,
        "writeFileSync(process.argv[4], PNG);",
      ].join("\n"),
      "utf8",
    );

    const pdfOk = await handleAdapterRequest(
      {
        schema: "kb-ingest-adapter/v1",
        operation: "render-page",
        filePath: fixtures.pdfPath,
        filename: "incident-runbook.pdf",
        extension: ".pdf",
        page: 2,
        format: "png",
      },
      { env: { ...process.env, HA_KB_PDF_RENDERER_CMD: mockRenderer } },
    );
    assert.equal(pdfOk.ok, true);
    assert.equal(validateKbIngestAdapterRenderPageResultV1(pdfOk).ok, true);
    assert.equal(pdfOk.mediaType, "image/png");
    assert.equal(pdfOk.width, 1);
    assert.equal(pdfOk.height, 1);
    assert.deepEqual(Buffer.from(pdfOk.base64, "base64"), SAMPLE_PNG_BYTES);

    const pptxOk = await handleAdapterRequest(
      {
        schema: "kb-ingest-adapter/v1",
        operation: "render-page",
        filePath: fixtures.pptxPath,
        filename: "kb-overview.pptx",
        extension: ".pptx",
        page: 3,
        format: "png",
      },
      { env: { ...process.env, HA_KB_PPTX_RENDERER_CMD: mockRenderer } },
    );
    assert.equal(pptxOk.ok, true);
    assert.equal(validateKbIngestAdapterRenderPageResultV1(pptxOk).ok, true);
    assert.equal(pptxOk.page, 3);

    // Negative control 3: corrupt .docx archive returns structured kb_ingest_failed instead of throwing
    const corruptDocx = path.join(dir, "corrupt.docx");
    writeFileSync(corruptDocx, Buffer.from("not-a-valid-zip-archive", "utf8"));
    const corruptDocxResult = await handleAdapterRequest({
      schema: "kb-ingest-adapter/v1",
      operation: "ingest",
      filePath: corruptDocx,
      filename: "corrupt.docx",
      extension: ".docx",
    });
    assert.equal(corruptDocxResult.ok, false);
    assert.equal(corruptDocxResult.code, "kb_ingest_failed");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
