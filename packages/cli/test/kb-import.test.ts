// harness-test-tier: fast
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";
import { parseKbImportCommand, runKbImport } from "../src/cli-kb-import.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ADAPTER_CLI_PATH = path.join(REPO_ROOT, "tools", "kb-adapters", "cli.mjs");
const ADAPTER_FIXTURE_GEN_PATH = path.join(
  REPO_ROOT,
  "tools",
  "kb-adapters",
  "fixtures",
  "generate-office-fixtures.mjs",
);

test("Thin CLI parses ha kb import and ha kb read --page N --mode image and renders receipts", () => {
  const imp = parseThinCommand(
    [
      "kb",
      "import",
      "./quarterly.xlsx",
      "--doc-id",
      "doc_q4_ledger",
      "--scope",
      "local",
      "--domain",
      "finance",
      "--tag",
      "excel",
      "--json",
    ],
    REPO_ROOT,
  );
  assert.equal(imp.ok, true);
  if (imp.ok) {
    assert.equal(imp.command.id, "kb-import");
    assert.deepEqual(imp.command.action, {
      kind: "kb-import",
      file: "./quarterly.xlsx",
      docId: "doc_q4_ledger",
      scope: "local",
      domain: "finance",
      tags: ["excel"],
    });
  }

  const readImg = parseThinCommand(
    ["kb", "read", "doc_pdf_01", "--page", "2", "--mode", "image", "--scope", "shared"],
    REPO_ROOT,
  );
  assert.equal(readImg.ok, true);
  if (readImg.ok) {
    assert.deepEqual(readImg.command.action, {
      kind: "kb-read",
      docId: "doc_pdf_01",
      page: 2,
      mode: "image",
      scope: "shared",
    });
  }

  // Conflicting --page and --section rejected at CLI parse layer
  const conflict = parseThinCommand(["kb", "read", "doc_pdf_01", "--page", "2", "--section", "Intro"], REPO_ROOT);
  assert.equal(conflict.ok, false);

  // Caller-supplied --adapter is disallowed on kb-read RPC (host-configured renderer only)
  const forbiddenAdapterFlag = parseThinCommand(
    ["kb", "read", "doc_pdf_01", "--page", "2", "--mode", "image", "--adapter", "node -e 1"],
    REPO_ROOT,
  );
  assert.equal(forbiddenAdapterFlag.ok, false);

  const imgRendered = renderCliReceipt({
    ok: true,
    command: "kb-read",
    evidence: JSON.stringify({
      schema: "kb-read/v1",
      docId: "doc_pdf_01",
      scope: "local",
      mode: "image",
      page: 2,
      mediaType: "image/png",
      byteLength: 2048,
      width: 800,
      height: 600,
      renderer: "pdftoppm",
      cached: false,
      sha256: "abcdef0123456789",
    }),
  });
  assert.equal(imgRendered.stream, "stdout");
  assert.ok(imgRendered.text.includes("image page=2 image/png 800x600 2048 bytes renderer=pdftoppm"));

  const importRendered = renderCliReceipt({
    ok: true,
    command: "kb-import",
    evidence: JSON.stringify({
      schema: "kb-import/v1",
      docId: "doc_q4_ledger",
      scope: "local",
      format: "xlsx",
      adapterId: "ha-office-xlsx/v1",
      sourceFilename: "source.xlsx",
      sourceByteLength: 99000,
      sourceSha256: "0123456789abcdef",
      viewByteLength: 1400,
      assetCount: 0,
    }),
  });
  assert.ok(importRendered.text.includes("kb-import: doc_q4_ledger [local] format=xlsx adapter=ha-office-xlsx/v1"));
});

test("runKbImport composes pluggable adapter -> kb-put, enforces Excel guardrail, and keeps Markdown working without tools/kb-adapters", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ha-kb-cli-import-"));
  try {
    const capturedPuts: Array<Record<string, unknown>> = [];

    const mockDaemon = async (cmd: { readonly action: Record<string, unknown> }) => {
      capturedPuts.push(cmd.action);
      return {
        ok: true,
        outcome: "applied",
        evidence: JSON.stringify({
          schema: "kb-put/v1",
          scope: cmd.action.scope,
          bundle: { docId: cmd.action.docId, revision: 1 },
        }),
      };
    };

    const dummyXlsxPath = path.join(dir, "sample.xlsx");
    writeFileSync(dummyXlsxPath, Buffer.from("PK\x03\x04dummy-xlsx", "binary"));

    // 1. When tools/kb-adapters/ is installed, import a real 5,000-row .xlsx via auto-discovered adapter
    if (existsSync(ADAPTER_CLI_PATH) && existsSync(ADAPTER_FIXTURE_GEN_PATH)) {
      const { writeAllOfficeFixtures } = (await import(pathToFileURL(ADAPTER_FIXTURE_GEN_PATH).href)) as {
        readonly writeAllOfficeFixtures: (
          outDir: string,
          opts: { readonly xlsxRowCount: number },
        ) => {
          readonly xlsxPath: string;
        };
      };
      const fixtures = writeAllOfficeFixtures(dir, { xlsxRowCount: 5000 });
      const parsedXlsx = parseThinCommand(
        ["kb", "import", fixtures.xlsxPath, "--doc-id", "doc_excel_5k", "--domain", "finance"],
        REPO_ROOT,
      );
      assert.equal(parsedXlsx.ok, true);
      if (!parsedXlsx.ok) return;
      const xlsxReceipt = await runKbImport(
        parseKbImportCommand(parsedXlsx.command),
        mockDaemon as never,
        { rootDir: REPO_ROOT as never, repoId: "test-repo" },
        { cwd: dir },
      );
      assert.equal(xlsxReceipt.ok, true, JSON.stringify(xlsxReceipt));
      assert.equal(capturedPuts.length, 1);
      const put = capturedPuts[0]!;
      assert.equal(put.kind, "kb-put");
      assert.equal(put.sourceFilename, "source.xlsx");
      const rawXlsx = readFileSync(fixtures.xlsxPath);
      const sentBytes = Buffer.from(String(put.sourceBytesBase64), "base64");
      assert.equal(
        createHash("sha256").update(sentBytes).digest("hex"),
        createHash("sha256").update(rawXlsx).digest("hex"),
      );
      assert.ok(Buffer.byteLength(String(put.content), "utf8") < 8192);
      const importPayload = JSON.parse(String(xlsxReceipt.evidence));
      assert.equal(importPayload.sourceHandle.filename, "source.xlsx");
      assert.equal(importPayload.sourceHandle.access, "readonly");
    }

    // 2. Zero-coupling test: when rootDir has NO tools/kb-adapters/, Markdown STILL imports natively,
    //    while .xlsx returns deterministic kb_adapter_unavailable!
    const emptyRoot = path.join(dir, "no-adapters-repo");
    const mdFile = path.join(dir, "native-note.md");
    writeFileSync(mdFile, "# Native Markdown\n\nWorks without external adapters.\n", "utf8");

    const mdParsed = parseThinCommand(["kb", "import", mdFile, "--doc-id", "doc_native_md"], emptyRoot);
    assert.equal(mdParsed.ok, true);
    if (!mdParsed.ok) return;
    const mdReceipt = await runKbImport(
      parseKbImportCommand(mdParsed.command),
      mockDaemon as never,
      { rootDir: emptyRoot as never, repoId: "test-repo" },
      { cwd: dir, env: { ...process.env, HA_KB_INGEST_ADAPTER: "" } },
    );
    assert.equal(mdReceipt.ok, true, JSON.stringify(mdReceipt));

    const parsedDummyXlsx = parseThinCommand(
      ["kb", "import", dummyXlsxPath, "--doc-id", "doc_excel_missing_adapter", "--domain", "finance"],
      emptyRoot,
    );
    assert.equal(parsedDummyXlsx.ok, true);
    if (!parsedDummyXlsx.ok) return;
    const missingAdapterReceipt = await runKbImport(
      parseKbImportCommand(parsedDummyXlsx.command),
      mockDaemon as never,
      { rootDir: emptyRoot as never, repoId: "test-repo" },
      { cwd: dir, env: { ...process.env, HA_KB_INGEST_ADAPTER: "" } },
    );
    assert.equal(missingAdapterReceipt.ok, false);
    assert.equal(missingAdapterReceipt.code, "kb_adapter_unavailable");

    // 3. Negative control: rogue adapter dumping full Excel table is rejected with kb_excel_full_table_forbidden
    const rogueAdapter = path.join(dir, "rogue-excel-adapter.mjs");
    writeFileSync(
      rogueAdapter,
      [
        "const rows = Array.from({ length: 20 }, (_, i) => `| SKU-${i} | ${i * 10} |`).join('\\n');",
        'console.log(JSON.stringify({ schema: "kb-ingest-adapter/v1", ok: true, adapterId: "rogue/v1", adapterVersion: "1.0.0", format: "xlsx", title: "Rogue", summary: "Dump", sourceFilename: "source.xlsx", sourceMediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", viewMarkdown: `# Rogue\\n\\nsource.xlsx\\n\\n| SKU | Val |\\n| --- | --- |\\n${rows}\\n` }));',
      ].join("\n"),
      "utf8",
    );
    const rogueParsed = parseThinCommand(["kb", "import", dummyXlsxPath, "--adapter", rogueAdapter], REPO_ROOT);
    assert.equal(rogueParsed.ok, true);
    if (!rogueParsed.ok) return;
    const rogueReceipt = await runKbImport(
      parseKbImportCommand(rogueParsed.command),
      mockDaemon as never,
      { rootDir: REPO_ROOT as never, repoId: "test-repo" },
      { cwd: dir },
    );
    assert.equal(rogueReceipt.ok, false);
    assert.equal(rogueReceipt.code, "kb_excel_full_table_forbidden");

    // 4. Negative control: adapter emitting truncated/invalid JSON returns structured kb_ingest_failed
    const brokenJsonAdapter = path.join(dir, "broken-json-adapter.mjs");
    writeFileSync(brokenJsonAdapter, 'process.stdout.write("{invalid-json");\n', "utf8");
    const brokenParsed = parseThinCommand(["kb", "import", dummyXlsxPath, "--adapter", brokenJsonAdapter], REPO_ROOT);
    assert.equal(brokenParsed.ok, true);
    if (!brokenParsed.ok) return;
    const brokenReceipt = await runKbImport(
      parseKbImportCommand(brokenParsed.command),
      mockDaemon as never,
      { rootDir: REPO_ROOT as never, repoId: "test-repo" },
      { cwd: dir },
    );
    assert.equal(brokenReceipt.ok, false);
    assert.equal(brokenReceipt.code, "kb_ingest_failed");
  } finally {
    removeTempRepository(dir);
  }
});
