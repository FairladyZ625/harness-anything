import { stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { nonCryptoHex } from "@harness-anything/kernel/internal/integrity/non-crypto-fingerprint.ts";
import type { KbDocumentManifestV1 } from "@harness-anything/kernel/internal/domain/kb-document-bundle.ts";
import { computeKbPublishDiff, type KbPublishDiffSummary } from "@harness-anything/kernel/internal/domain/kb-diff.ts";
import {
  KB_PUBLISH_SCHEMA,
  kbPublishTargets,
  parsePublishedToPointers,
  sanitizeKnowledgePublishDraft,
  scanKbPublishResidualLeakage,
  upsertLocalPublishedToFrontmatter,
  type KbPublishLeakageHit,
  type KbPublishRedactionEntry,
  type KbPublishTarget,
  type KbPublishedPointerV1,
} from "@harness-anything/kernel/internal/domain/kb-sanitization.ts";
import { KbCommandError } from "./kb-write.ts";

export class KbPublishBlockedError extends KbCommandError {
  readonly hits: readonly KbPublishLeakageHit[];
  constructor(code: string, message: string, hits: readonly KbPublishLeakageHit[] = []) {
    super(code, message);
    this.name = "KbPublishBlockedError";
    this.hits = hits;
  }
}

export interface KbPublishSourceDocument {
  readonly sourceKind: "local-bundle" | "mounted-file" | "local-file";
  readonly rawMarkdown: string;
  readonly localDocId?: string;
  readonly fallbackTitle?: string;
  readonly fallbackDomain?: string;
  readonly fallbackTags?: readonly string[];
  readonly canWriteBack: boolean;
  readonly writeBackPublishedTo: (nextMarkdown: string, pointer: KbPublishedPointerV1) => void;
}

export interface KbPublishExistingSharedDocument {
  readonly revision: number;
  readonly viewSha256: string;
  readonly viewMarkdown: string | null;
}

export interface KbPublishTargetCenterPort {
  readonly repoId: string;
  readonly readExisting: (docId: string) => Promise<KbPublishExistingSharedDocument | null>;
  readonly writeSanitizedBundle: (input: {
    readonly docId: string;
    readonly manifest: KbDocumentManifestV1;
    readonly sanitizedMarkdown: string;
    readonly expectedVersion?: number;
    readonly idempotencyKey: string;
  }) => Promise<{
    readonly docId: string;
    readonly revision: number;
    readonly sha256: string;
    readonly workspaceRevision: number;
    readonly idempotentReplay: boolean;
  }>;
}

export interface KbPublishPorts {
  readonly source: KbPublishSourceDocument;
  readonly center: KbPublishTargetCenterPort;
  readonly now: string;
  readonly extraPrivateMarkers?: readonly string[];
  readonly knownPublishedLinks?: Readonly<Record<string, string>>;
}

export interface KbPublishRequest {
  readonly targetRepoId: string;
  readonly publishAs?: KbPublishTarget;
  readonly dryRun?: boolean;
  readonly confirm?: boolean;
  readonly docIdOverride?: string;
  readonly titleOverride?: string;
  readonly domainOverride?: string;
  readonly extraTags?: readonly string[];
  readonly expectedVersion?: number;
}

export interface KbPublishResult {
  readonly schema: typeof KB_PUBLISH_SCHEMA;
  readonly mode: "dry-run" | "publish";
  readonly changeKind: "created" | "updated" | "unchanged";
  readonly targetRepoId: string;
  readonly docId: string;
  readonly publishAs: KbPublishTarget;
  readonly revision: number;
  readonly sha256: string;
  readonly workspaceRevision: number;
  readonly idempotentReplay: boolean;
  readonly idempotentSkipped: boolean;
  readonly centerWritePerformed: boolean;
  readonly localPointerUpdated: boolean;
  readonly manifest: KbDocumentManifestV1;
  readonly sanitizedMarkdown: string;
  readonly diff: KbPublishDiffSummary;
  readonly redactions: readonly KbPublishRedactionEntry[];
  readonly strippedFrontmatterKeys: readonly string[];
  readonly publishedPointer: KbPublishedPointerV1 | null;
  readonly proposalReminder?:
    | { readonly status: "triggered"; readonly requestId: string; readonly toPersonId: string }
    | { readonly status: "skipped"; readonly reason: "dry_run" | "unchanged" | "not_proposal" }
    | { readonly status: "failed"; readonly code: string; readonly reason: string; readonly toPersonId: string };
}

function pointerMatchesRemote(
  pointer: KbPublishedPointerV1 | null,
  expected: {
    readonly repo: string;
    readonly docId: string;
    readonly revision: number;
    readonly sha256: string;
  },
): boolean {
  return (
    pointer !== null &&
    pointer.repo === expected.repo &&
    pointer.docId === expected.docId &&
    pointer.revision === expected.revision &&
    pointer.sha256 === expected.sha256
  );
}

/**
 * Bell-LaPadula one-way publish orchestration (`local-private` -> `center-shared`):
 *   1. Deterministically sanitizes the local Markdown source and fails closed on any residual leakage.
 *   2. Computes a structured diff against the target Center's previous published revision (if any).
 *   3. Returns a zero-write preview on `--dry-run`; requires explicit `--yes` confirmation to mutate.
 *   4. Skips Center writes idempotently when the sanitized `sha256` already matches Center.
 *   5. Writes ONLY the sanitized Document Bundle to Center (zero local path / mount / pointer fields),
 *      then atomically writes `published_to[]` back to the local source frontmatter only.
 */
export async function executeKbPublish(ports: KbPublishPorts, request: KbPublishRequest): Promise<KbPublishResult> {
  const targetRepoId = request.targetRepoId.trim();
  if (!targetRepoId) {
    throw new KbCommandError("missing_field", "kb publish requires --to-repo <repo-id>.");
  }
  const publishAs: KbPublishTarget = request.publishAs ?? "doc";
  if (!(kbPublishTargets as readonly string[]).includes(publishAs)) {
    throw new KbCommandError("invalid_field", `KB publish --as must be one of: ${kbPublishTargets.join(", ")}.`);
  }
  if (request.dryRun === true && request.confirm === true) {
    throw new KbCommandError("invalid_field", "Choose either --dry-run or --yes, not both.");
  }
  if (
    request.expectedVersion !== undefined &&
    (!Number.isSafeInteger(request.expectedVersion) || request.expectedVersion < 0)
  ) {
    throw new KbCommandError("invalid_field", "expectedVersion must be a non-negative integer.");
  }

  const sanitized = sanitizeKnowledgePublishDraft({
    rawMarkdown: ports.source.rawMarkdown,
    targetRepoId,
    publishAs,
    ...(request.docIdOverride === undefined ? {} : { docIdOverride: request.docIdOverride }),
    ...(ports.source.localDocId === undefined ? {} : { localDocId: ports.source.localDocId }),
    ...(request.titleOverride === undefined ? {} : { titleOverride: request.titleOverride }),
    ...(request.domainOverride === undefined ? {} : { domainOverride: request.domainOverride }),
    ...(request.extraTags === undefined ? {} : { extraTags: request.extraTags }),
    ...(ports.source.fallbackTitle === undefined ? {} : { fallbackTitle: ports.source.fallbackTitle }),
    ...(ports.source.fallbackDomain === undefined ? {} : { fallbackDomain: ports.source.fallbackDomain }),
    ...(ports.source.fallbackTags === undefined ? {} : { fallbackTags: ports.source.fallbackTags }),
    ...(ports.extraPrivateMarkers === undefined ? {} : { extraPrivateMarkers: ports.extraPrivateMarkers }),
    ...(ports.knownPublishedLinks === undefined ? {} : { knownPublishedLinks: ports.knownPublishedLinks }),
  });

  if (!sanitized.ok) {
    throw new KbPublishBlockedError(sanitized.code, sanitized.message, sanitized.hits);
  }

  const existingPointer = sanitized.existingPointers.find((entry) => entry.repo === targetRepoId) ?? null;
  const remoteExisting = await ports.center.readExisting(sanitized.docId);

  const previousSha256 = remoteExisting?.viewSha256 ?? existingPointer?.sha256 ?? null;
  const previousMarkdown = remoteExisting?.viewMarkdown ?? null;
  const diff = computeKbPublishDiff({
    previousMarkdown,
    nextMarkdown: sanitized.sanitizedMarkdown,
    previousSha256,
    nextSha256: sanitized.sha256,
  });

  const unchanged = remoteExisting !== null && remoteExisting.viewSha256 === sanitized.sha256;
  const changeKind: "created" | "updated" | "unchanged" = unchanged
    ? "unchanged"
    : remoteExisting !== null
      ? "updated"
      : "created";

  if (request.dryRun === true) {
    return {
      schema: KB_PUBLISH_SCHEMA,
      mode: "dry-run",
      changeKind,
      targetRepoId,
      docId: sanitized.docId,
      publishAs: sanitized.publishAs,
      revision: remoteExisting?.revision ?? 0,
      sha256: sanitized.sha256,
      workspaceRevision: 0,
      idempotentReplay: false,
      idempotentSkipped: unchanged,
      centerWritePerformed: false,
      localPointerUpdated: false,
      manifest: sanitized.manifest,
      sanitizedMarkdown: sanitized.sanitizedMarkdown,
      diff,
      redactions: sanitized.redactions,
      strippedFrontmatterKeys: sanitized.strippedFrontmatterKeys,
      publishedPointer: existingPointer,
    };
  }

  if (request.confirm !== true) {
    throw new KbCommandError(
      "confirmation_required",
      `Preview sanitized output and diff with --dry-run, then re-run with --yes to publish ${sanitized.docId} to ${targetRepoId}.`,
    );
  }

  if (unchanged && remoteExisting !== null) {
    const expectedPointer: KbPublishedPointerV1 = {
      repo: targetRepoId,
      docId: sanitized.docId,
      revision: remoteExisting.revision,
      sha256: sanitized.sha256,
      publishedAt: existingPointer?.publishedAt ?? ports.now,
      ...(sanitized.publishAs === "proposal" ? { publishedAs: "proposal" } : {}),
    };
    let localPointerUpdated = false;
    if (
      !pointerMatchesRemote(existingPointer, {
        repo: targetRepoId,
        docId: sanitized.docId,
        revision: remoteExisting.revision,
        sha256: sanitized.sha256,
      })
    ) {
      if (!ports.source.canWriteBack) {
        throw new KbCommandError(
          "kb_mount_readonly",
          `Local KB source is readonly; cannot write back published_to pointer for ${targetRepoId}.`,
        );
      }
      const nextLocalMarkdown = upsertLocalPublishedToFrontmatter(ports.source.rawMarkdown, expectedPointer);
      ports.source.writeBackPublishedTo(nextLocalMarkdown, expectedPointer);
      localPointerUpdated = true;
    }
    return {
      schema: KB_PUBLISH_SCHEMA,
      mode: "publish",
      changeKind: "unchanged",
      targetRepoId,
      docId: sanitized.docId,
      publishAs: sanitized.publishAs,
      revision: remoteExisting.revision,
      sha256: sanitized.sha256,
      workspaceRevision: 0,
      idempotentReplay: false,
      idempotentSkipped: true,
      centerWritePerformed: false,
      localPointerUpdated,
      manifest: sanitized.manifest,
      sanitizedMarkdown: sanitized.sanitizedMarkdown,
      diff,
      redactions: sanitized.redactions,
      strippedFrontmatterKeys: sanitized.strippedFrontmatterKeys,
      publishedPointer: expectedPointer,
    };
  }

  if (!ports.source.canWriteBack) {
    throw new KbCommandError(
      "kb_mount_readonly",
      `Local KB source is readonly; cannot write back published_to pointer after publishing to ${targetRepoId}.`,
    );
  }

  // Defense-in-depth Center outbound payload scan: structurally zero local provenance fields.
  const outboundCenterPayload = {
    docId: sanitized.docId,
    manifest: sanitized.manifest,
    viewMarkdown: sanitized.sanitizedMarkdown,
  };
  const defenseScan = scanKbPublishResidualLeakage({
    sanitizedMarkdown: sanitized.sanitizedMarkdown,
    manifest: sanitized.manifest,
    rawPayload: outboundCenterPayload,
    extraPrivateMarkers: ports.extraPrivateMarkers,
  });
  if (!defenseScan.ok) {
    throw new KbPublishBlockedError(
      "kb_publish_blocked",
      `Publish blocked at Center boundary (fail-closed): ${defenseScan.hits.map((h) => `${h.rule}:${h.match}`).join(", ")}`,
      defenseScan.hits,
    );
  }

  const expectedVersion = request.expectedVersion ?? remoteExisting?.revision ?? 0;
  const idempotencyKey = `kb-publish:${nonCryptoHex(
    stableStringify({
      targetRepoId,
      docId: sanitized.docId,
      sha256: sanitized.sha256,
      publishAs: sanitized.publishAs,
      expectedVersion,
    }),
    64,
  )}`;

  const written = await ports.center.writeSanitizedBundle({
    docId: sanitized.docId,
    manifest: sanitized.manifest,
    sanitizedMarkdown: sanitized.sanitizedMarkdown,
    expectedVersion,
    idempotencyKey,
  });

  const nextPointer: KbPublishedPointerV1 = {
    repo: targetRepoId,
    docId: written.docId,
    revision: written.revision,
    sha256: sanitized.sha256,
    publishedAt: ports.now,
    ...(sanitized.publishAs === "proposal" ? { publishedAs: "proposal" } : {}),
  };
  const nextLocalMarkdown = upsertLocalPublishedToFrontmatter(ports.source.rawMarkdown, nextPointer);
  const verifiedPointers = parsePublishedToPointers(nextLocalMarkdown);
  if (!verifiedPointers.some((entry) => entry.repo === targetRepoId && entry.docId === written.docId)) {
    throw new KbCommandError(
      "invalid_store",
      `Failed to serialize local published_to pointer for ${targetRepoId}/${written.docId}.`,
    );
  }
  ports.source.writeBackPublishedTo(nextLocalMarkdown, nextPointer);

  return {
    schema: KB_PUBLISH_SCHEMA,
    mode: "publish",
    changeKind,
    targetRepoId,
    docId: written.docId,
    publishAs: sanitized.publishAs,
    revision: written.revision,
    sha256: sanitized.sha256,
    workspaceRevision: written.workspaceRevision,
    idempotentReplay: written.idempotentReplay,
    idempotentSkipped: false,
    centerWritePerformed: !written.idempotentReplay,
    localPointerUpdated: true,
    manifest: sanitized.manifest,
    sanitizedMarkdown: sanitized.sanitizedMarkdown,
    diff,
    redactions: sanitized.redactions,
    strippedFrontmatterKeys: sanitized.strippedFrontmatterKeys,
    publishedPointer: nextPointer,
  };
}
