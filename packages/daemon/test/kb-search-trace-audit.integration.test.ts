// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { containsHostAbsolutePath } from "@harness-anything/kernel/internal/domain/kb-document-event.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { dispatchStreamPath } from "../src/daemon-host/dispatch-stream.ts";
import { readExecutionKbReadRefs, recordExecutionKbReadRef } from "../src/daemon-host/kb-read-audit.ts";
import { revokeTestPolicyActions, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { signInAt } from "./keycloak.fixtures.ts";
import { seedSettingsEvent } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(rootDir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], { encoding: "utf8" }).trim();
}

function parseEvidence<T>(receipt: unknown): T {
  const rec = receipt as { readonly evidence?: unknown };
  assert.equal(typeof rec.evidence, "string", `Expected JSON evidence in receipt: ${JSON.stringify(receipt)}`);
  return JSON.parse(rec.evidence as string) as T;
}

function createFixture() {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-kb-s2-audit-"));
  const rootDir = path.join(parent, "repo");
  const userRoot = path.join(parent, "user");
  const mountDir = path.join(parent, "private-obsidian-vault");
  const ids = { admin: 6201, writer: 6202, reader: 6203, outsider: 6204 } as const;

  mkdirSync(path.join(rootDir, "harness"), { recursive: true });
  mkdirSync(mountDir, { recursive: true });
  git(rootDir, "init", "--quiet");
  git(rootDir, "config", "user.name", "KB S2 Test");
  git(rootDir, "config", "user.email", "kb-s2@example.invalid");
  git(rootDir, "commit", "--allow-empty", "--quiet", "-m", "base");
  writeFileSync(
    path.join(rootDir, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: kb-s2\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  git(rootDir, "add", "harness");
  git(rootDir, "commit", "--quiet", "-m", "harness");
  writeFileSync(
    path.join(mountDir, "local-runbook.md"),
    [
      "---",
      "docId: doc_local_vault_note",
      'title: "Local Vault Runbook"',
      "aliases: [vault-synonym]",
      "tags: [local-only]",
      "---",
      "# Local Vault Runbook",
      "",
      "## Private Recovery",
      "",
      "Local private instructions referencing vault-synonym.",
    ].join("\n"),
    "utf8",
  );
  return { parent, rootDir, userRoot, mountDir, ids, close: () => removeTempRepository(parent) };
}

test("KB S2 end-to-end evidence: tiered aliases ranking, pre-filter RBAC/ACL, superseded shielding, 1-2 hop trace, and sanitized readRefs", async () => {
  const fixture = createFixture();
  const repoId = "kb-s2";
  const authority = openPersistentWriterEpoch({
    stateRoot: path.join(fixture.userRoot, "fleet"),
    holderId: "kb-s2-seed",
  });
  try {
    const lease = authority.acquire(repoId);
    seedSettingsEvent({
      rootDir: fixture.rootDir,
      repoId,
      writerEpochFence: {
        schema: "harness-writer-epoch-fence/v1",
        stateRoot: path.join(fixture.userRoot, "fleet"),
        repoId,
        holderId: lease.holderId,
        epoch: lease.epoch,
      },
    });
  } finally {
    authority.close();
  }

  await signInPolicyTestUser(fixture.userRoot, "admin", [repoId], "admin");
  await signInPolicyTestUser(fixture.userRoot, "writer", [repoId], "contributor");
  await signInPolicyTestUser(fixture.userRoot, "reader", [repoId], "viewer");
  await signInPolicyTestUser(fixture.userRoot, "outsider", ["other-repo"], "viewer");
  revokeTestPolicyActions("outsider", repoId, ["repository-read"]);

  const host = await openDaemonHost({ daemonId: "kb-s2-audit", userRoot: fixture.userRoot });
  await host.attachmentsSettled();

  const auth = (person: keyof typeof fixture.ids) => {
    signInAt(fixture.userRoot, person);
    return {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: fixture.ids[person], source: "unix-socket-filesystem-owner-boundary" },
    } as const;
  };

  try {
    await host.admin({ kind: "register", rootDir: fixture.rootDir, repoId }, auth("admin"));

    // Mount local vault
    const mountRes = await host.run(
      repoId,
      { kind: "kb-mount", operation: "add", mountId: "personal-vault", rootPath: fixture.mountDir, mode: "readonly" },
      auth("writer"),
    );
    assert.equal(mountRes.outcome, "applied", JSON.stringify(mountRes));

    // Seed shared docs for Evidence 1, 2, 3, 4 & Trace
    const putBody = await host.run(
      repoId,
      {
        kind: "kb-put",
        docId: "doc_body_mention",
        scope: "shared",
        title: "General Subsystem Notes",
        domain: "architecture",
        summary: "Broad notes.",
        tags: ["s2"],
        expectedVersion: 0,
        content: "# General Notes\n\n## Miscellaneous\n\nA passing body mention of canaryalias.\n",
      },
      auth("writer"),
    );
    assert.equal(putBody.outcome, "applied", JSON.stringify(putBody));

    const putAlias = await host.run(
      repoId,
      {
        kind: "kb-put",
        docId: "doc_alias_primary",
        scope: "shared",
        title: "Constitutional Retrieval Guide",
        aliases: ["canaryalias"],
        domain: "architecture",
        summary: "Authoritative guide for retrieval.",
        tags: ["s2"],
        relations: ["supports:doc_body_mention"],
        expectedVersion: 0,
        content:
          "# Retrieval Guide\n\n<!-- page:2 -->\n## Alias Matching\n\nComplete chapter content without 500-token chunks.\n",
      },
      auth("writer"),
    );
    assert.equal(putAlias.outcome, "applied", JSON.stringify(putAlias));

    const putRestricted = await host.run(
      repoId,
      {
        kind: "kb-put",
        docId: "doc_sensitive_ops",
        scope: "shared",
        title: "Classified Topsecret Procedures",
        aliases: ["topsecretkey"],
        domain: "security",
        summary: "Restricted operational runbook.",
        allowedReaders: ["person:writer", "person:admin"],
        expectedVersion: 0,
        content: "# Classified\n\n## Key Material\n\nSensitive topsecretkey procedure.\n",
      },
      auth("writer"),
    );
    assert.equal(putRestricted.outcome, "applied", JSON.stringify(putRestricted));

    // --- Evidence ①: aliases match beats generic body match ---
    const searchRes = await host.run(
      repoId,
      { kind: "kb-search", query: "canaryalias", scope: "shared", limit: 10 },
      auth("reader"),
    );
    assert.equal(searchRes.outcome, "applied", JSON.stringify(searchRes));
    const searchPayload = parseEvidence<{
      readonly semanticRecallUsed: boolean;
      readonly hits: readonly {
        readonly scope: string;
        readonly matchedFields: readonly string[];
        readonly hitHeading: string | null;
        readonly hitLine: number | null;
        readonly card: { readonly docId: string };
      }[];
    }>(searchRes);
    assert.equal(searchPayload.semanticRecallUsed, false);
    assert.deepEqual(
      searchPayload.hits.map((h) => h.card.docId),
      ["doc_alias_primary", "doc_body_mention"],
    );
    assert.ok(searchPayload.hits[0]!.matchedFields.includes("aliases"));
    assert.equal(searchPayload.hits[1]!.hitHeading, "Miscellaneous");
    assert.equal(searchPayload.hits[1]!.hitLine, 5);

    // Dual-scope search returns both local and shared with explicit scope tags
    const dualSearch = await host.run(
      repoId,
      { kind: "kb-search", query: "vault-synonym", scope: "all", limit: 10 },
      auth("reader"),
    );
    assert.equal(dualSearch.outcome, "applied", JSON.stringify(dualSearch));
    const dualPayload = parseEvidence<{
      readonly hits: readonly { readonly scope: string; readonly card: { readonly docId: string } }[];
    }>(dualSearch);
    assert.deepEqual(
      dualPayload.hits.map((h) => `${h.scope}:${h.card.docId}`),
      ["local:doc_local_vault_note"],
    );

    // --- Evidence ②: unauthorized roles blocked before index recall ---
    const outsiderSearch = await host.run(
      repoId,
      { kind: "kb-search", query: "canaryalias", scope: "shared" },
      auth("outsider"),
    );
    assert.equal(outsiderSearch.code, "authorization_denied", JSON.stringify(outsiderSearch));

    const readerSensitive = await host.run(
      repoId,
      { kind: "kb-search", query: "topsecretkey", scope: "shared", limit: 10 },
      auth("reader"),
    );
    assert.equal(readerSensitive.outcome, "applied", JSON.stringify(readerSensitive));
    assert.equal(parseEvidence<{ readonly hits: readonly unknown[] }>(readerSensitive).hits.length, 0);

    const writerSensitive = await host.run(
      repoId,
      { kind: "kb-search", query: "topsecretkey", scope: "shared", limit: 10 },
      auth("writer"),
    );
    assert.equal(writerSensitive.outcome, "applied", JSON.stringify(writerSensitive));
    assert.deepEqual(
      parseEvidence<{ readonly hits: readonly { readonly card: { readonly docId: string } }[] }>(
        writerSensitive,
      ).hits.map((h) => h.card.docId),
      ["doc_sensitive_ops"],
    );

    // --- Evidence ③: superseded document hidden by default, visible with --include-archived ---
    const supersedeRes = await host.run(
      repoId,
      {
        kind: "kb-put",
        docId: "doc_alias_primary",
        scope: "shared",
        title: "Constitutional Retrieval Guide",
        aliases: ["canaryalias"],
        domain: "architecture",
        summary: "Superseded guide.",
        tags: ["s2"],
        status: "superseded",
        supersededBy: "doc_body_mention",
        relations: ["supersedes:doc_body_mention"],
        expectedVersion: 1,
        content: "# Retrieval Guide\n\nSuperseded content.\n",
      },
      auth("writer"),
    );
    assert.equal(supersedeRes.outcome, "applied", JSON.stringify(supersedeRes));

    const defaultAfterSupersede = await host.run(
      repoId,
      { kind: "kb-search", query: "canaryalias", scope: "shared", limit: 10 },
      auth("reader"),
    );
    assert.deepEqual(
      parseEvidence<{ readonly hits: readonly { readonly card: { readonly docId: string } }[] }>(
        defaultAfterSupersede,
      ).hits.map((h) => h.card.docId),
      ["doc_body_mention"],
    );

    const archivedAfterSupersede = await host.run(
      repoId,
      { kind: "kb-search", query: "canaryalias", scope: "shared", includeArchived: true, limit: 10 },
      auth("reader"),
    );
    assert.deepEqual(
      parseEvidence<{ readonly hits: readonly { readonly card: { readonly docId: string } }[] }>(
        archivedAfterSupersede,
      ).hits.map((h) => h.card.docId),
      ["doc_alias_primary", "doc_body_mention"],
    );

    // --- Trace 1-2 hops ---
    const traceRes = await host.run(
      repoId,
      { kind: "kb-trace", target: "doc_alias_primary", scope: "shared", depth: 2 },
      auth("reader"),
    );
    assert.equal(traceRes.outcome, "applied", JSON.stringify(traceRes));
    const tracePayload = parseEvidence<{
      readonly targetKind: string;
      readonly nodes: readonly { readonly id: string }[];
      readonly edges: readonly { readonly from: string; readonly to: string; readonly type: string }[];
    }>(traceRes);
    assert.equal(tracePayload.targetKind, "kb_document");
    assert.ok(tracePayload.nodes.some((n) => n.id === "kb/doc_body_mention"));
    assert.ok(tracePayload.edges.some((e) => e.type === "supersedes"));

    // --- Evidence ④: kb-read produces exact docId@revision readRefs with zero host absolute paths ---
    const sharedRead = await host.run(
      repoId,
      { kind: "kb-read", docId: "doc_body_mention", scope: "shared", section: "Miscellaneous" },
      auth("reader"),
    );
    assert.equal(sharedRead.outcome, "applied", JSON.stringify(sharedRead));
    assert.ok(Array.isArray(sharedRead.readRefs) && sharedRead.readRefs.length === 1);
    assert.equal(sharedRead.readRefs![0]!.ref, "doc_body_mention@1");
    assert.equal(sharedRead.readRefs![0]!.scope, "shared");
    assert.equal(containsHostAbsolutePath(JSON.stringify(sharedRead.readRefs)), false);

    const localRead = await host.run(
      repoId,
      { kind: "kb-read", docId: "doc_local_vault_note", scope: "local", section: "Private Recovery" },
      auth("reader"),
    );
    assert.equal(localRead.outcome, "applied", JSON.stringify(localRead));
    assert.ok(Array.isArray(localRead.readRefs) && localRead.readRefs.length === 1);
    assert.equal(localRead.readRefs![0]!.ref, "doc_local_vault_note@1");
    assert.equal(localRead.readRefs![0]!.scope, "local");
    assert.equal(localRead.readRefs![0]!.mountId, "personal-vault");
    const serializedLocalRef = JSON.stringify(localRead.readRefs);
    assert.ok(!serializedLocalRef.includes(fixture.mountDir), "readRefs must never leak local mount rootPath");
    assert.ok(!serializedLocalRef.includes(fixture.userRoot), "readRefs must never leak daemon userRoot");
    assert.equal(containsHostAbsolutePath(serializedLocalRef), false);

    // Execution dispatch stream persistence & retrieval
    const dispatchId = "dispatch_1234567890abcdef12345678";
    const streamFile = dispatchStreamPath(fixture.rootDir, dispatchId);
    mkdirSync(path.dirname(streamFile), { recursive: true });
    writeFileSync(
      streamFile,
      `${JSON.stringify({ schema: "runtime-dispatch-stream/v1", kind: "dispatch", dispatchId })}\n`,
      "utf8",
    );
    recordExecutionKbReadRef(fixture.rootDir, dispatchId, sharedRead.readRefs![0]!, "2026-11-29T08:05:00.000Z");
    recordExecutionKbReadRef(fixture.rootDir, dispatchId, localRead.readRefs![0]!, "2026-11-29T08:05:01.000Z");
    const persistedRefs = readExecutionKbReadRefs(fixture.rootDir, [dispatchId]);
    assert.deepEqual(
      persistedRefs.map((r) => `${r.scope}:${r.ref}`),
      ["shared:doc_body_mention@1", "local:doc_local_vault_note@1"],
    );
    assert.equal(containsHostAbsolutePath(JSON.stringify(persistedRefs)), false);
  } finally {
    await host.close();
    fixture.close();
  }
});
