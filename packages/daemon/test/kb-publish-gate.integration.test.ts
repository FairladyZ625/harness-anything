// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parsePublishedToPointers } from "@harness-anything/kernel/internal/domain/kb-sanitization.ts";
import { makeTaskEventReader, openPersistentWriterEpoch } from "@harness-anything/storage";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { revokeTestPolicyActions, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import { seedSettingsEvent } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(rootDir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}

function initGitRepo(rootDir: string, name: string): void {
  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "KB Publish Test");
  git(rootDir, "config", "user.email", "kb-publish-test@example.invalid");
  git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    `schema: harness-anything/v1\nname: ${name}\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n`,
    "utf8",
  );
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "--quiet", "-m", "harness");
}

function seedRepo(userRoot: string, rootDir: string, repoId: string): void {
  const authority = openPersistentWriterEpoch({
    stateRoot: path.join(userRoot, "fleet"),
    holderId: `${repoId}-seed`,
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
}

function parseEvidence<T>(receipt: unknown): T {
  const rec = receipt as { readonly evidence?: unknown };
  assert.equal(typeof rec.evidence, "string", `Expected JSON evidence in receipt: ${JSON.stringify(receipt)}`);
  return JSON.parse(rec.evidence as string) as T;
}

test("ha kb publish gate: positive sanitization, fail-closed leakage block, 0 Center local paths, idempotency, diff updates, multi-Center pointers, and RBAC", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-kb-publish-gate-"));
  const userRoot = path.join(parent, "user");
  const repoAlphaDir = path.join(parent, "center-alpha");
  const repoBetaDir = path.join(parent, "center-beta");
  const vaultRwDir = path.join(parent, "obsidian-rw");
  const vaultRoDir = path.join(parent, "obsidian-ro");
  const ids = { admin: 6201, writer: 6202, reader: 6203, outsider: 6204 } as const;

  initGitRepo(repoAlphaDir, "center-alpha");
  initGitRepo(repoBetaDir, "center-beta");
  mkdirSync(vaultRwDir, { recursive: true });
  mkdirSync(vaultRoDir, { recursive: true });

  seedRepo(userRoot, repoAlphaDir, "center-alpha");
  seedRepo(userRoot, repoBetaDir, "center-beta");

  await signInPolicyTestUser(userRoot, "admin", ["center-alpha", "center-beta"], "admin");
  await signInPolicyTestUser(userRoot, "writer", ["center-alpha", "center-beta"], "contributor");
  await signInPolicyTestUser(userRoot, "reader", ["center-alpha", "center-beta"], "viewer");
  await signInPolicyTestUser(userRoot, "outsider", ["other-repo"], "viewer");
  revokeTestPolicyActions("outsider", "center-alpha", ["repository-read"]);

  const host = await openDaemonHost({ daemonId: "kb-publish-gate", userRoot });
  await host.attachmentsSettled();

  const auth = (person: keyof typeof ids) => {
    signInAt(userRoot, person);
    return {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: ids[person], source: "unix-socket-filesystem-owner-boundary" },
    } as const;
  };

  const readCanonicalEvents = async (repoId: string, rootDir: string) => {
    const reader = makeTaskEventReader({ repoId, rootDir });
    try {
      const head = reader.readHead()?.revision ?? 0;
      const events = reader.read().events;
      return { head, events };
    } finally {
      await reader.drain();
    }
  };

  try {
    await host.admin({ kind: "register", rootDir: repoAlphaDir, repoId: "center-alpha" }, auth("admin"));
    await host.admin({ kind: "register", rootDir: repoBetaDir, repoId: "center-beta" }, auth("admin"));

    // Prepare local source document inside a mounted readwrite Obsidian vault with CRLF line endings
    const localNotePath = path.join(vaultRwDir, "design-spec.md");
    const initialLocalMarkdown = [
      "---",
      'title: "Event Sourcing Architecture"',
      "docId: doc_event_arch",
      "domain: architecture",
      "tags: [kb, design]",
      "personal_diary_flag: secret-private-key",
      "vault_origin: D:\\private\\obsidian",
      "---",
      "",
      "# Event Sourcing Architecture",
      "",
      "Background reading: [[20-Readings/DDIA]] and [[20-Readings/Notes|Event Log Notes]].",
      "My Windows scratch path D:\\private\\scratch\\notes.md and macOS path /Users/alice/obsidian/draft.md.",
      "",
      "<!-- private:start -->",
      "Private reflection that must NEVER reach center-shared: /Users/alice/journal/2026.md",
      "<!-- private:end -->",
      "",
      "## Core Invariants",
      "",
      "Single writer commits canonical events deterministically.",
      "",
    ].join("\r\n");
    writeFileSync(localNotePath, initialLocalMarkdown, "utf8");

    // Mount readwrite and readonly vaults
    const rwMount = await host.run(
      "center-alpha",
      {
        kind: "kb-mount",
        operation: "add",
        mountId: "study-rw",
        rootPath: vaultRwDir,
        mode: "readwrite",
        domain: "architecture",
      },
      auth("writer"),
    );
    assert.equal(rwMount.outcome, "applied", JSON.stringify(rwMount));

    const roNotePath = path.join(vaultRoDir, "ro-note.md");
    writeFileSync(roNotePath, '---\ndocId: doc_ro_note\ntitle: "Readonly Note"\n---\n# Readonly\n\nBody.\n', "utf8");
    const roMount = await host.run(
      "center-alpha",
      {
        kind: "kb-mount",
        operation: "add",
        mountId: "study-ro",
        rootPath: vaultRoDir,
        mode: "readonly",
        domain: "notes",
      },
      auth("writer"),
    );
    assert.equal(roMount.outcome, "applied", JSON.stringify(roMount));

    // --- Evidence 0: --dry-run produces sanitized preview & diff with 0 Center writes and 0 local writes ---
    const alphaBefore = await readCanonicalEvents("center-alpha", repoAlphaDir);
    const dryRunRes = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_event_arch", toRepo: "center-alpha", dryRun: true },
      auth("writer"),
    );
    assert.equal(dryRunRes.outcome, "applied", JSON.stringify(dryRunRes));
    const dryRunPayload = parseEvidence<{
      readonly mode: string;
      readonly changeKind: string;
      readonly docId: string;
      readonly sha256: string;
      readonly centerWritePerformed: boolean;
      readonly localPointerUpdated: boolean;
      readonly sanitizedMarkdown: string;
      readonly strippedFrontmatterKeys: readonly string[];
      readonly diff: { readonly hasPrevious: boolean; readonly addedLines: number; readonly unified: string };
    }>(dryRunRes);
    assert.equal(dryRunPayload.mode, "dry-run");
    assert.equal(dryRunPayload.changeKind, "created");
    assert.equal(dryRunPayload.centerWritePerformed, false);
    assert.equal(dryRunPayload.localPointerUpdated, false);
    assert.equal(dryRunPayload.diff.hasPrevious, false);
    assert.ok(dryRunPayload.diff.addedLines > 0);
    assert.ok(dryRunPayload.diff.unified.includes("+++ sanitized/next.md"));
    assert.equal((await readCanonicalEvents("center-alpha", repoAlphaDir)).head, alphaBefore.head);
    assert.equal(readFileSync(localNotePath, "utf8"), initialLocalMarkdown, "--dry-run must not modify local file");

    // Missing --yes (without --dry-run) must reject with confirmation_required and perform 0 writes
    const unconfirmed = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_event_arch", toRepo: "center-alpha" },
      auth("writer"),
    );
    assert.equal(unconfirmed.code, "confirmation_required", JSON.stringify(unconfirmed));
    assert.equal((await readCanonicalEvents("center-alpha", repoAlphaDir)).head, alphaBefore.head);

    // --- RBAC: outsider rejected on dry-run; viewer rejected on confirmed publish with 0 local writeback ---
    const outsiderDryRun = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_event_arch", toRepo: "center-alpha", dryRun: true },
      auth("outsider"),
    );
    assert.equal(outsiderDryRun.code, "authorization_denied", JSON.stringify(outsiderDryRun));

    const viewerPublish = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_event_arch", toRepo: "center-alpha", confirm: true },
      auth("reader"),
    );
    assert.equal(viewerPublish.code, "authorization_denied", JSON.stringify(viewerPublish));
    assert.equal(readFileSync(localNotePath, "utf8"), initialLocalMarkdown, "denied publish must not touch local file");

    // Readonly mount refuses confirmed publish BEFORE writing to Center (both docId and filesystem path forms)
    const roInitialContent = readFileSync(roNotePath, "utf8");
    const roPublish = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_ro_note", toRepo: "center-alpha", confirm: true },
      auth("writer"),
    );
    assert.equal(roPublish.code, "kb_mount_readonly", JSON.stringify(roPublish));
    assert.equal((await readCanonicalEvents("center-alpha", repoAlphaDir)).head, alphaBefore.head);
    assert.equal(readFileSync(roNotePath, "utf8"), roInitialContent, "readonly mount docId form must not touch disk");

    // F-KB-PUB-02 regression: passing the exact same readonly mounted file by filesystem path must ALSO reject
    const roPathDryRun = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: roNotePath, toRepo: "center-alpha", dryRun: true },
      auth("writer"),
    );
    assert.equal(roPathDryRun.outcome, "applied", JSON.stringify(roPathDryRun));
    assert.equal((await readCanonicalEvents("center-alpha", repoAlphaDir)).head, alphaBefore.head);
    assert.equal(
      readFileSync(roNotePath, "utf8"),
      roInitialContent,
      "readonly mount path --dry-run must not touch disk",
    );

    const roPathPublish = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: roNotePath, toRepo: "center-alpha", confirm: true },
      auth("writer"),
    );
    assert.equal(roPathPublish.code, "kb_mount_readonly", JSON.stringify(roPathPublish));
    assert.equal(
      (await readCanonicalEvents("center-alpha", repoAlphaDir)).head,
      alphaBefore.head,
      "readonly mount path form must write 0 events to Center",
    );
    assert.equal(
      readFileSync(roNotePath, "utf8"),
      roInitialContent,
      "readonly mount path form must not mutate readonly mounted file on disk",
    );

    // --- Evidence ① & ③: Confirmed publish delivers 0 private residue and 0 local source path fields on Center ---
    const firstPublish = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_event_arch", toRepo: "center-alpha", confirm: true },
      auth("writer"),
    );
    assert.equal(firstPublish.outcome, "applied", JSON.stringify(firstPublish));
    const firstPayload = parseEvidence<{
      readonly mode: string;
      readonly changeKind: string;
      readonly docId: string;
      readonly revision: number;
      readonly sha256: string;
      readonly centerWritePerformed: boolean;
      readonly localPointerUpdated: boolean;
      readonly publishedPointer: {
        readonly repo: string;
        readonly docId: string;
        readonly revision: number;
        readonly sha256: string;
      };
    }>(firstPublish);
    assert.equal(firstPayload.mode, "publish");
    assert.equal(firstPayload.changeKind, "created");
    assert.equal(firstPayload.revision, 1);
    assert.equal(firstPayload.centerWritePerformed, true);
    assert.equal(firstPayload.localPointerUpdated, true);
    assert.equal(firstPayload.publishedPointer.repo, "center-alpha");

    // Inspect Center-side shared document via kb-read
    const sharedReadRes = await host.run(
      "center-alpha",
      { kind: "kb-read", docId: "doc_event_arch", scope: "shared", full: true },
      auth("reader"),
    );
    assert.equal(sharedReadRes.outcome, "applied", JSON.stringify(sharedReadRes));
    const sharedRead = parseEvidence<{
      readonly content: string;
      readonly viewSha256: string;
      readonly revision: number;
    }>(sharedReadRes);
    assert.equal(sharedRead.revision, 1);
    assert.equal(sharedRead.viewSha256, firstPayload.sha256);
    assert.equal(sharedRead.content.includes("[[20-Readings"), false);
    assert.equal(sharedRead.content.includes("D:\\private"), false);
    assert.equal(sharedRead.content.includes("/Users/alice"), false);
    assert.equal(sharedRead.content.includes("private:start"), false);
    assert.equal(sharedRead.content.includes("personal_diary_flag"), false);
    assert.equal(sharedRead.content.includes("published_to"), false);
    assert.ok(sharedRead.content.includes("DDIA"));
    assert.ok(sharedRead.content.includes("Event Log Notes"));
    assert.ok(sharedRead.content.includes("Single writer commits canonical events deterministically."));

    // Inspect raw CanonicalEventStore on Center: 0 local path fields & 0 private tokens
    const alphaAfterFirst = await readCanonicalEvents("center-alpha", repoAlphaDir);
    assert.equal(alphaAfterFirst.head, alphaBefore.head + 1);
    const kbEvent = alphaAfterFirst.events.find((e) => e.schema === "kb-document-event/v1");
    assert.ok(kbEvent, "Center CanonicalEventStore recorded kb-document-event/v1");
    const serializedEvent = JSON.stringify(kbEvent);
    for (const forbidden of [
      "mountId",
      "mountRelativePath",
      "localPath",
      "sourcePath",
      "published_to",
      "obsidian-rw",
      "design-spec.md",
      "D:\\\\private",
      "/Users/alice",
      "personal_diary_flag",
    ]) {
      assert.equal(
        serializedEvent.includes(forbidden),
        false,
        `Center canonical event must NOT contain forbidden local/private token "${forbidden}": ${serializedEvent}`,
      );
    }

    // Verify local source file has published_to written atomically while preserving CRLF & local private content
    const localAfterFirst = readFileSync(localNotePath, "utf8");
    assert.ok(localAfterFirst.includes("\r\n"), "local file CRLF preserved");
    assert.ok(localAfterFirst.includes("[[20-Readings/DDIA]]"), "local wikilinks preserved in local source");
    assert.ok(localAfterFirst.includes("<!-- private:start -->"), "local private block preserved in local source");
    const pointersAfterFirst = parsePublishedToPointers(localAfterFirst);
    assert.equal(pointersAfterFirst.length, 1);
    assert.equal(pointersAfterFirst[0]!.repo, "center-alpha");
    assert.equal(pointersAfterFirst[0]!.docId, "doc_event_arch");
    assert.equal(pointersAfterFirst[0]!.revision, 1);
    assert.equal(pointersAfterFirst[0]!.sha256, firstPayload.sha256);

    // --- Evidence ④ (part A): Repeat publish of unchanged doc returns idempotent no_changes with 0 new Center events ---
    const repeatUnchanged = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_event_arch", toRepo: "center-alpha", confirm: true },
      auth("writer"),
    );
    assert.equal(repeatUnchanged.outcome, "no_changes", JSON.stringify(repeatUnchanged));
    const repeatPayload = parseEvidence<{
      readonly changeKind: string;
      readonly idempotentSkipped: boolean;
      readonly centerWritePerformed: boolean;
      readonly localPointerUpdated: boolean;
    }>(repeatUnchanged);
    assert.equal(repeatPayload.changeKind, "unchanged");
    assert.equal(repeatPayload.idempotentSkipped, true);
    assert.equal(repeatPayload.centerWritePerformed, false);
    assert.equal(repeatPayload.localPointerUpdated, false);
    assert.equal((await readCanonicalEvents("center-alpha", repoAlphaDir)).head, alphaAfterFirst.head);

    // --- Multi-Center independent publish: publish the SAME local file to center-beta as proposal ---
    const betaBefore = await readCanonicalEvents("center-beta", repoBetaDir);
    const betaDryProposal = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: localNotePath, toRepo: "center-beta", publishAs: "proposal", dryRun: true },
      auth("writer"),
    );
    const betaDryPayload = parseEvidence<{
      readonly proposalReminder: { readonly status: string; readonly reason: string };
    }>(betaDryProposal);
    assert.deepEqual(betaDryPayload.proposalReminder, { status: "skipped", reason: "dry_run" });
    assert.equal((await readCanonicalEvents("center-beta", repoBetaDir)).head, betaBefore.head);
    const betaPublish = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: localNotePath, toRepo: "center-beta", publishAs: "proposal", confirm: true },
      auth("writer"),
    );
    assert.equal(betaPublish.outcome, "applied", JSON.stringify(betaPublish));
    const betaPayload = parseEvidence<{
      readonly targetRepoId: string;
      readonly publishAs: string;
      readonly revision: number;
      readonly sha256: string;
      readonly proposalReminder: { readonly status: string; readonly requestId?: string; readonly toPersonId?: string };
    }>(betaPublish);
    assert.equal(betaPayload.targetRepoId, "center-beta");
    assert.equal(betaPayload.publishAs, "proposal");
    assert.equal(betaPayload.revision, 1);
    assert.equal(betaPayload.proposalReminder.status, "triggered");
    assert.equal(betaPayload.proposalReminder.toPersonId, "writer");
    assert.equal(typeof betaPayload.proposalReminder.requestId, "string");
    assert.equal((await readCanonicalEvents("center-beta", repoBetaDir)).head, betaBefore.head + 3);
    const betaRepeat = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: localNotePath, toRepo: "center-beta", publishAs: "proposal", confirm: true },
      auth("writer"),
    );
    assert.equal(betaRepeat.outcome, "no_changes");
    assert.deepEqual(
      parseEvidence<{ readonly proposalReminder: { readonly status: string; readonly reason: string } }>(betaRepeat)
        .proposalReminder,
      { status: "skipped", reason: "unchanged" },
    );
    assert.equal((await readCanonicalEvents("center-beta", repoBetaDir)).head, betaBefore.head + 3);

    // Local source now tracks BOTH independent Center pointers!
    const pointersMulti = parsePublishedToPointers(readFileSync(localNotePath, "utf8"));
    assert.equal(pointersMulti.length, 2);
    assert.deepEqual(
      pointersMulti.map((p) => `${p.repo}:${p.docId}:r${p.revision}`),
      ["center-alpha:doc_event_arch:r1", "center-beta:doc_event_arch:r1"],
    );

    // --- Evidence ④ (part B): Modify local source -> --dry-run shows accurate delta diff -> --yes updates rev 1 -> 2 ---
    const updatedLocal = readFileSync(localNotePath, "utf8").replace(
      "Single writer commits canonical events deterministically.",
      "Single writer commits canonical events deterministically.\r\nDelta update verified on revision 2.",
    );
    writeFileSync(localNotePath, updatedLocal, "utf8");

    const deltaDryRun = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_event_arch", toRepo: "center-alpha", dryRun: true },
      auth("writer"),
    );
    assert.equal(deltaDryRun.outcome, "applied", JSON.stringify(deltaDryRun));
    const deltaDryPayload = parseEvidence<{
      readonly changeKind: string;
      readonly diff: {
        readonly hasPrevious: boolean;
        readonly unchanged: boolean;
        readonly addedLines: number;
        readonly unified: string;
      };
    }>(deltaDryRun);
    assert.equal(deltaDryPayload.changeKind, "updated");
    assert.equal(deltaDryPayload.diff.hasPrevious, true);
    assert.equal(deltaDryPayload.diff.unchanged, false);
    assert.equal(deltaDryPayload.diff.addedLines, 1);
    assert.ok(deltaDryPayload.diff.unified.includes("+Delta update verified on revision 2."));

    const deltaPublish = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_event_arch", toRepo: "center-alpha", confirm: true },
      auth("writer"),
    );
    assert.equal(deltaPublish.outcome, "applied", JSON.stringify(deltaPublish));
    const deltaPayload = parseEvidence<{
      readonly changeKind: string;
      readonly revision: number;
      readonly sha256: string;
    }>(deltaPublish);
    assert.equal(deltaPayload.changeKind, "updated");
    assert.equal(deltaPayload.revision, 2);

    // center-alpha pointer advanced to r2 while center-beta stayed untouched at r1!
    const pointersAfterDelta = parsePublishedToPointers(readFileSync(localNotePath, "utf8"));
    assert.deepEqual(
      pointersAfterDelta.map((p) => `${p.repo}:${p.docId}:r${p.revision}`),
      ["center-alpha:doc_event_arch:r2", "center-beta:doc_event_arch:r1"],
    );

    // --- Evidence ②: Fail-Closed rejection on bypass path/secret patterns (0 Center writes, 0 local writes) ---
    const bypassDocPath = path.join(parent, "dirty-bypass.md");
    const dirtyContent = [
      "---",
      'title: "Bypass Attempt"',
      "docId: doc_bypass_test",
      "domain: security",
      "---",
      "# Bypass Attempt",
      "",
      "```sh",
      "cat /Users/alice/private-key.pem",
      "```",
      "",
      "Token leak: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ987654",
      "",
    ].join("\n");
    writeFileSync(bypassDocPath, dirtyContent, "utf8");

    const headBeforeBypass = (await readCanonicalEvents("center-alpha", repoAlphaDir)).head;
    const bypassBlocked = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: bypassDocPath, toRepo: "center-alpha", confirm: true },
      auth("writer"),
    );
    assert.equal(bypassBlocked.outcome, "op_rejected", JSON.stringify(bypassBlocked));
    assert.equal(bypassBlocked.code, "kb_publish_blocked", JSON.stringify(bypassBlocked));
    assert.equal(
      (await readCanonicalEvents("center-alpha", repoAlphaDir)).head,
      headBeforeBypass,
      "fail-closed rejection must write 0 events to Center",
    );
    assert.equal(
      readFileSync(bypassDocPath, "utf8"),
      dirtyContent,
      "fail-closed rejection must not write published_to to local file",
    );

    // --- F-KB-PUB-01 regression: managed local-bundle publish preserves binary source.<ext> & bundle.assets byte-identically ---
    const pdfSourceBytes = Buffer.from("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n\x00\xffbinary\n", "latin1");
    const diagramAssetBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x99]);
    const managedPut = await host.run(
      "center-alpha",
      {
        kind: "kb-put",
        scope: "local",
        docId: "doc_managed_pdf",
        title: "Managed Architecture PDF",
        domain: "architecture",
        summary: "Managed local bundle with binary source and diagram asset.",
        tags: ["pdf", "design"],
        sourceFilename: "source.pdf",
        sourceMediaType: "application/pdf",
        sourceBytesBase64: pdfSourceBytes.toString("base64"),
        assets: [
          {
            path: "assets/diagram.png",
            mediaType: "image/png",
            base64: diagramAssetBytes.toString("base64"),
            page: 1,
          },
        ],
        content: [
          "---",
          'title: "Managed Architecture PDF"',
          "docId: doc_managed_pdf",
          "domain: architecture",
          "private_scratch_note: never-publish-me",
          "---",
          "# Managed Architecture PDF",
          "",
          "See [[99-Personal/Diary]] and D:\\private\\pdfs\\draft.pdf.",
          "",
          "Derived architecture narrative.",
          "",
        ].join("\n"),
      },
      auth("writer"),
    );
    assert.equal(managedPut.outcome, "applied", JSON.stringify(managedPut));
    const managedDir = path.join(userRoot, "local-kb", "center-alpha", "bundles", "doc_managed_pdf");
    const manifestBeforePublish = JSON.parse(readFileSync(path.join(managedDir, "manifest.json"), "utf8")) as {
      readonly revision: number;
      readonly source: Record<string, unknown>;
      readonly assets: readonly Record<string, unknown>[];
    };
    assert.equal(manifestBeforePublish.revision, 1);
    assert.equal(manifestBeforePublish.source.filename, "source.pdf");
    assert.equal(manifestBeforePublish.assets.length, 1);

    const managedPublish = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_managed_pdf", toRepo: "center-alpha", confirm: true },
      auth("writer"),
    );
    assert.equal(managedPublish.outcome, "applied", JSON.stringify(managedPublish));
    const managedPublishPayload = parseEvidence<{
      readonly docId: string;
      readonly revision: number;
      readonly sha256: string;
      readonly centerWritePerformed: boolean;
      readonly localPointerUpdated: boolean;
    }>(managedPublish);
    assert.equal(managedPublishPayload.docId, "doc_managed_pdf");
    assert.equal(managedPublishPayload.revision, 1);
    assert.equal(managedPublishPayload.centerWritePerformed, true);
    assert.equal(managedPublishPayload.localPointerUpdated, true);

    // Verify original binary source.pdf and assets/diagram.png remain byte-identical on disk and in manifest.json
    const manifestAfterPublish = JSON.parse(readFileSync(path.join(managedDir, "manifest.json"), "utf8")) as {
      readonly revision: number;
      readonly source: Record<string, unknown>;
      readonly assets: readonly Record<string, unknown>[];
    };
    assert.equal(manifestAfterPublish.revision, 2);
    assert.deepEqual(manifestAfterPublish.source, manifestBeforePublish.source);
    assert.deepEqual(manifestAfterPublish.assets, manifestBeforePublish.assets);
    assert.ok(
      readFileSync(path.join(managedDir, "source.pdf")).equals(pdfSourceBytes),
      "managed local-bundle writeback must not overwrite binary source.pdf",
    );
    assert.ok(
      readFileSync(path.join(managedDir, "assets", "diagram.png")).equals(diagramAssetBytes),
      "managed local-bundle writeback must not destroy bundle assets",
    );
    const managedViewAfter = readFileSync(path.join(managedDir, "view.md"), "utf8");
    const managedPointers = parsePublishedToPointers(managedViewAfter);
    assert.equal(managedPointers.length, 1);
    assert.equal(managedPointers[0]!.repo, "center-alpha");
    assert.equal(managedPointers[0]!.docId, "doc_managed_pdf");
    assert.equal(managedPointers[0]!.sha256, managedPublishPayload.sha256);

    // Center received sanitized Markdown with zero private residue
    const managedSharedReadRes = await host.run(
      "center-alpha",
      { kind: "kb-read", docId: "doc_managed_pdf", scope: "shared", full: true },
      auth("reader"),
    );
    assert.equal(managedSharedReadRes.outcome, "applied", JSON.stringify(managedSharedReadRes));
    const managedSharedRead = parseEvidence<{ readonly content: string }>(managedSharedReadRes);
    assert.equal(managedSharedRead.content.includes("[[99-Personal"), false);
    assert.equal(managedSharedRead.content.includes("D:\\private"), false);
    assert.equal(managedSharedRead.content.includes("private_scratch_note"), false);
    assert.ok(managedSharedRead.content.includes("Derived architecture narrative."));

    // Repeat publish of unchanged managed local-bundle returns idempotent no_changes and preserves binary source/assets
    const managedRepeat = await host.run(
      "center-alpha",
      { kind: "kb-publish", sourceRef: "doc_managed_pdf", toRepo: "center-alpha", confirm: true },
      auth("writer"),
    );
    assert.equal(managedRepeat.outcome, "no_changes", JSON.stringify(managedRepeat));
    assert.ok(readFileSync(path.join(managedDir, "source.pdf")).equals(pdfSourceBytes));
    assert.ok(readFileSync(path.join(managedDir, "assets", "diagram.png")).equals(diagramAssetBytes));
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});
