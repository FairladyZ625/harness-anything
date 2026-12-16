// harness-test-tier: contract
import { rejectedAcceptance } from "./receipt-acceptance.fixtures.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { OPAQUE_TEXTUAL_POLICY_ID, RAW_ARTIFACT_MAX_BYTES } from "../../src/domain/artifact-text-classification.ts";
import {
  DOC_POLICY_ID,
  decideDocWrite,
  docRegionPolicyRegistry,
  documentPath,
  inspectDocCandidate,
  isRouteOwnedReadOnlyProjection,
  resolveDocRoute,
  serializeDocEvent,
  validateCurrentDocEvent,
  validateDocEvent,
  type DocumentState,
} from "../../src/domain/doc-sync.contract.ts";
import { MIGRATION_DOCUMENT_POLICY_ID } from "../../src/domain/migration-import-event.ts";
import { validateWriteReceipt } from "../../src/domain/write-chain.contract.ts";
import { sha256Text } from "../../src/integrity/stable-hash.ts";

import {
  actor,
  authorizeDocWrite,
  baseLedgerSha,
  claim,
  currentLedgerSha,
  decide,
  lease,
  opaqueClaim,
  state,
} from "./doc-sync.fixtures.ts";

test("center and edge share route ownership and the path-specific read cap", () => {
  const reviewsPath = documentPath("tasks/task_policy/reviews/.DS_Store"),
    reviews = inspectDocCandidate(reviewsPath, 24, null, false, () => Buffer.from([0, 1, 2]));
  assert.equal(reviews.kind, "route-owned");
  assert.deepEqual(reviews.route, { allowed: false, requiredRoute: "task-review-execution" });

  for (const logical of [
    "tasks/task_policy/evidence/dump.json",
    "tasks/task_policy/evidence/run.log",
    "tasks/task_policy/evidence/rows.csv",
  ]) {
    let read = false;
    const oversized = inspectDocCandidate(documentPath(logical), 256 * 1024 + 1, null, false, () => {
      read = true;
      return Buffer.from('{"ok":true}\\n');
    });
    assert.equal(oversized.kind, "inapplicable", logical);
    assert.equal(oversized.maxBytes, 256 * 1024, logical);
    assert.equal(read, false, `${logical}: over-cap bytes must not be opened`);
  }
  let artifactRead = false;
  const artifact = inspectDocCandidate(
    documentPath("tasks/task_policy/artifacts/evidence/dump.json"),
    RAW_ARTIFACT_MAX_BYTES + 1,
    null,
    false,
    () => {
      artifactRead = true;
      return Buffer.from('{"ok":true}');
    },
  );
  assert.equal(artifact.kind, "too-large");
  assert.equal(artifact.maxBytes, RAW_ARTIFACT_MAX_BYTES);
  assert.equal(artifactRead, false);
});

test("unrelated ledger changes pass while stale document bases reject with typed conflict detail", () => {
  const body = "# Notes\nA\n",
    change = {
      path: "context/notes.md",
      baseBlobSha256: sha256Text(body),
      policyId: DOC_POLICY_ID,
      candidate: claim(`${body}B\n`),
    } as const;
  const staleLedger = decide(change, state(body), Buffer.from(`${body}B\n`), {
    currentLedgerSha: {
      ...baseLedgerSha,
      headDigest: `sha256:${"b".repeat(64)}`,
    },
  });
  assert.equal(staleLedger.accepted, true, JSON.stringify(staleLedger));
  const staleBlob = decide({ ...change, baseBlobSha256: "c".repeat(64) }, state(body), Buffer.from(`${body}B\n`), {
    currentLedgerSha: { ...baseLedgerSha, revision: 4, headDigest: `sha256:${"b".repeat(64)}` },
  });
  assert.equal(staleBlob.accepted, false);
  if (staleBlob.accepted) return;
  assert.equal(staleBlob.code, "base_blob_changed");
  assert.equal(staleBlob.detail.holder?.personId, "person-owner");
  assert.equal(staleBlob.detail.paths[0]?.currentBlobSha256, sha256Text(body));
  assert.deepEqual(
    validateWriteReceipt({
      ...rejectedAcceptance,
      outcome: "op_rejected",
      opId: "doc-op",
      code: staleBlob.code,
      origin: "doc-sync-contract",
      evidence: `contract-rejection:${staleBlob.code}`,
      diagnostic: { kind: "failure", code: staleBlob.code },
      detail: staleBlob.detail,
      authorizationDecision: staleBlob.authorizationDecision!,
    }),
    [],
  );
  assert.equal(staleBlob.detail.holder?.version, 3);
});

test("claim mismatch, deletion, machine touch, and ambiguous headings fail closed", () => {
  const base = "# Notes\nA\n",
    additive = `${base}B\n`,
    change = {
      path: "context/notes.md",
      baseBlobSha256: sha256Text(base),
      policyId: DOC_POLICY_ID,
      candidate: claim(additive),
    } as const;
  const mismatch = decide(change, state(base), Buffer.from("wrong"));
  assert.equal(mismatch.accepted, false);
  if (!mismatch.accepted) assert.equal(mismatch.code, "content_claim_mismatch");
  const deletion = decide({ ...change, candidate: null }, state(base), null);
  assert.equal(deletion.accepted, false);
  if (!deletion.accepted) {
    assert.equal(deletion.code, "deletion_forbidden");
    assert.equal(deletion.detail.deletions[0]?.source, "intent");
  }
  for (const candidate of ["---\nowner: other\n---\n# Notes\nA\n", "# Same\nA\n# Same\nB\n"]) {
    const current = candidate.startsWith("---") ? "---\nowner: owner\n---\n# Notes\nA\n" : base,
      rejected = decide(
        {
          path: "context/notes.md",
          baseBlobSha256: sha256Text(current),
          policyId: DOC_POLICY_ID,
          candidate: claim(candidate),
        },
        state(current),
        Buffer.from(candidate),
      );
    assert.equal(rejected.accepted, false, candidate);
    if (!rejected.accepted) {
      assert.equal(rejected.code, "unresolved_touch");
      assert.equal(rejected.detail.unresolvedTouches.length > 0, true);
    }
  }
});

test("an explicit single-document retirement records its reason and declares the audited delete target", () => {
  const base = "# Temporary\n\nRetire me.\n",
    document = state(base),
    intent = {
      schema: "doc-write-intent/v1" as const,
      executionId: null,
      baseLedgerSha,
      changes: [
        {
          path: document.path,
          baseBlobSha256: document.blobSha256,
          policyId: document.policyId,
          candidate: null,
        },
      ],
    };
  const result = decideDocWrite({
    intent,
    opId: "doc-retire-op",
    eventId: "doc-retire-event",
    workspaceRevision: 3,
    actor,
    source: "local",
    occurredAt: "2026-08-12T11:00:00.000Z",
    currentLedgerSha,
    lease: null,
    authorizationDecision: null,
    documents: [document],
    claims: [null],
    retirementReason: "superseded temporary evidence",
  });
  assert.equal(result.accepted, true);
  if (!result.accepted) return;
  assert.equal(result.event.payload.retirementReason, "superseded temporary evidence");
  assert.equal(result.event.payload.changes[0]?.candidate, null);
  assert.deepEqual(validateCurrentDocEvent(result.event), []);
  assert.deepEqual(
    result.plan.targets.filter((target) => target.kind === "authored_file_delete"),
    [
      {
        kind: "authored_file_delete",
        path: document.path,
        operation: "delete",
        baseSha256: document.blobSha256,
      },
    ],
  );
  const invalid = decideDocWrite({
    intent,
    opId: "doc-retire-invalid",
    eventId: "doc-retire-invalid-event",
    workspaceRevision: 3,
    actor,
    source: "local",
    occurredAt: "2026-08-12T11:00:00.000Z",
    currentLedgerSha,
    lease: null,
    authorizationDecision: null,
    documents: [document],
    claims: [null],
    retirementReason: "   ",
  });
  assert.equal(invalid.accepted, false);
  if (!invalid.accepted) assert.equal(invalid.code, "invalid_retirement");
});

test("a multi-document retirement records one reason, one event, and every audited delete target", () => {
  const documents = [state("# First\n"), { ...state("# Second\n"), path: "context/second.md" }],
    reason = "superseded Electron profile remnants",
    base = {
      intent: {
        schema: "doc-write-intent/v1" as const,
        executionId: null,
        baseLedgerSha,
        changes: documents.map((document) => ({
          path: document.path,
          baseBlobSha256: document.blobSha256,
          policyId: document.policyId,
          candidate: null,
        })),
      },
      opId: "doc-retire-multi-op",
      eventId: "doc-retire-multi-event",
      workspaceRevision: 3,
      actor,
      source: "local",
      occurredAt: "2026-08-12T11:00:00.000Z",
      currentLedgerSha,
      lease: null,
      authorizationDecision: null,
      claims: [null, null],
      retirementReason: reason,
    };
  const result = decideDocWrite({ ...base, documents });
  assert.equal(result.accepted, true);
  if (!result.accepted) return;
  assert.equal(result.event.payload.retirementReason, reason);
  assert.deepEqual(
    result.event.payload.changes.map((change) => [change.path, change.candidate]),
    [
      ["context/notes.md", null],
      ["context/second.md", null],
    ],
  );
  assert.deepEqual(validateCurrentDocEvent(result.event), []);
  assert.deepEqual(
    result.plan.targets.filter((target) => target.kind === "authored_file_delete"),
    documents.map((document) => ({
      kind: "authored_file_delete",
      path: document.path,
      operation: "delete",
      baseSha256: document.blobSha256,
    })),
  );
  const missingDocument = decideDocWrite({
    ...base,
    opId: "doc-retire-missing-op",
    eventId: "doc-retire-missing-event",
    intent: {
      ...base.intent,
      changes: [
        ...documents.slice(0, 1).map((document) => ({
          path: document.path,
          baseBlobSha256: document.blobSha256,
          policyId: document.policyId,
          candidate: null,
        })),
        { path: "context/never-canonical.md", baseBlobSha256: null, policyId: DOC_POLICY_ID, candidate: null },
      ],
    },
    documents: [documents[0], null],
  });
  assert.equal(missingDocument.accepted, false);
  if (!missingDocument.accepted) assert.equal(missingDocument.code, "document_not_found");
  const mixed = decideDocWrite({
    ...base,
    opId: "doc-retire-mixed-op",
    eventId: "doc-retire-mixed-event",
    intent: {
      ...base.intent,
      changes: [
        ...base.intent.changes.slice(0, 1),
        {
          path: "context/second.md",
          baseBlobSha256: null,
          policyId: DOC_POLICY_ID,
          candidate: claim("# Second\n"),
        },
      ],
    },
    documents,
    claims: [null, Buffer.from("# Second\n")],
  });
  assert.equal(mixed.accepted, false);
  if (!mixed.accepted) assert.equal(mixed.code, "invalid_retirement");
});

test("direct CRLF claims name the line-ending repair when the contract rejects them", () => {
  const crlf = "# Notes" + String.fromCharCode(13) + "\nA" + String.fromCharCode(13) + "\n",
    result = decide(
      {
        path: "context/notes.md",
        baseBlobSha256: null,
        policyId: DOC_POLICY_ID,
        candidate: claim(crlf),
      },
      null,
      Buffer.from(crlf),
    );
  assert.equal(result.accepted, false);
  if (!result.accepted) {
    assert.equal(result.code, "unresolved_touch");
    assert.equal(result.detail.unresolvedTouches[0]?.reason, "claim is not canonical LF text");
    assert.equal(result.detail.unresolvedTouches[0]?.requiredRoute, "canonical-utf8-prose");
  }
});

test("prose regions may be removed, renamed, or reordered while file deletion and duplicate headings stay guarded", () => {
  const base = "# One\nA\n# Two\nB\n",
    prose = {
      path: "context/notes.md",
      baseBlobSha256: sha256Text(base),
      policyId: DOC_POLICY_ID,
      candidate: claim(base),
    } as const;
  const deletion = decide({ ...prose, candidate: null }, state(base), null);
  assert.equal(deletion.accepted, false);
  if (!deletion.accepted) assert.equal(deletion.code, "deletion_forbidden");
  const duplicate = "# Same\nA\n# Same\nB\n",
    duplicateResult = decide({ ...prose, candidate: claim(duplicate) }, state(base), Buffer.from(duplicate));
  assert.equal(duplicateResult.accepted, false);
  if (!duplicateResult.accepted)
    assert.equal(duplicateResult.detail.unresolvedTouches[0]?.reason, "duplicate heading anchor");
  const missing = "# One\nA\n",
    missingResult = decide({ ...prose, candidate: claim(missing) }, state(base), Buffer.from(missing));
  assert.equal(missingResult.accepted, true, JSON.stringify(missingResult));
  const allMissing = "Replacement prose.\n",
    allMissingResult = decide({ ...prose, candidate: claim(allMissing) }, state(base), Buffer.from(allMissing));
  assert.equal(allMissingResult.accepted, true, JSON.stringify(allMissingResult));
  const reordered = "# Two\nB\n# One\nA\n",
    reorderedResult = decide({ ...prose, candidate: claim(reordered) }, state(base), Buffer.from(reordered));
  assert.equal(reorderedResult.accepted, true, JSON.stringify(reorderedResult));
});

// dec_8AF65DA6436BAEF9DE764B485B CH1: the additive guard keeps order/existence only for machine
// regions; moving an authored section is not a region event at all. This pins the reported friction
// shape (a section moved across its siblings) so a future prose-order gate cannot return silently.
test("a task plan section reorder plus a new section stays authored prose with no region-order touch", () => {
  const base = [
      "---",
      "title: Moved section",
      "---",
      "# Moved section",
      "",
      "## Brief",
      "B",
      "## Goal",
      "G",
      "## Context",
      "C",
      "## Constraints",
      "K",
      "## Exit Criteria",
      "E",
      "## Verification",
      "V",
      "",
    ].join("\n"),
    path = "tasks/task-owner/task_plan.md",
    reordered = [
      "---",
      "title: Moved section",
      "---",
      "# Moved section",
      "",
      "## Brief",
      "B",
      "## Goal",
      "G",
      "## Exit Criteria",
      "E",
      "## Context",
      "C",
      "## Constraints",
      "K",
      "## Verification",
      "V",
      "## Added Section",
      "N",
      "",
    ].join("\n"),
    result = decide(
      { path, baseBlobSha256: sha256Text(base), policyId: DOC_POLICY_ID, candidate: claim(reordered) },
      { ...state(base), path: documentPath(path) },
      Buffer.from(reordered),
    );
  assert.equal(result.accepted, true, JSON.stringify(result));
  if (!result.accepted) return;
  const proofs = result.event.payload.changes[0]!.regionProofs.map((proof) => proof.regionId);
  assert.equal(proofs.includes("heading/exit criteria"), true);
  assert.equal(proofs.includes("heading/added section"), true);
});

test("a removed machine region yields one region-policy touch, not a paired diagnostic", () => {
  const base = "---\ntitle: Frozen\n---\n# Notes\nA\n",
    path = "context/frozen.md",
    candidate = "# Notes\nA\n",
    result = decide(
      { path, baseBlobSha256: sha256Text(base), policyId: DOC_POLICY_ID, candidate: claim(candidate) },
      { ...state(base), path: documentPath(path) },
      Buffer.from(candidate),
    );
  assert.equal(result.accepted, false);
  if (result.accepted) return;
  assert.equal(result.code, "unresolved_touch");
  assert.deepEqual(
    result.detail.unresolvedTouches.map((region) => [region.regionId, region.reason, region.requiredRoute]),
    [["machine/frontmatter", 'base region is missing: "machine/frontmatter"', "refresh-region-policy"]],
  );
});

test("fenced and indented code examples are content, not heading anchors", () => {
  const base = "# Notes\nBody\n",
    prose = {
      path: "context/notes.md",
      baseBlobSha256: sha256Text(base),
      policyId: DOC_POLICY_ID,
    } as const,
    fenced = [
      "# Notes",
      "Body",
      "```text",
      "# Notes",
      "# N-8961-11",
      "# N-8961-11",
      "```",
      "~~~sh",
      "# Notes",
      "# N-8961-12",
      "# N-8961-12",
      "~~~",
      "    # Notes",
      "    # indented code",
      "",
      "Tail.",
      "",
    ].join("\n"),
    accepted = decide({ ...prose, candidate: claim(fenced) }, state(base), Buffer.from(fenced));
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));

  const duplicate = `${fenced}# Notes\nMore.\n`,
    rejected = decide({ ...prose, candidate: claim(duplicate) }, state(base), Buffer.from(duplicate));
  assert.equal(rejected.accepted, false);
  if (!rejected.accepted) {
    assert.equal(rejected.code, "unresolved_touch");
    assert.equal(rejected.detail.unresolvedTouches[0]?.reason, "duplicate heading anchor");
  }
});

test("prose policy accepts body replacement while freezing region proofs and content target", () => {
  const base = "# Notes\nOriginal sentence.\n",
    candidate = "# Notes\nReplacement sentence.\n",
    result = decide(
      {
        path: "context/notes.md",
        baseBlobSha256: sha256Text(base),
        policyId: DOC_POLICY_ID,
        candidate: claim(candidate),
      },
      state(base),
      Buffer.from(candidate),
    );
  assert.equal(result.accepted, true);
  if (!result.accepted) return;
  assert.equal(
    result.plan.targets.some((target) => target.kind === "content_blob" && target.sha256 === sha256Text(candidate)),
    true,
  );
  assert.equal(result.plan.targets.filter((target) => target.kind === "content_blob").length, 1);
});

test("body-replaceable policy accepts shorter prose and emits a valid canonical event", () => {
  assert.equal(DOC_POLICY_ID, "markdown-body-replaceable/v1");
  assert.equal(docRegionPolicyRegistry[0]?.writable, "body-replaceable");
  const base = "# Notes\nA much longer original sentence.\n",
    candidate = "# Notes\nShort.\n",
    result = decide(
      {
        path: "context/notes.md",
        baseBlobSha256: sha256Text(base),
        policyId: DOC_POLICY_ID,
        candidate: claim(candidate),
      },
      state(base),
      Buffer.from(candidate),
    );
  assert.equal(result.accepted, true);
  if (!result.accepted) return;
  assert.doesNotThrow(() => serializeDocEvent(result.event));
});

test("new prose may establish frontmatter while existing machine frontmatter stays immutable", () => {
  const path = documentPath("context/frontmatter.md"),
    candidate = "---\ntitle: New document\n---\n# Notes\nBody\n";
  const created = decide(
    {
      path,
      baseBlobSha256: null,
      policyId: DOC_POLICY_ID,
      candidate: claim(candidate),
    },
    null,
    Buffer.from(candidate),
  );
  assert.equal(created.accepted, true, JSON.stringify(created));
  if (!created.accepted) return;
  const change = created.event.payload.changes[0]!;
  assert.equal(
    change.regionProofs.some((proof) => proof.regionId === "machine/frontmatter"),
    true,
  );

  const existingEmpty = { ...state(""), path };
  const introduced = decide(
    {
      path,
      baseBlobSha256: existingEmpty.blobSha256,
      policyId: DOC_POLICY_ID,
      candidate: claim(candidate),
    },
    existingEmpty,
    Buffer.from(candidate),
  );
  assert.equal(introduced.accepted, false);
  if (!introduced.accepted)
    assert.deepEqual(
      [introduced.code, introduced.detail.unresolvedTouches[0]?.reason],
      ["unresolved_touch", "new machine region is forbidden"],
    );

  const edited = candidate.replace("New document", "Changed document"),
    current = { ...state(candidate), path };
  const changed = decide(
    {
      path,
      baseBlobSha256: current.blobSha256,
      policyId: DOC_POLICY_ID,
      candidate: claim(edited),
    },
    current,
    Buffer.from(edited),
  );
  assert.equal(changed.accepted, false);
  if (!changed.accepted)
    assert.deepEqual(
      [changed.code, changed.detail.unresolvedTouches[0]?.reason],
      ["unresolved_touch", "machine region changed"],
    );
});

test("opaque textual policy is a whole-file CAS with no markdown parsing or region proofs", () => {
  const base = "---\nnot: frontmatter\n# Same\n# Same\nThis entire legacy payload is deliberately removed.\n",
    candidate = "<script/>\n",
    document: DocumentState = {
      ...state(base),
      path: documentPath("tasks/task-owner/artifacts/scripts/report.mjs"),
      mediaType: "text/javascript",
      policyId: OPAQUE_TEXTUAL_POLICY_ID,
    };
  const result = decide(
    {
      path: document.path,
      baseBlobSha256: sha256Text(base),
      policyId: OPAQUE_TEXTUAL_POLICY_ID,
      candidate: opaqueClaim(candidate, "text/javascript"),
    },
    document,
    Buffer.from(candidate),
  );
  assert.equal(result.accepted, true, JSON.stringify(result));
  if (!result.accepted) return;
  const change = result.event.payload.changes[0]!;
  assert.deepEqual(change.regionProofs, []);
  assert.deepEqual(validateDocEvent(JSON.parse(JSON.stringify(result.event))), []);
  assert.deepEqual(
    validateDocEvent({
      ...result.event,
      payload: {
        ...result.event.payload,
        changes: [
          {
            ...change,
            regionProofs: [
              {
                regionId: "prose/*",
                policyId: DOC_POLICY_ID,
                codecId: "markdown-regions/v1",
                baseSha256: sha256Text(base),
                candidateSha256: sha256Text(candidate),
                insertBytes: 0,
              },
            ],
          },
        ],
      },
    }),
    ["doc event change is invalid"],
  );
  assert.deepEqual(
    validateDocEvent({
      ...result.event,
      payload: {
        ...result.event.payload,
        changes: [
          {
            ...change,
            policyId: DOC_POLICY_ID,
            regionProofs: [
              {
                regionId: "prose/*",
                policyId: DOC_POLICY_ID,
                codecId: "markdown-regions/v1",
                baseSha256: sha256Text(base),
                candidateSha256: sha256Text(candidate),
                insertBytes: 0,
              },
            ],
          },
        ],
      },
    }),
    ["doc event change is invalid"],
  );
});

test("task path fallback derives the owning task from both real id shapes in slug folders", () => {
  const body = "report\n";
  const write = (taskId: string, folder: string) =>
    decide(
      {
        path: documentPath(`tasks/${folder}/artifacts/report.md`),
        baseBlobSha256: null,
        policyId: OPAQUE_TEXTUAL_POLICY_ID,
        candidate: opaqueClaim(body),
      },
      null,
      Buffer.from(body),
      { lease: { ...lease, taskId } },
    );

  const hexId = "task_f7cc215a54a194898ad733c20a";
  const ulidId = "task_01KWVTPX3AH5TG8VK4RJYXE7EZ";

  const hexWrite = write(hexId, `${hexId}-allowlist-hex-ref`);
  assert.equal(hexWrite.accepted, true, JSON.stringify(hexWrite));

  const ulidWrite = write(ulidId, `${ulidId}-legacy-ulid`);
  assert.equal(ulidWrite.accepted, true, JSON.stringify(ulidWrite));

  const mismatch = write(hexId, `${ulidId}-legacy-ulid`);
  assert.equal(mismatch.accepted, false);
  if (!mismatch.accepted) assert.equal(mismatch.code, "unresolved_touch");
});

test("the first authored write on a migrated document upgrades its policy one-way with from/to recorded", () => {
  const base = "# Notes\nA\n",
    next = `${base}B\n`,
    migrated = (body: string): DocumentState => ({
      ...state(body),
      policyId: MIGRATION_DOCUMENT_POLICY_ID,
    });
  const run = (policyId: string, current: DocumentState | null, candidate: string) =>
    decide(
      {
        path: "context/notes.md",
        baseBlobSha256: current?.blobSha256 ?? null,
        policyId,
        candidate: claim(candidate),
      },
      current,
      Buffer.from(candidate),
    );
  const upgraded = run(DOC_POLICY_ID, migrated(base), next);
  assert.equal(upgraded.accepted, true, JSON.stringify(upgraded));
  if (!upgraded.accepted) return;
  const change = upgraded.event.payload.changes[0]!;
  assert.equal(change.policyId, DOC_POLICY_ID);
  assert.deepEqual(change.policyUpgrade, {
    from: MIGRATION_DOCUMENT_POLICY_ID,
    to: DOC_POLICY_ID,
  });
  const restamped = run(DOC_POLICY_ID, { ...state(base), policyId: OPAQUE_TEXTUAL_POLICY_ID }, next);
  assert.equal(restamped.accepted, true, JSON.stringify(restamped));
  if (restamped.accepted)
    assert.deepEqual(restamped.event.payload.changes[0]?.policyUpgrade, {
      from: OPAQUE_TEXTUAL_POLICY_ID,
      to: DOC_POLICY_ID,
    });
  const artifactPath = "tasks/task-owner/artifacts/report.md",
    blockedArtifactRestamp = decide(
      {
        path: artifactPath,
        baseBlobSha256: sha256Text(base),
        policyId: DOC_POLICY_ID,
        candidate: claim(next),
      },
      { ...state(base), path: artifactPath, policyId: OPAQUE_TEXTUAL_POLICY_ID },
      Buffer.from(next),
    );
  assert.equal(blockedArtifactRestamp.accepted, false);
  if (!blockedArtifactRestamp.accepted) assert.equal(blockedArtifactRestamp.code, "semantic_policy_changed");
  assert.doesNotThrow(() => serializeDocEvent(upgraded.event));
  assert.deepEqual(validateDocEvent(JSON.parse(JSON.stringify(upgraded.event))), []);
  assert.deepEqual(
    validateDocEvent({
      ...upgraded.event,
      payload: {
        ...upgraded.event.payload,
        changes: [
          {
            ...change,
            policyUpgrade: {
              from: DOC_POLICY_ID,
              to: MIGRATION_DOCUMENT_POLICY_ID,
            },
          },
        ],
      },
    }),
    ["doc event change is invalid"],
  );
  for (const [name, rejected] of [
    ["migrated-shell write", run(MIGRATION_DOCUMENT_POLICY_ID, migrated(base), next)],
    ["downgrade after upgrade", run(MIGRATION_DOCUMENT_POLICY_ID, state(next), `${next}C\n`)],
  ] as const) {
    assert.equal(rejected.accepted, false, name);
    if (!rejected.accepted) assert.equal(rejected.code, "semantic_policy_changed", name);
  }
  const native = run(DOC_POLICY_ID, { ...state(next), workspaceRevision: 3 }, `${next}C\n`);
  assert.equal(native.accepted, true, JSON.stringify(native));
  if (native.accepted) assert.equal("policyUpgrade" in native.event.payload.changes[0]!, false);
});

test("an upgraded write still allows authored prose heading reordering", () => {
  const base = "# One\nA\n# Two\nB\n",
    reordered = "# Two\nB\n# One\nA\n",
    result = decide(
      {
        path: "context/notes.md",
        baseBlobSha256: sha256Text(base),
        policyId: DOC_POLICY_ID,
        candidate: claim(reordered),
      },
      { ...state(base), policyId: MIGRATION_DOCUMENT_POLICY_ID },
      Buffer.from(reordered),
    );
  assert.equal(result.accepted, true, JSON.stringify(result));
});

test("receipt detail registry rejects unregistered or open-ended detail shapes", () => {
  const body = "# Notes\nA\n",
    rejected = decide(
      {
        path: "context/notes.md",
        baseBlobSha256: sha256Text(body),
        policyId: DOC_POLICY_ID,
        candidate: null,
      },
      state(body),
      null,
    );
  if (rejected.accepted) assert.fail("expected rejection");
  const receipt = {
    ...rejectedAcceptance,
    outcome: "op_rejected",
    opId: "doc-op",
    code: rejected.code,
    origin: "doc-sync-contract",
    evidence: `contract-rejection:${rejected.code}`,
    diagnostic: { kind: "failure", code: rejected.code },
    detail: rejected.detail,
    authorizationDecision: authorizeDocWrite(),
  };
  assert.deepEqual(validateWriteReceipt(receipt), []);
  assert.match(
    validateWriteReceipt({
      ...receipt,
      detail: { ...rejected.detail, legacy: true },
    }).join("\n"),
    /registered receipt domain/u,
  );
});

test("a runtime-session actor with no lease still cannot submit a planned task's plan", () => {
  const scaffold = "# Planned\n\n## Brief\n\nScaffold.\n",
    authored = "# Planned\n\n## Brief\n\nAuthored.\n",
    document = { ...state(scaffold), path: "tasks/task-planned-planned/task_plan.md" },
    change = {
      path: document.path,
      baseBlobSha256: sha256Text(scaffold),
      policyId: DOC_POLICY_ID,
      candidate: claim(authored),
    } as const,
    creatorRuntimeActor = {
      principal: { personId: "person-owner" },
      executor: { kind: "agent", id: "runtime-session:runtime-creator" },
    } as const,
    plannedIntent = {
      schema: "doc-write-intent/v1",
      executionId: null,
      baseLedgerSha,
      changes: [change],
    } as const;
  const rejected = decideDocWrite({
    intent: plannedIntent,
    opId: "doc-plan-op",
    eventId: "doc-plan-event",
    workspaceRevision: 3,
    actor: creatorRuntimeActor,
    source: "local",
    occurredAt: "2026-08-12T11:00:00.000Z",
    currentLedgerSha,
    lease: null,
    authorizationDecision: null,
    documents: [document],
    claims: [Buffer.from(authored)],
  });
  assert.equal(rejected.accepted, false, "creating the task grants no doc-write authority");
  if (!rejected.accepted) assert.equal(rejected.code, "lease_conflict");
  const humanPrincipal = decideDocWrite({
    intent: plannedIntent,
    opId: "doc-plan-op-human",
    eventId: "doc-plan-event-human",
    workspaceRevision: 3,
    actor: { principal: { personId: "person-owner" }, executor: null },
    source: "local",
    occurredAt: "2026-08-12T11:00:00.000Z",
    currentLedgerSha,
    lease: null,
    authorizationDecision: null,
    documents: [document],
    claims: [Buffer.from(authored)],
  });
  assert.equal(humanPrincipal.accepted, true, "the repository prose channel is unchanged");
});

test("isRouteOwnedReadOnlyProjection distinguishes pure projections from workspace-config and authored docs", () => {
  for (const readOnlyPath of [
    "tasks/task_1/INDEX.md",
    "tasks/task_1/executions/exe_1.md",
    "tasks/task_1/progress.md",
    "tasks/task_1/facts.md",
    "tasks/task_1/task-contract.json",
    "tasks/task_1/reviews/rev_1.md",
    "dossiers/core/overview.md",
    "events/ev_1.json",
    "objects/sha256/ab/cd",
  ]) {
    const route = resolveDocRoute(documentPath(readOnlyPath));
    assert.equal(route.allowed, false, readOnlyPath);
    assert.equal(isRouteOwnedReadOnlyProjection(route), true, readOnlyPath);
  }
  const configRoute = resolveDocRoute(documentPath("harness.yaml"));
  assert.equal(configRoute.allowed, false);
  assert.equal(configRoute.requiredRoute, "workspace-config");
  assert.equal(isRouteOwnedReadOnlyProjection(configRoute), false);

  for (const authoredPath of [
    "tasks/task_1/task_plan.md",
    "tasks/task_1/closeout.md",
    "governance/standards/README.md",
  ]) {
    const route = resolveDocRoute(documentPath(authoredPath));
    assert.equal(route.allowed, true, authoredPath);
    assert.equal(isRouteOwnedReadOnlyProjection(route), false, authoredPath);
  }
});
