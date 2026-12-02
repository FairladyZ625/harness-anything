// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { KbCommandError, executeKbPut } from "../src/commands/kb-write.ts";
import { prepareKbDocumentPageImage } from "../src/queries/kb-read.ts";
import {
  KB_DOCUMENT_BUNDLE_SCHEMA,
  parseMarkdownOutline,
  type KbDocumentBundleV1,
} from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import { sha256Text } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";

test("executeKbPut enforces Excel/CSV anti-bloat invariant at the single write authority", () => {
  let localPutCalled = false;
  const stubLocalStore = {
    putBundle: () => {
      localPutCalled = true;
      throw new Error("putBundle must not be called when spreadsheet guard rejects");
    },
  } as never;

  const sixRows = [
    "# Full Dump",
    "",
    "Readonly source: `source.xlsx`.",
    "",
    "| SKU | Qty |",
    "| --- | --- |",
    "| 1 | 10 |",
    "| 2 | 20 |",
    "| 3 | 30 |",
    "| 4 | 40 |",
    "| 5 | 50 |",
    "| 6 | 60 |",
  ].join("\n");

  assert.throws(
    () =>
      executeKbPut(
        { localStore: stubLocalStore, now: "2026-12-02T00:00:00.000Z" },
        {
          docId: "doc_excel_rows_guard",
          scope: "local",
          title: "Full Dump",
          domain: "finance",
          viewMarkdown: sixRows,
          sourceFilename: "source.xlsx",
          sourceMediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
      ),
    (error: unknown) => error instanceof KbCommandError && error.code === "kb_excel_full_table_forbidden",
  );
  assert.equal(localPutCalled, false);

  assert.throws(
    () =>
      executeKbPut(
        { localStore: stubLocalStore, now: "2026-12-02T00:00:00.000Z" },
        {
          docId: "doc_excel_size_guard",
          scope: "shared",
          title: "Oversized Sheet",
          domain: "finance",
          viewMarkdown: `# Huge\n\nsource.xlsx\n\n${"a".repeat(9000)}\n`,
          sourceMediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
      ),
    (error: unknown) => error instanceof KbCommandError && error.code === "kb_excel_full_table_forbidden",
  );

  assert.throws(
    () =>
      executeKbPut(
        { localStore: stubLocalStore, now: "2026-12-02T00:00:00.000Z" },
        {
          docId: "doc_csv_source_ref_guard",
          scope: "local",
          title: "CSV Without Source Handle",
          domain: "finance",
          viewMarkdown: "# Metrics\n\n| K | V |\n| --- | --- |\n| x | 1 |\n",
          sourceFilename: "source.csv",
        },
      ),
    (error: unknown) => error instanceof KbCommandError && error.code === "kb_excel_full_table_forbidden",
  );
});

test("prepareKbDocumentPageImage caches only canonical assets/pages/page-N.png and ignores embedded slide media", () => {
  const viewMarkdown = "# Deck\n\n<!-- page:1 -->\n## Slide 1\n";
  const embeddedBytes = new Uint8Array([1, 2, 3, 4]);
  const renderedBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const sourceBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

  const makeDeckBundle = (assets: KbDocumentBundleV1["assets"]): KbDocumentBundleV1 => ({
    schema: KB_DOCUMENT_BUNDLE_SCHEMA,
    docId: "doc_pptx_cache_check",
    scope: "local",
    revision: 1,
    manifest: {
      title: "Deck",
      aliases: [],
      summary: "Deck",
      domain: "architecture",
      tags: [],
      status: "active",
      relations: [],
      outline: parseMarkdownOutline(viewMarkdown),
    },
    source: {
      filename: "source.pptx",
      mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      sha256: sha256Text("source"),
      byteLength: sourceBytes.byteLength,
    },
    view: {
      filename: "view.md",
      mediaType: "text/markdown",
      sha256: sha256Text(viewMarkdown),
      byteLength: Buffer.byteLength(viewMarkdown),
      lineCount: 4,
    },
    assets,
    updatedAt: "2026-12-02T00:00:00.000Z",
  });

  // Case 1: Only embedded slide media (`assets/slide1_logo.png`) exists -> MUST return `kind: "render"`, never cached!
  const embeddedOnlyBundle = makeDeckBundle([
    {
      path: "assets/slide1_logo.png",
      mediaType: "image/png",
      sha256: sha256Text("embedded"),
      byteLength: embeddedBytes.byteLength,
      page: 1,
    },
  ]);
  const step1 = prepareKbDocumentPageImage(
    {
      localStore: {
        listBundles: () => [embeddedOnlyBundle],
        getBundle: () => embeddedOnlyBundle,
        readView: () => viewMarkdown,
        readSource: () => ({
          filename: "source.pptx",
          mediaType: embeddedOnlyBundle.source.mediaType,
          bytes: sourceBytes,
        }),
        readAsset: (_docId, assetPath) => (assetPath === "assets/slide1_logo.png" ? embeddedBytes : null),
      },
    },
    { docId: "doc_pptx_cache_check", scope: "local", page: 1, mode: "image" },
  );
  assert.equal(step1.kind, "render");

  // Case 2: Canonical `assets/pages/page-1.png` exists alongside embedded media -> hits cache for canonical page PNG only
  const withCanonicalPageBundle = makeDeckBundle([
    {
      path: "assets/slide1_logo.png",
      mediaType: "image/png",
      sha256: sha256Text("embedded"),
      byteLength: embeddedBytes.byteLength,
      page: 1,
    },
    {
      path: "assets/pages/page-1.png",
      mediaType: "image/png",
      sha256: sha256Text("rendered-page-1"),
      byteLength: renderedBytes.byteLength,
      page: 1,
    },
  ]);
  const step2 = prepareKbDocumentPageImage(
    {
      localStore: {
        listBundles: () => [withCanonicalPageBundle],
        getBundle: () => withCanonicalPageBundle,
        readView: () => viewMarkdown,
        readSource: () => ({
          filename: "source.pptx",
          mediaType: withCanonicalPageBundle.source.mediaType,
          bytes: sourceBytes,
        }),
        readAsset: (_docId, assetPath) =>
          assetPath === "assets/pages/page-1.png"
            ? renderedBytes
            : assetPath === "assets/slide1_logo.png"
              ? embeddedBytes
              : null,
      },
    },
    { docId: "doc_pptx_cache_check", scope: "local", page: 1, mode: "image" },
  );
  assert.equal(step2.kind, "cached");
  if (step2.kind === "cached") {
    assert.equal(step2.result.assetPath, "assets/pages/page-1.png");
    assert.equal(step2.result.renderer, "cached-asset");
    assert.deepEqual(Buffer.from(step2.result.base64, "base64"), Buffer.from(renderedBytes));
  }
});
