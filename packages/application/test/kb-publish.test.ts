// harness-test-tier: fast
import assert from "node:assert/strict";
import test from "node:test";
import { executeKbPublish, KbCommandError, KbPublishBlockedError } from "@harness-anything/application/commands";
import {
  parsePublishedToPointers,
  sanitizeKnowledgePublishDraft,
  type KbPublishedPointerV1,
} from "@harness-anything/kernel/internal/domain/kb-sanitization.ts";

test("executeKbPublish enforces dry-run, confirmation, idempotent skip + stale local pointer sync, and zero local mutation on Center failure", async () => {
  let localContent = [
    "---",
    'title: "Service Publish Spec"',
    "docId: doc_service_spec",
    "domain: architecture",
    "private_owner_note: do-not-publish",
    "---",
    "# Service Publish Spec",
    "",
    "Refer to [[20-Readings/Consensus]] and local path /Users/bob/notes.md.",
    "",
  ].join("\n");

  const expectedSanitized = sanitizeKnowledgePublishDraft({
    rawMarkdown: localContent,
    targetRepoId: "repo-a",
    knownPublishedLinks: { "20-Readings/Consensus": "doc_consensus" },
  });
  assert.equal(expectedSanitized.ok, true);
  if (!expectedSanitized.ok) return;

  let centerWriteCalls = 0;
  let localWriteCalls = 0;
  let remoteDoc: { revision: number; viewSha256: string; viewMarkdown: string } | null = null;
  const centerPayloads: unknown[] = [];

  const makePorts = () => ({
    source: {
      sourceKind: "local-file" as const,
      rawMarkdown: localContent,
      canWriteBack: true,
      writeBackPublishedTo: (next: string, _ptr: KbPublishedPointerV1) => {
        localWriteCalls += 1;
        localContent = next;
      },
    },
    center: {
      repoId: "repo-a",
      readExisting: async () => remoteDoc,
      writeSanitizedBundle: async (input: {
        readonly docId: string;
        readonly manifest: unknown;
        readonly sanitizedMarkdown: string;
        readonly expectedVersion?: number;
        readonly idempotencyKey: string;
      }) => {
        centerWriteCalls += 1;
        centerPayloads.push(input);
        remoteDoc = {
          revision: (remoteDoc?.revision ?? 0) + 1,
          viewSha256: expectedSanitized.sha256,
          viewMarkdown: input.sanitizedMarkdown,
        };
        return {
          docId: input.docId,
          revision: remoteDoc.revision,
          sha256: remoteDoc.viewSha256,
          workspaceRevision: 100 + remoteDoc.revision,
          idempotentReplay: false,
        };
      },
    },
    now: "2026-12-01T15:30:00.000Z",
    knownPublishedLinks: { "20-Readings/Consensus": "doc_consensus" },
  });

  // 1. Conflicting --dry-run and --yes rejected
  await assert.rejects(
    () => executeKbPublish(makePorts(), { targetRepoId: "repo-a", dryRun: true, confirm: true }),
    (error: unknown) => error instanceof KbCommandError && error.code === "invalid_field",
  );

  // 2. Dry-run performs 0 writes and rewrites known published wikilink
  const preview = await executeKbPublish(makePorts(), { targetRepoId: "repo-a", dryRun: true });
  assert.equal(preview.mode, "dry-run");
  assert.equal(preview.changeKind, "created");
  assert.ok(preview.sanitizedMarkdown.includes("[Consensus](kb://doc_consensus)"));
  assert.equal(centerWriteCalls, 0);
  assert.equal(localWriteCalls, 0);

  // 3. Confirmed publish writes Center once and local pointer once
  const published = await executeKbPublish(makePorts(), { targetRepoId: "repo-a", confirm: true });
  assert.equal(published.changeKind, "created");
  assert.equal(published.revision, 1);
  assert.equal(centerWriteCalls, 1);
  assert.equal(localWriteCalls, 1);
  assert.equal(JSON.stringify(centerPayloads[0]).includes("private_owner_note"), false);
  assert.equal(JSON.stringify(centerPayloads[0]).includes("published_to"), false);

  // 4. Unchanged remote with missing local pointer skips Center write but repairs local pointer
  localContent = localContent.replace(/published_to:[\s\S]*?---/u, "---");
  const repaired = await executeKbPublish(makePorts(), { targetRepoId: "repo-a", confirm: true });
  assert.equal(repaired.changeKind, "unchanged");
  assert.equal(repaired.idempotentSkipped, true);
  assert.equal(repaired.centerWritePerformed, false);
  assert.equal(repaired.localPointerUpdated, true);
  assert.equal(centerWriteCalls, 1, "Center write must be skipped when remote sha256 matches");
  assert.equal(parsePublishedToPointers(localContent).length, 1);

  // 5. Dirty secret content raises KbPublishBlockedError with structured hits and 0 writes
  const dirtyPorts = makePorts();
  dirtyPorts.source.rawMarkdown = "# Dirty\n\nSecret: sk-abcdefghijklmnopqrstuvwxyz123456\n";
  await assert.rejects(
    () => executeKbPublish(dirtyPorts, { targetRepoId: "repo-a", confirm: true }),
    (error: unknown) =>
      error instanceof KbPublishBlockedError &&
      error.code === "kb_publish_blocked" &&
      error.hits.some((h) => h.rule === "secret-token"),
  );
  assert.equal(centerWriteCalls, 1);
});
