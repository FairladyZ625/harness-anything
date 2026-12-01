// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import { seedSettingsEvent } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ADAPTER_SCRIPT = path.join(REPO_ROOT, "tools", "kb-adapters", "cli.mjs");
const ADAPTER_FIXTURE_GEN = path.join(REPO_ROOT, "tools", "kb-adapters", "fixtures", "generate-office-fixtures.mjs");

function git(rootDir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}

function parseEvidence<T>(receipt: unknown): T {
  const rec = receipt as { readonly outcome?: unknown; readonly evidence?: unknown };
  assert.equal(rec.outcome, "applied", `Expected applied receipt, got: ${JSON.stringify(receipt)}`);
  assert.equal(typeof rec.evidence, "string", `Expected JSON evidence in receipt: ${JSON.stringify(receipt)}`);
  return JSON.parse(rec.evidence as string) as T;
}

test("Daemon KB end-to-end: four office formats import, outline/section/page read, Excel SHA-256 + sourceHandle, and --mode image render/degradation", async (t) => {
  if (!existsSync(ADAPTER_SCRIPT) || !existsSync(ADAPTER_FIXTURE_GEN)) {
    t.skip("requires optional tools/kb-adapters/ plugin package");
    return;
  }
  const { SAMPLE_PNG_BYTES, writeAllOfficeFixtures } = (await import(pathToFileURL(ADAPTER_FIXTURE_GEN).href)) as {
    readonly SAMPLE_PNG_BYTES: Buffer;
    readonly writeAllOfficeFixtures: (
      outputDir: string,
      options: { readonly xlsxRowCount: number },
    ) => {
      readonly docxPath: string;
      readonly pdfPath: string;
      readonly pptxPath: string;
      readonly xlsxPath: string;
    };
  };
  const parent = mkdtempSync(path.join(tmpdir(), "ha-kb-office-daemon-"));
  const rootDir = path.join(parent, "repo");
  const userRoot = path.join(parent, "user");
  const fixturesDir = path.join(parent, "fixtures");
  const repoId = "kb-office";
  const ids = { admin: 6201, writer: 6202 } as const;

  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "KB Office Test");
  git(rootDir, "config", "user.email", "kb-office@example.invalid");
  git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: kb-office\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "--quiet", "-m", "harness");

  const authority = openPersistentWriterEpoch({
    stateRoot: path.join(userRoot, "fleet"),
    holderId: "kb-office-seed",
  });
  try {
    const lease = authority.acquire(repoId);
    seedSettingsEvent({
      rootDir,
      repoId,
      writerEpochFence: {
        schema: "harness-writer-epoch-fence/v1",
        stateRoot: path.join(userRoot, "fleet"),
        repoId,
        holderId: lease.holderId,
        epoch: lease.epoch,
      },
    });
  } finally {
    authority.close();
  }

  await signInPolicyTestUser(userRoot, "admin", [repoId], "admin");
  await signInPolicyTestUser(userRoot, "writer", [repoId], "contributor");

  const host = await openDaemonHost({ daemonId: "kb-office-test", userRoot });
  await host.attachmentsSettled();

  const auth = (person: keyof typeof ids) => {
    signInAt(userRoot, person);
    return {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: ids[person], source: "unix-socket-filesystem-owner-boundary" },
    } as const;
  };

  try {
    await host.admin({ kind: "register", rootDir, repoId }, auth("admin"));
    const fixtures = writeAllOfficeFixtures(fixturesDir, { xlsxRowCount: 5000 });
    const adapterScript = ADAPTER_SCRIPT;
    const { handleAdapterRequest } = (await import(pathToFileURL(ADAPTER_SCRIPT).href)) as {
      readonly handleAdapterRequest: (req: Record<string, unknown>) => Promise<{
        readonly ok: boolean;
        readonly title: string;
        readonly summary: string;
        readonly sourceFilename: string;
        readonly sourceMediaType: string;
        readonly viewMarkdown: string;
        readonly assets?: readonly {
          readonly path: string;
          readonly mediaType: string;
          readonly base64: string;
          readonly page?: number;
        }[];
      }>;
    };

    const runImport = async (input: {
      readonly filePath: string;
      readonly docId: string;
      readonly scope: "local" | "shared";
      readonly domain: string;
      readonly allowedReaders?: readonly string[];
      readonly actor?: keyof typeof ids;
    }) => {
      const ingested = await handleAdapterRequest({
        schema: "kb-ingest-adapter/v1",
        operation: "ingest",
        filePath: input.filePath,
        filename: path.basename(input.filePath),
        extension: path.extname(input.filePath).toLowerCase(),
      });
      assert.equal(ingested.ok, true, JSON.stringify(ingested));
      const sourceBytes = readFileSync(input.filePath);
      const receipt = await host.run(
        repoId,
        {
          kind: "kb-put",
          docId: input.docId,
          scope: input.scope,
          title: ingested.title,
          summary: ingested.summary,
          domain: input.domain,
          content: ingested.viewMarkdown,
          sourceFilename: ingested.sourceFilename,
          sourceMediaType: ingested.sourceMediaType,
          sourceBytesBase64: sourceBytes.toString("base64"),
          ...(input.allowedReaders ? { allowedReaders: input.allowedReaders } : {}),
          ...(ingested.assets ? { assets: ingested.assets } : {}),
        },
        auth(input.actor ?? "writer"),
      );
      return { ...receipt, ok: receipt.outcome === "applied" };
    };

    // 1. Import Word (.docx) into shared scope -> verify outline & Comments Appendix read
    const docxImport = await runImport({
      filePath: fixtures.docxPath,
      docId: "doc_office_docx",
      scope: "shared",
      domain: "architecture",
    });
    assert.equal(docxImport.ok, true, JSON.stringify(docxImport));
    const docxOutline = parseEvidence<{ readonly outline: readonly { readonly heading: string }[] }>(
      await host.run(repoId, { kind: "kb-outline", docId: "doc_office_docx", scope: "shared" }, auth("writer")),
    );
    assert.ok(docxOutline.outline.some((h) => h.heading === "Format Routing Matrix"));
    assert.ok(docxOutline.outline.some((h) => h.heading === "Comments Appendix"));
    const docxSection = parseEvidence<{ readonly content: string }>(
      await host.run(
        repoId,
        { kind: "kb-read", docId: "doc_office_docx", scope: "shared", section: "Comments Appendix" },
        auth("writer"),
      ),
    );
    assert.ok(docxSection.content.includes("Reviewer A"));

    // 2. Import 5,000-row Excel (.xlsx) into local scope -> verify SHA-256 intact, view.md < 8 KiB, readonly sourceHandle
    const origXlsxSha = createHash("sha256").update(readFileSync(fixtures.xlsxPath)).digest("hex");
    const xlsxImport = await runImport({
      filePath: fixtures.xlsxPath,
      docId: "doc_office_xlsx",
      scope: "local",
      domain: "finance",
    });
    assert.equal(xlsxImport.ok, true, JSON.stringify(xlsxImport));
    const xlsxRead = parseEvidence<{
      readonly content: string;
      readonly sourceHandle?: { readonly filename: string; readonly sha256: string; readonly localPath?: string };
    }>(
      await host.run(repoId, { kind: "kb-read", docId: "doc_office_xlsx", scope: "local", full: true }, auth("writer")),
    );
    assert.ok(Buffer.byteLength(xlsxRead.content, "utf8") < 8192);
    assert.equal(xlsxRead.sourceHandle?.filename, "source.xlsx");
    assert.equal(xlsxRead.sourceHandle?.sha256, origXlsxSha);
    assert.ok(xlsxRead.sourceHandle?.localPath);
    assert.equal(
      createHash("sha256").update(readFileSync(xlsxRead.sourceHandle!.localPath!)).digest("hex"),
      origXlsxSha,
    );

    // 3. Import PDF (.pdf) into shared scope -> verify --page 2 text read + --mode image degraded + --mode image rendered
    const pdfImport = await runImport({
      filePath: fixtures.pdfPath,
      docId: "doc_office_pdf",
      scope: "shared",
      domain: "operations",
    });
    assert.equal(pdfImport.ok, true, JSON.stringify(pdfImport));
    const pdfPageText = parseEvidence<{ readonly mode: string; readonly page: number; readonly content: string }>(
      await host.run(
        repoId,
        { kind: "kb-read", docId: "doc_office_pdf", scope: "shared", page: 2, mode: "text" },
        auth("writer"),
      ),
    );
    assert.equal(pdfPageText.mode, "page");
    assert.equal(pdfPageText.page, 2);
    assert.ok(pdfPageText.content.includes("Failover Recovery Procedure"));

    // 3a. Negative control: absent adapter / no renderer -> deterministic kb_page_renderer_unavailable
    const prevAdapterEnv = process.env.HA_KB_INGEST_ADAPTER;
    const prevDisableEnv = process.env.HA_KB_DISABLE_EXTERNAL_RENDERERS;
    try {
      process.env.HA_KB_INGEST_ADAPTER = "";
      process.env.HA_KB_DISABLE_EXTERNAL_RENDERERS = "1";
      const degradedImg = await host.run(
        repoId,
        {
          kind: "kb-read",
          docId: "doc_office_pdf",
          scope: "shared",
          page: 2,
          mode: "image",
          adapter: adapterScript,
        },
        auth("writer"),
      );
      assert.equal(degradedImg.outcome, "op_rejected");
      assert.equal(degradedImg.code, "kb_page_renderer_unavailable");
    } finally {
      if (prevAdapterEnv === undefined) delete process.env.HA_KB_INGEST_ADAPTER;
      else process.env.HA_KB_INGEST_ADAPTER = prevAdapterEnv;
      if (prevDisableEnv === undefined) delete process.env.HA_KB_DISABLE_EXTERNAL_RENDERERS;
      else process.env.HA_KB_DISABLE_EXTERNAL_RENDERERS = prevDisableEnv;
    }

    // 3b. Positive control: custom mock adapter returns real PNG for page 2
    const mockAdapter = path.join(fixturesDir, "mock-image-adapter.mjs");
    writeFileSync(
      mockAdapter,
      [
        `const PNG = "${SAMPLE_PNG_BYTES.toString("base64")}";`,
        "let raw = '';",
        "process.stdin.on('data', (c) => (raw += c));",
        "process.stdin.on('end', () => {",
        "  const req = JSON.parse(raw);",
        '  console.log(JSON.stringify({ schema: "kb-ingest-adapter/v1", ok: true, adapterId: "mock-img/v1", page: req.page, mediaType: "image/png", base64: PNG, renderer: "mock-renderer", width: 1, height: 1 }));',
        "});",
      ].join("\n"),
      "utf8",
    );
    const renderedImgReceipt = await host.run(
      repoId,
      {
        kind: "kb-read",
        docId: "doc_office_pdf",
        scope: "shared",
        page: 2,
        mode: "image",
        adapter: mockAdapter,
      },
      auth("writer"),
    );
    const renderedImg = parseEvidence<{
      readonly mode: string;
      readonly page: number;
      readonly mediaType: string;
      readonly base64: string;
      readonly renderer: string;
      readonly cached: boolean;
      readonly readRef: { readonly ref: string; readonly scope: string; readonly range: string };
    }>(renderedImgReceipt);
    assert.equal(renderedImg.mode, "image");
    assert.equal(renderedImg.page, 2);
    assert.equal(renderedImg.mediaType, "image/png");
    assert.equal(renderedImg.renderer, "mock-renderer");
    assert.equal(renderedImg.cached, false);
    assert.deepEqual(Buffer.from(renderedImg.base64, "base64"), SAMPLE_PNG_BYTES);
    assert.equal(renderedImg.readRef.ref, "doc_office_pdf@1");
    assert.equal(renderedImg.readRef.range, "image:page:2");
    const renderedReadRefs = (
      renderedImgReceipt as { readonly readRefs?: readonly { readonly ref: string; readonly range: string }[] }
    ).readRefs;
    assert.ok(
      Array.isArray(renderedReadRefs) &&
        renderedReadRefs.some((r) => r.ref === "doc_office_pdf@1" && r.range === "image:page:2"),
    );

    // 4. Import PPTX (.pptx) into local scope -> slide 1 has cached PNG asset, slide 3 text read has Speaker Notes
    const pptxImport = await runImport({
      filePath: fixtures.pptxPath,
      docId: "doc_office_pptx",
      scope: "local",
      domain: "architecture",
    });
    assert.equal(pptxImport.ok, true, JSON.stringify(pptxImport));
    const pptxCachedReceipt = await host.run(
      repoId,
      { kind: "kb-read", docId: "doc_office_pptx", scope: "local", page: 1, mode: "image" },
      auth("writer"),
    );
    const pptxCachedImg = parseEvidence<{
      readonly cached: boolean;
      readonly page: number;
      readonly base64: string;
      readonly readRef: { readonly ref: string; readonly range: string };
    }>(pptxCachedReceipt);
    assert.equal(pptxCachedImg.cached, true);
    assert.equal(pptxCachedImg.page, 1);
    assert.deepEqual(Buffer.from(pptxCachedImg.base64, "base64"), SAMPLE_PNG_BYTES);
    assert.equal(pptxCachedImg.readRef.ref, "doc_office_pptx@1");
    assert.equal(pptxCachedImg.readRef.range, "image:page:1");
    const cachedReadRefs = (
      pptxCachedReceipt as { readonly readRefs?: readonly { readonly ref: string; readonly range: string }[] }
    ).readRefs;
    assert.ok(
      Array.isArray(cachedReadRefs) &&
        cachedReadRefs.some((r) => r.ref === "doc_office_pptx@1" && r.range === "image:page:1"),
    );

    const pptxSlide3 = parseEvidence<{
      readonly content: string;
      readonly readRef: { readonly ref: string; readonly range: string };
    }>(
      await host.run(
        repoId,
        { kind: "kb-read", docId: "doc_office_pptx", scope: "local", page: 3, mode: "text" },
        auth("writer"),
      ),
    );
    assert.ok(pptxSlide3.content.includes("Speaker Notes (Slide 3)"));
    assert.equal(pptxSlide3.readRef.ref, "doc_office_pptx@1");
    assert.ok(pptxSlide3.readRef.range.startsWith("page:3 ("));

    // 5. End-to-end S2 kb-search over all four imported Office formats -> locate exact section/page via outline/read
    const searchDocx = parseEvidence<{
      readonly hits: readonly { readonly card: { readonly docId: string }; readonly hitHeading: string | null }[];
    }>(await host.run(repoId, { kind: "kb-search", query: "Format Routing Matrix", scope: "all" }, auth("writer")));
    assert.ok(
      searchDocx.hits.some((hit) => hit.card.docId === "doc_office_docx"),
      JSON.stringify(searchDocx),
    );

    const searchPdf = parseEvidence<{
      readonly hits: readonly { readonly card: { readonly docId: string }; readonly hitPage: number | null }[];
    }>(
      await host.run(repoId, { kind: "kb-search", query: "Failover Recovery Procedure", scope: "all" }, auth("writer")),
    );
    const pdfHit = searchPdf.hits.find((hit) => hit.card.docId === "doc_office_pdf");
    assert.ok(pdfHit, JSON.stringify(searchPdf));
    assert.equal(pdfHit.hitPage, 2);

    const searchPptx = parseEvidence<{
      readonly hits: readonly { readonly card: { readonly docId: string }; readonly hitPage: number | null }[];
    }>(await host.run(repoId, { kind: "kb-search", query: "Speaker Notes", scope: "all" }, auth("writer")));
    assert.ok(
      searchPptx.hits.some((hit) => hit.card.docId === "doc_office_pptx"),
      JSON.stringify(searchPptx),
    );

    const searchXlsx = parseEvidence<{
      readonly hits: readonly { readonly card: { readonly docId: string } }[];
    }>(await host.run(repoId, { kind: "kb-search", query: "Ledger", scope: "local" }, auth("writer")));
    assert.ok(
      searchXlsx.hits.some((hit) => hit.card.docId === "doc_office_xlsx"),
      JSON.stringify(searchXlsx),
    );

    // 6. S2 pre-filter ACL on `--mode image`: unauthorized contributor is rejected before any renderer runs; admin succeeds
    const restrictedPdfImport = await runImport({
      filePath: fixtures.pdfPath,
      docId: "doc_office_pdf_restricted",
      scope: "shared",
      domain: "operations",
      allowedReaders: ["person:admin"],
      actor: "admin",
    });
    assert.equal(restrictedPdfImport.ok, true, JSON.stringify(restrictedPdfImport));

    const deniedSearch = parseEvidence<{
      readonly hits: readonly { readonly card: { readonly docId: string } }[];
    }>(
      await host.run(
        repoId,
        { kind: "kb-search", query: "Failover Recovery Procedure", scope: "shared" },
        auth("writer"),
      ),
    );
    assert.equal(
      deniedSearch.hits.some((hit) => hit.card.docId === "doc_office_pdf_restricted"),
      false,
    );

    const deniedImageRead = await host.run(
      repoId,
      {
        kind: "kb-read",
        docId: "doc_office_pdf_restricted",
        scope: "shared",
        page: 2,
        mode: "image",
        adapter: mockAdapter,
      },
      auth("writer"),
    );
    assert.equal(deniedImageRead.outcome, "op_rejected");
    assert.equal(deniedImageRead.code, "entity_not_found");

    const allowedImageRead = parseEvidence<{
      readonly mode: string;
      readonly page: number;
      readonly readRef: { readonly ref: string; readonly range: string };
    }>(
      await host.run(
        repoId,
        {
          kind: "kb-read",
          docId: "doc_office_pdf_restricted",
          scope: "shared",
          page: 2,
          mode: "image",
          adapter: mockAdapter,
        },
        auth("admin"),
      ),
    );
    assert.equal(allowedImageRead.mode, "image");
    assert.equal(allowedImageRead.page, 2);
    assert.equal(allowedImageRead.readRef.ref, "doc_office_pdf_restricted@1");
    assert.equal(allowedImageRead.readRef.range, "image:page:2");
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});
