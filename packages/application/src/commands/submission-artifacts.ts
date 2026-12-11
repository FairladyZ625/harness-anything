import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { consumeKnownError } from "@harness-anything/kernel";
import {
  canonicalDocumentClaims,
  normalizeRelativeDocumentPath,
  sha256Bytes,
  type ArtifactDelivery,
} from "@harness-anything/kernel";
import type { SubmissionArtifactCell } from "./command-ports.ts";

/** Anchors name this task's artifacts package-relative; the frozen cut stores the full task-package path. */
export function submissionArtifactPath(packagePath: string, path: string): string {
  return path.startsWith("artifacts/") ? `${packagePath}/${path}` : path;
}

type SubmissionArtifact = {
  readonly anchor: ArtifactDelivery;
  readonly body: string;
  readonly encoding: "utf8" | "base64";
  readonly acceptance: string;
};

/** One read operation owns its acceptance index; no acceptance state survives the operation. */
export function createSubmissionArtifactReader(cell: SubmissionArtifactCell) {
  const acceptances = new Map<
    number,
    { readonly opId: string; readonly blobs: ReadonlyMap<string, string | undefined> } | null
  >();
  const acceptanceAt = (revision: number) => {
    if (!acceptances.has(revision)) {
      const event = cell.store.readEventAtRevision?.(revision);
      if (!event || event.workspaceRevision !== revision) acceptances.set(revision, null);
      else {
        const blobs = new Map<string, string>();
        for (const claim of canonicalDocumentClaims(event))
          if (!blobs.has(claim.path)) blobs.set(claim.path, claim.sha256);
        acceptances.set(revision, { opId: event.opId, blobs });
      }
    }
    return acceptances.get(revision);
  };
  return (packagePath: string, path: string, revision: number, expectedBlob?: string): SubmissionArtifact => {
    const invalid = (reason: string): never => {
      throw cell.cellCodedError(
        "invalid_submission",
        `Artifact ${path}@${revision}: ${reason}. Sync deliverables with ha doc sync --submit --task <task-id> before submitting.`,
      );
    };
    let normalized: string;
    try {
      normalized = normalizeRelativeDocumentPath(path);
    } catch (cause) {
      throw Object.assign(
        new Error(
          `Artifact path is invalid: ${path}. Sync deliverables with ha doc sync --submit --task <task-id> before submitting.`,
          { cause },
        ),
        { code: "invalid_submission" },
      );
    }
    const artifact = submissionArtifactPath(packagePath, normalized);
    if (normalized !== path || !artifact.startsWith(`${packagePath}/artifacts/`))
      return invalid("path must belong to this task's artifacts");
    if (!Number.isSafeInteger(revision) || revision < 1) invalid("revision must be a positive safe integer");
    const acceptance = acceptanceAt(revision);
    if (!acceptance) return invalid("revision is not a document acceptance");
    const blobSha256 = acceptance.blobs.get(artifact);
    if (!blobSha256) return invalid("revision did not accept this path");
    const bytes = cell.store.readContentBlob(blobSha256);
    if (!bytes || sha256Bytes(bytes) !== blobSha256 || (expectedBlob !== undefined && expectedBlob !== blobSha256))
      return invalid("accepted content is unavailable or does not match its frozen identity");
    const encoding = isUtf8(bytes) ? "utf8" : "base64";
    return {
      anchor: { path: artifact, revision, blobSha256 },
      body: Buffer.from(bytes).toString(encoding),
      encoding,
      acceptance: acceptance.opId,
    };
  };
}

/** Resolve only center-accepted bytes; current workspace files are never evidence for a historical cut. */
export function readSubmissionArtifact(
  cell: SubmissionArtifactCell,
  packagePath: string,
  path: string,
  revision: number,
  expectedBlob?: string,
): SubmissionArtifact {
  return createSubmissionArtifactReader(cell)(packagePath, path, revision, expectedBlob);
}

export function readSubmissionArtifactRange(
  cell: SubmissionArtifactCell,
  packagePath: string,
  path: string,
  revision: number,
  expectedBlob: string | undefined,
  offset: number,
  maxBytes: number,
): {
  readonly anchor: ArtifactDelivery;
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly encoding: "utf8" | "base64";
  readonly acceptance: string;
} {
  const resolved = resolveSubmissionArtifact(cell, packagePath, path, revision, expectedBlob);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0 ||
    maxBytes > 64 * 1024
  )
    throw cell.cellCodedError("invalid_submission", `Artifact ${path}@${revision}: invalid range.`);
  const encoding = verifyAcceptedContent(cell, resolved.blobSha256, resolved.size);
  const bytes = cell.store.readContentBlobRange(resolved.blobSha256, offset, maxBytes);
  if (!bytes)
    throw cell.cellCodedError(
      "invalid_submission",
      `Artifact ${path}@${revision}: accepted content is unavailable. ` +
        "Sync deliverables with ha doc sync --submit --task <task-id> before submitting.",
    );
  return {
    anchor: { path: resolved.artifact, revision, blobSha256: resolved.blobSha256 },
    bytes,
    size: resolved.size,
    encoding,
    acceptance: resolved.acceptance,
  };
}

const verifiedContent = new Map<string, "utf8" | "base64">();

/** Verify a frozen claim through the storage port's bounded range reads. */
export function verifyAcceptedContent(
  cell: SubmissionArtifactCell,
  blobSha256: string,
  size: number,
): "utf8" | "base64" {
  const key = `${blobSha256}:${size}`;
  const cached = verifiedContent.get(key);
  if (cached) return cached;
  const hash = createHash("sha256");
  let offset = 0;
  let utf8 = true;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  while (offset < size) {
    const bytes = cell.store.readContentBlobRange(blobSha256, offset, Math.min(64 * 1024, size - offset));
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > size - offset)
      throw cell.cellCodedError(
        "content_claim_mismatch",
        `Content object ${blobSha256} is shorter than its accepted size.`,
      );
    hash.update(bytes);
    if (utf8) {
      try {
        decoder.decode(bytes, { stream: true });
      } catch (error) {
        consumeKnownError(error);
        utf8 = false;
      }
    }
    offset += bytes.byteLength;
  }
  if (utf8) {
    try {
      decoder.decode();
    } catch (error) {
      consumeKnownError(error);
      utf8 = false;
    }
  }
  if (offset !== size || hash.digest("hex") !== blobSha256)
    throw cell.cellCodedError(
      "content_claim_mismatch",
      `Content object ${blobSha256} does not match its accepted digest.`,
    );
  const encoding = utf8 ? "utf8" : "base64";
  verifiedContent.set(key, encoding);
  return encoding;
}

/** True when `verifyAcceptedContent` already holds a verified encoding for this immutable blob digest. */
export function isAcceptedContentVerified(blobSha256: string, size: number): boolean {
  return verifiedContent.has(`${blobSha256}:${size}`);
}

function resolveSubmissionArtifact(
  cell: SubmissionArtifactCell,
  packagePath: string,
  path: string,
  revision: number,
  expectedBlob: string | undefined,
): { readonly artifact: string; readonly blobSha256: string; readonly size: number; readonly acceptance: string } {
  const invalid = (reason: string): never => {
    throw cell.cellCodedError(
      "invalid_submission",
      `Artifact ${path}@${revision}: ${reason}. Sync deliverables with ha doc sync --submit --task <task-id> before submitting.`,
    );
  };
  let normalized: string;
  try {
    normalized = normalizeRelativeDocumentPath(path);
  } catch (cause) {
    throw Object.assign(
      new Error(
        `Artifact path is invalid: ${path}. Sync deliverables with ha doc sync --submit --task <task-id> before submitting.`,
        { cause },
      ),
      {
        code: "invalid_submission",
      },
    );
  }
  const artifact = submissionArtifactPath(packagePath, normalized);
  if (normalized !== path || !artifact.startsWith(`${packagePath}/artifacts/`))
    return invalid("path must belong to this task's artifacts");
  if (!Number.isSafeInteger(revision) || revision < 1) invalid("revision must be a positive safe integer");
  const event = cell.store.readEventAtRevision?.(revision);
  if (!event || event.workspaceRevision !== revision) return invalid("revision is not a document acceptance");
  const claim = canonicalDocumentClaims(event).find((candidate) => candidate.path === artifact);
  const blobSha256 = claim?.sha256;
  if (!blobSha256) return invalid("revision did not accept this path");
  if (expectedBlob !== undefined && expectedBlob !== blobSha256)
    return invalid("frozen identity does not match the accepted content");
  const size = claim.size ?? cell.store.readContentBlobSize(blobSha256);
  if (!Number.isSafeInteger(size) || size! < 0) return invalid("accepted content object has no valid size");
  return { artifact, blobSha256, size: size!, acceptance: event.opId };
}
