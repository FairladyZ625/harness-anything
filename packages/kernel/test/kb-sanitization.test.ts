// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { computeKbPublishDiff } from "../src/domain/kb-diff.ts";
import {
  parsePublishedToPointers,
  sanitizeKnowledgePublishDraft,
  scanKbPublishResidualLeakage,
  upsertLocalPublishedToFrontmatter,
} from "../src/domain/kb-sanitization.ts";

test("sanitizeKnowledgePublishDraft strips private wikilinks, local Windows/POSIX paths, private blocks, and unlisted frontmatter", () => {
  const rawMarkdown = [
    "---",
    'title: "Unified Publish Gate Design"',
    "docId: doc_publish_gate",
    "domain: architecture",
    "tags: [kb, security]",
    "aliases: [publish-gate]",
    "vault: personal-obsidian",
    "local_path: D:\\private\\vault\\design.md",
    "personal_mood: caffeinated",
    "relations:",
    "  - references:doc_shared_charter",
    "  - references:[[20-Readings/PrivateBook]]",
    "  - references:D:\\private\\secret.md",
    "published_to:",
    "  - repo: old-center",
    "    docId: doc_old_ref",
    "    revision: 1",
    `    sha256: "${"a".repeat(64)}"`,
    '    publishedAt: "2026-11-28T00:00:00.000Z"',
    "---",
    "# Unified Publish Gate",
    "",
    "See [[20-Readings/Distributed Systems]] and [[20-Readings/Notes|Architecture Notes]] and [[doc_shared_charter|Charter]].",
    "Also ignore embedded ![[99-Private/diagram.png]].",
    "Windows draft lived at D:\\private\\vault\\draft.md and C:\\Users\\bob\\notes.md.",
    "POSIX draft lived at /Users/alice/obsidian/design.md and /home/alice/work/spec.md.",
    "UNC share \\\\fileserver\\private\\draft.md and worktree .worktrees/task_123/notes.md.",
    "",
    "<!-- private:start -->",
    "TOP SECRET PERSONAL DIARY: Do not ever ship /Users/alice/diary.md or [[00-Inbox/Secret]].",
    "```bash",
    "cat D:\\private\\keys.txt",
    "```",
    "<!-- private:end -->",
    "",
    "## Public Specification",
    "",
    "Clean shared engineering prose remains completely intact.",
  ].join("\n");

  const result = sanitizeKnowledgePublishDraft({
    rawMarkdown,
    targetRepoId: "canonical",
    publishAs: "proposal",
    knownPublishedLinks: { "20-Readings/Distributed Systems": "doc_dist_sys" },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;

  assert.equal(result.docId, "doc_publish_gate");
  assert.equal(result.publishAs, "proposal");
  assert.ok(result.manifest.tags.includes("proposal"));
  assert.ok(result.manifest.tags.includes("kb"));
  assert.deepEqual(result.manifest.relations, [{ type: "references", target: "doc_shared_charter" }]);
  assert.deepEqual(result.strippedFrontmatterKeys.sort(), ["local_path", "personal_mood", "published_to", "vault"]);
  assert.equal(result.existingPointers.length, 1);
  assert.equal(result.existingPointers[0]!.repo, "old-center");

  // Center-bound output must have ZERO private residue.
  const out = result.sanitizedMarkdown;
  assert.equal(out.includes("[[20-Readings"), false);
  assert.equal(out.includes("![[99-Private"), false);
  assert.equal(out.includes("D:\\private"), false);
  assert.equal(out.includes("C:\\Users"), false);
  assert.equal(out.includes("/Users/alice"), false);
  assert.equal(out.includes("/home/alice"), false);
  assert.equal(out.includes("\\\\fileserver"), false);
  assert.equal(out.includes(".worktrees/"), false);
  assert.equal(out.includes("TOP SECRET PERSONAL DIARY"), false);
  assert.equal(out.includes("private:start"), false);
  assert.equal(out.includes("personal_mood"), false);
  assert.equal(out.includes("published_to"), false);
  assert.equal(out.includes("local_path"), false);

  // Clean rewrites and public prose survived accurately.
  assert.ok(out.includes("[Distributed Systems](kb://doc_dist_sys)"));
  assert.ok(out.includes("Architecture Notes"));
  assert.ok(out.includes("[Charter](kb://doc_shared_charter)"));
  assert.ok(out.includes("publish_as: proposal"));
  assert.ok(out.includes("Clean shared engineering prose remains completely intact."));
});

test("sanitizeKnowledgePublishDraft and scanKbPublishResidualLeakage fail-closed on bypass attempts and secrets", () => {
  // 1. Local path hidden inside a fenced code block (not silently rewritten, must fail closed)
  const fencedPath = sanitizeKnowledgePublishDraft({
    rawMarkdown: "# Code\n\n```bash\ncat D:\\private\\vault\\secret.txt\n```\n",
    targetRepoId: "canonical",
  });
  assert.equal(fencedPath.ok, false);
  if (!fencedPath.ok) {
    assert.equal(fencedPath.code, "kb_publish_blocked");
    assert.ok(fencedPath.hits.some((h) => h.rule === "windows-abs-path"));
  }

  // 2. Private wikilink hidden inside a fenced code block
  const fencedWiki = sanitizeKnowledgePublishDraft({
    rawMarkdown: "# Code\n\n```markdown\nSee [[20-Readings/PrivateNote]]\n```\n",
    targetRepoId: "canonical",
  });
  assert.equal(fencedWiki.ok, false);
  if (!fencedWiki.ok) {
    assert.equal(fencedWiki.code, "kb_publish_blocked");
    assert.ok(fencedWiki.hits.some((h) => h.rule === "private-wikilink"));
  }

  // 3. Percent-encoded local paths bypassing naive string replacement
  const encodedPath = sanitizeKnowledgePublishDraft({
    rawMarkdown: "# Link\n\nEncoded Windows C:%5Cprivate%5Cdoc.md and POSIX %2FUsers%2Falice%2Fsecret.md.\n",
    targetRepoId: "canonical",
  });
  assert.equal(encodedPath.ok, false);
  if (!encodedPath.ok) {
    assert.equal(encodedPath.code, "kb_publish_blocked");
    assert.ok(encodedPath.hits.some((h) => h.rule === "windows-abs-path"));
    assert.ok(encodedPath.hits.some((h) => h.rule === "unix-user-path"));
  }

  // 4. Unclosed <!-- private:start --> block must fail closed rather than leaking half a block
  const unclosedPrivate = sanitizeKnowledgePublishDraft({
    rawMarkdown: "# Draft\n\n<!-- private:start -->\nForgot to close this private section.\n",
    targetRepoId: "canonical",
  });
  assert.equal(unclosedPrivate.ok, false);
  if (!unclosedPrivate.ok) {
    assert.equal(unclosedPrivate.code, "kb_publish_blocked");
    assert.ok(unclosedPrivate.hits.some((h) => h.rule === "private-block-marker"));
  }

  // 5. Secret tokens (GitHub PAT / API key / PEM header) must fail closed
  const secretToken = sanitizeKnowledgePublishDraft({
    rawMarkdown: "# Config\n\nToken: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\n",
    targetRepoId: "canonical",
  });
  assert.equal(secretToken.ok, false);
  if (!secretToken.ok) {
    assert.equal(secretToken.code, "kb_publish_blocked");
    assert.ok(secretToken.hits.some((h) => h.rule === "secret-token"));
  }

  // 6. Custom private boundary marker fails closed
  const boundaryMarker = sanitizeKnowledgePublishDraft({
    rawMarkdown: "# Note\n\nContains INTERNAL_SECRET_MARKER_XYZ.\n",
    targetRepoId: "canonical",
    extraPrivateMarkers: ["INTERNAL_SECRET_MARKER_XYZ"],
  });
  assert.equal(boundaryMarker.ok, false);
  if (!boundaryMarker.ok) {
    assert.equal(boundaryMarker.code, "kb_publish_blocked");
    assert.ok(boundaryMarker.hits.some((h) => h.rule === "private-boundary-marker"));
  }

  // 7. Forbidden Center payload fields (mountId, mountRelativePath, localPath, published_to) fail closed
  const forbiddenPayload = scanKbPublishResidualLeakage({
    rawPayload: {
      docId: "doc_clean",
      mountId: "obsidian",
      localPath: "notes/a.md",
      published_to: [],
    },
  });
  assert.equal(forbiddenPayload.ok, false);
  assert.ok(forbiddenPayload.hits.filter((h) => h.rule === "forbidden-center-field").length >= 3);
});

test("upsertLocalPublishedToFrontmatter preserves body byte-for-byte, CRLF line endings, and multi-Center pointers", () => {
  const originalCrlf = [
    "---",
    'title: "My Design"',
    "personal_tag: keep-me",
    "---",
    "",
    "# Heading",
    "",
    "Line 1 with [[20-Readings/Private]] kept intact locally.",
    "Line 2 with D:\\private\\stay-local.md.",
    "",
  ].join("\r\n");

  const ptrA = {
    repo: "center-alpha",
    docId: "doc_design_a",
    revision: 1,
    sha256: "1".repeat(64),
    publishedAt: "2026-12-01T10:00:00.000Z",
  };
  const afterA = upsertLocalPublishedToFrontmatter(originalCrlf, ptrA);
  assert.ok(afterA.includes("\r\n"), "CRLF line endings preserved");
  assert.equal(afterA.includes("personal_tag: keep-me"), true);
  assert.ok(
    afterA.endsWith(
      [
        "",
        "# Heading",
        "",
        "Line 1 with [[20-Readings/Private]] kept intact locally.",
        "Line 2 with D:\\private\\stay-local.md.",
        "",
      ].join("\r\n"),
    ),
    "Markdown body preserved byte-for-byte",
  );
  assert.deepEqual(parsePublishedToPointers(afterA), [ptrA]);

  // Publish to second independent Center repo
  const ptrB = {
    repo: "center-beta",
    docId: "doc_design_b",
    revision: 1,
    sha256: "2".repeat(64),
    publishedAt: "2026-12-01T11:00:00.000Z",
    publishedAs: "proposal" as const,
  };
  const afterB = upsertLocalPublishedToFrontmatter(afterA, ptrB);
  assert.deepEqual(parsePublishedToPointers(afterB), [ptrA, ptrB]);

  // Update center-alpha revision 1 -> 2 without touching center-beta
  const ptrA2 = {
    ...ptrA,
    revision: 2,
    sha256: "3".repeat(64),
    publishedAt: "2026-12-01T12:00:00.000Z",
  };
  const afterA2 = upsertLocalPublishedToFrontmatter(afterB, ptrA2);
  assert.deepEqual(parsePublishedToPointers(afterA2), [ptrA2, ptrB]);

  // Also works when original file had no frontmatter at all
  const bare = "# Plain Note\n\nJust body.\n";
  const withFm = upsertLocalPublishedToFrontmatter(bare, ptrA);
  assert.deepEqual(parsePublishedToPointers(withFm), [ptrA]);
  assert.ok(withFm.endsWith("---\n# Plain Note\n\nJust body.\n"));
});

test("computeKbPublishDiff generates structured hunks, unified diff, and detects unchanged sha256", () => {
  const prev = "# Title\n\nLine A\nLine B\nLine C\n";
  const next = "# Title\n\nLine A\nLine B updated\nLine C\nLine D\n";

  const unchanged = computeKbPublishDiff({
    previousMarkdown: prev,
    nextMarkdown: prev,
    previousSha256: "a".repeat(64),
    nextSha256: "a".repeat(64),
  });
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.addedLines, 0);
  assert.equal(unchanged.removedLines, 0);
  assert.deepEqual(unchanged.hunks, []);

  const changed = computeKbPublishDiff({
    previousMarkdown: prev,
    nextMarkdown: next,
    previousSha256: "a".repeat(64),
    nextSha256: "b".repeat(64),
  });
  assert.equal(changed.hasPrevious, true);
  assert.equal(changed.unchanged, false);
  assert.equal(changed.addedLines, 2);
  assert.equal(changed.removedLines, 1);
  assert.equal(changed.hunks.length, 1);
  assert.ok(changed.unified.includes("-Line B"));
  assert.ok(changed.unified.includes("+Line B updated"));
  assert.ok(changed.unified.includes("+Line D"));
});
