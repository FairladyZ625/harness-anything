// harness-test-tier: fast
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import { renderCliReceipt } from "../src/cli/receipt-render-registry.ts";

const ROOT = "/tmp/kb-cli-test" as never;

test("Thin CLI parses ha kb catalog, outline, read, put, and mount commands accurately", () => {
  const catalog = parseThinCommand(
    [
      "kb",
      "catalog",
      "--scope",
      "all",
      "--domain",
      "architecture",
      "--tag",
      "s1",
      "--include-archived",
      "--limit",
      "10",
      "--json",
    ],
    ROOT,
  );
  assert.equal(catalog.ok, true);
  if (catalog.ok) {
    assert.equal(catalog.command.json, true);
    assert.equal(catalog.command.method, "repo.task.read");
    assert.deepEqual(catalog.command.action, {
      kind: "kb-catalog",
      scope: "all",
      domain: "architecture",
      tag: "s1",
      includeArchived: true,
      limit: 10,
    });
  }

  const outline = parseThinCommand(["kb", "outline", "doc_spec_01", "--scope", "shared"], ROOT);
  assert.equal(outline.ok, true);
  if (outline.ok) {
    assert.equal(outline.command.method, "repo.task.read");
    assert.deepEqual(outline.command.action, {
      kind: "kb-outline",
      docId: "doc_spec_01",
      scope: "shared",
    });
  }

  const readSection = parseThinCommand(["kb", "read", "doc_spec_01", "--section", "1.2 Center-Shared"], ROOT);
  assert.equal(readSection.ok, true);
  if (readSection.ok) {
    assert.deepEqual(readSection.command.action, {
      kind: "kb-read",
      docId: "doc_spec_01",
      section: "1.2 Center-Shared",
    });
  }

  const readLines = parseThinCommand(["kb", "read", "doc_spec_01", "--lines", "10..25"], ROOT);
  assert.equal(readLines.ok, true);
  if (readLines.ok) {
    assert.deepEqual(readLines.command.action, {
      kind: "kb-read",
      docId: "doc_spec_01",
      lines: "10..25",
    });
  }

  // Conflicting read mode flags rejected at thin CLI boundary.
  const conflict = parseThinCommand(["kb", "read", "doc_spec_01", "--section", "Intro", "--full"], ROOT);
  assert.equal(conflict.ok, false);

  // Missing positional doc-id rejected cleanly.
  const missingDocId = parseThinCommand(["kb", "outline"], ROOT);
  assert.equal(missingDocId.ok, false);
  if (!missingDocId.ok) assert.equal(missingDocId.code, "missing_field");

  const put = parseThinCommand(
    [
      "kb",
      "put",
      "doc_spec_01",
      "--scope",
      "shared",
      "--title",
      "Spec",
      "--domain",
      "architecture",
      "--tag",
      "core",
      "--tag",
      "s1",
      "--content",
      "# Spec\n",
      "--expected-version",
      "0",
    ],
    ROOT,
  );
  assert.equal(put.ok, true);
  if (put.ok) {
    assert.equal(put.command.method, "repo.task.run");
    assert.deepEqual(put.command.action, {
      kind: "kb-put",
      docId: "doc_spec_01",
      scope: "shared",
      title: "Spec",
      domain: "architecture",
      tags: ["core", "s1"],
      content: "# Spec\n",
      expectedVersion: 0,
    });
  }

  const mount = parseThinCommand(
    ["kb", "mount", "--operation", "add", "--mount-id", "vault", "--path", "/tmp/vault", "--mode", "readonly"],
    ROOT,
  );
  assert.equal(mount.ok, true);
  if (mount.ok) {
    assert.equal(mount.command.method, "repo.task.run");
    assert.deepEqual(mount.command.action, {
      kind: "kb-mount",
      operation: "add",
      mountId: "vault",
      rootPath: "/tmp/vault",
      mode: "readonly",
    });
  }
});

test("Thin CLI renders human output for kb-catalog, kb-outline, and kb-read receipts", () => {
  const catalogRendered = renderCliReceipt({
    ok: true,
    command: "kb-catalog",
    evidence: JSON.stringify({
      schema: "kb-catalog/v1",
      items: [
        {
          docId: "doc_spec_01",
          scope: "shared",
          status: "active",
          domain: "architecture",
          title: "Spec",
          summary: "Core spec.",
        },
      ],
      nextCursor: "shared:doc_spec_01",
    }),
  });
  assert.equal(catalogRendered.stream, "stdout");
  assert.ok(catalogRendered.text.includes("DOC_ID\tSCOPE\tSTATUS\tDOMAIN\tTITLE\tSUMMARY"));
  assert.ok(catalogRendered.text.includes("doc_spec_01\tshared\tactive\tarchitecture\tSpec\tCore spec."));
  assert.ok(catalogRendered.text.includes("more: use --cursor shared:doc_spec_01"));

  const outlineRendered = renderCliReceipt({
    ok: true,
    command: "kb-outline",
    evidence: JSON.stringify({
      schema: "kb-outline/v1",
      docId: "doc_spec_01",
      scope: "shared",
      status: "active",
      title: "Spec",
      lineCount: 20,
      outline: [{ heading: "Overview", level: 1, startLine: 1, endLine: 20, slug: "overview", page: 1 }],
    }),
  });
  assert.ok(outlineRendered.text.includes("# Overview (L1..L20) [p.1]"));

  const readRendered = renderCliReceipt({
    ok: true,
    command: "kb-read",
    evidence: JSON.stringify({
      schema: "kb-read/v1",
      docId: "doc_spec_01",
      scope: "shared",
      mode: "section",
      section: "Overview",
      startLine: 1,
      endLine: 5,
      totalLines: 20,
      content: "# Overview\n\nBody.",
      readRef: {
        ref: "doc_spec_01@1",
        scope: "shared",
        docId: "doc_spec_01",
        revision: 1,
        range: "section:Overview (L1..L5)",
      },
    }),
  });
  assert.ok(readRendered.text.includes('section="Overview" L1..L5/20 ref=doc_spec_01@1'));
  assert.ok(readRendered.text.includes("# Overview\n\nBody."));
});

test("Thin CLI parses and renders ha kb search and ha kb trace commands", () => {
  const search = parseThinCommand(
    [
      "kb",
      "search",
      "tiered bm25",
      "--scope",
      "all",
      "--domain",
      "architecture",
      "--tag",
      "s2",
      "--include-archived",
      "--limit",
      "15",
    ],
    ROOT,
  );
  assert.equal(search.ok, true);
  if (search.ok) {
    assert.equal(search.command.method, "repo.task.read");
    assert.deepEqual(search.command.action, {
      kind: "kb-search",
      query: "tiered bm25",
      scope: "all",
      domain: "architecture",
      tag: "s2",
      includeArchived: true,
      limit: 15,
    });
  }

  const missingQuery = parseThinCommand(["kb", "search", "--scope", "shared"], ROOT);
  assert.equal(missingQuery.ok, false);
  if (!missingQuery.ok) assert.equal(missingQuery.code, "missing_field");

  const trace = parseThinCommand(["kb", "trace", "doc_spec_01", "--depth", "2", "--scope", "shared"], ROOT);
  assert.equal(trace.ok, true);
  if (trace.ok) {
    assert.equal(trace.command.method, "repo.task.read");
    assert.deepEqual(trace.command.action, {
      kind: "kb-trace",
      target: "doc_spec_01",
      depth: 2,
      scope: "shared",
    });
  }

  const putWithAclAndRelations = parseThinCommand(
    [
      "kb",
      "put",
      "doc_spec_02",
      "--scope",
      "shared",
      "--title",
      "Restricted Spec",
      "--relation",
      "supersedes:doc_spec_01",
      "--relation",
      "related_decision:decision/dec_D75C5F36D3E0C4D2346D4B3961",
      "--allow-reader",
      "person:admin",
      "--content",
      "# Restricted\n",
    ],
    ROOT,
  );
  assert.equal(putWithAclAndRelations.ok, true);
  if (putWithAclAndRelations.ok) {
    assert.deepEqual(putWithAclAndRelations.command.action, {
      kind: "kb-put",
      docId: "doc_spec_02",
      scope: "shared",
      title: "Restricted Spec",
      relations: ["supersedes:doc_spec_01", "related_decision:decision/dec_D75C5F36D3E0C4D2346D4B3961"],
      allowedReaders: ["person:admin"],
      content: "# Restricted\n",
    });
  }

  const searchRendered = renderCliReceipt({
    ok: true,
    command: "kb-search",
    evidence: JSON.stringify({
      schema: "kb-search/v1",
      query: "bm25",
      hits: [
        {
          scope: "shared",
          score: 3.1,
          hitHeading: "Ranking",
          hitLine: 12,
          hitPage: 2,
          card: {
            docId: "doc_spec_01",
            scope: "shared",
            status: "active",
            title: "BM25 Guide",
            summary: "Tiered weights.",
          },
        },
      ],
    }),
  });
  assert.ok(searchRendered.text.includes("DOC_ID\tSCOPE\tSTATUS\tHEADING\tLOC\tTITLE\tSUMMARY"));
  assert.ok(searchRendered.text.includes("doc_spec_01\tshared\tactive\tRanking\tL12 p.2\tBM25 Guide\tTiered weights."));

  const traceRendered = renderCliReceipt({
    ok: true,
    command: "kb-trace",
    evidence: JSON.stringify({
      schema: "kb-trace/v1",
      target: "doc_spec_02",
      targetKind: "kb_document",
      scope: "shared",
      depth: 2,
      nodes: [
        { id: "kb/doc_spec_02", kind: "kb_document", hop: 0, scope: "shared", status: "active", title: "Spec v2" },
        { id: "kb/doc_spec_01", kind: "kb_document", hop: 1, scope: "shared", status: "superseded", title: "Spec v1" },
      ],
      edges: [{ from: "kb/doc_spec_02", to: "kb/doc_spec_01", type: "supersedes", direction: "outgoing", hop: 1 }],
    }),
  });
  assert.ok(traceRendered.text.includes("kb-trace: doc_spec_02 (kb_document, scope=shared, depth=2)"));
  assert.ok(traceRendered.text.includes("kb/doc_spec_02 --[supersedes hop=1]--> kb/doc_spec_01"));
});

test("Thin CLI parses ha kb publish flags, conflicts, path resolution, and renders dry-run/publish receipts", () => {
  const publishDocId = parseThinCommand(
    [
      "kb",
      "publish",
      "doc_local_draft",
      "--to-repo",
      "canonical",
      "--to",
      "person_review",
      "--as",
      "proposal",
      "--dry-run",
      "--json",
    ],
    ROOT,
  );
  assert.equal(publishDocId.ok, true);
  if (publishDocId.ok) {
    assert.equal(publishDocId.command.method, "repo.task.run");
    assert.equal(publishDocId.command.json, true);
    assert.deepEqual(publishDocId.command.action, {
      kind: "kb-publish",
      sourceRef: "doc_local_draft",
      toRepo: "canonical",
      toPersonId: "person_review",
      publishAs: "proposal",
      dryRun: true,
    });
  }

  const publishRelPath = parseThinCommand(
    ["kb", "publish", "drafts/design.md", "--to-repo", "canonical", "--yes", "--doc-id", "doc_design_01"],
    ROOT,
  );
  assert.equal(publishRelPath.ok, true);
  if (publishRelPath.ok) {
    assert.equal(publishRelPath.command.action.kind, "kb-publish");
    assert.equal(publishRelPath.command.action.sourceRef, path.resolve(ROOT, "drafts/design.md"));
    assert.equal(publishRelPath.command.action.toRepo, "canonical");
    assert.equal(publishRelPath.command.action.confirm, true);
    assert.equal(publishRelPath.command.action.docId, "doc_design_01");
  }

  const markers = parseThinCommand(
    [
      "kb",
      "publish",
      "doc_local_draft",
      "--to-repo",
      "canonical",
      "--private-marker",
      "AcmeCorp",
      "--private-marker",
      "ProjectX",
      "--dry-run",
    ],
    ROOT,
  );
  assert.equal(markers.ok, true);
  if (markers.ok) assert.deepEqual(markers.command.action.extraPrivateMarkers, ["AcmeCorp", "ProjectX"]);

  // Conflicting --dry-run and --yes rejected cleanly
  const conflict = parseThinCommand(
    ["kb", "publish", "doc_local_draft", "--to-repo", "canonical", "--dry-run", "--yes"],
    ROOT,
  );
  assert.equal(conflict.ok, false);

  // Missing --to-repo rejected cleanly
  const missingRepo = parseThinCommand(["kb", "publish", "doc_local_draft", "--dry-run"], ROOT);
  assert.equal(missingRepo.ok, false);
  if (!missingRepo.ok) assert.equal(missingRepo.code, "missing_field");

  // Missing positional <local-path-or-doc-id> rejected cleanly
  const missingSource = parseThinCommand(["kb", "publish", "--to-repo", "canonical"], ROOT);
  assert.equal(missingSource.ok, false);
  if (!missingSource.ok) assert.equal(missingSource.code, "missing_field");

  const dryRunRendered = renderCliReceipt({
    ok: true,
    command: "kb-publish",
    evidence: JSON.stringify({
      schema: "kb-publish/v1",
      mode: "dry-run",
      changeKind: "created",
      targetRepoId: "canonical",
      docId: "doc_design_01",
      publishAs: "doc",
      revision: 0,
      sha256: "a".repeat(64),
      redactions: [{ kind: "local-path", count: 2 }],
      strippedFrontmatterKeys: ["local_path"],
      diff: {
        hasPrevious: false,
        unchanged: false,
        addedLines: 3,
        removedLines: 0,
        unified: "--- /dev/null\n+++ sanitized/next.md\n@@ -0,0 +1,3 @@\n+# Spec",
      },
      sanitizedMarkdown: '---\ntitle: "Spec"\n---\n\n# Spec\n',
      proposalReminder: { status: "skipped", reason: "dry_run" },
    }),
  });
  assert.equal(dryRunRendered.stream, "stdout");
  assert.ok(dryRunRendered.text.includes("kb-publish [dry-run]: doc_design_01 -> canonical"));
  assert.ok(dryRunRendered.text.includes("proposal-reminder=skipped reason=dry_run"));
  assert.ok(dryRunRendered.text.includes("redactions: local-path=2"));
  assert.ok(dryRunRendered.text.includes("stripped-frontmatter: local_path"));
  assert.ok(dryRunRendered.text.includes("--- diff ---"));
  assert.ok(dryRunRendered.text.includes("--- sanitized ---"));
});
