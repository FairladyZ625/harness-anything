import { consumeKnownError } from "../error-consumption.ts";
import { sha256Bytes } from "../integrity/stable-hash.ts";
import { eventObjectTarget } from "../layout/ledger-object-layout.ts";
import { type PortableDocumentPath } from "../layout/portable-path.ts";
import {
  artifactSubtreePath,
  classifyDocCandidate,
  classifyTextualArtifactPath,
  effectiveDocCandidateClassification,
  DOC_SYNC_INLINE_MAX_BYTES,
  type DocCandidateClassification,
  OPAQUE_TEXTUAL_POLICY_ID,
  RAW_ARTIFACT_MAX_BYTES,
  RAW_ARTIFACT_POLICY_ID,
} from "./artifact-text-classification.ts";
import { additiveProof, decisionDocumentPath, opaqueProof, touch } from "./doc-sync-regions.ts";
import { DOSSIER_DIRECTORY } from "./living-dossier.ts";
import { DOC_POLICY_ID, docRouteRegistry, DocSyncContractError } from "./doc-sync-types.ts";
import type {
  CurrentDocEventV1,
  DocContentBlob,
  DocEventChange,
  DocEventMutation,
  DocEventV1,
  DocPolicyUpgrade,
  DocWriteDecision,
  DocWriteDecisionInput,
  RuntimeArchiveWriteScope,
} from "./doc-sync-types.ts";
import { policyMatchesClaim, taskArtifactPath, taskFromPath, validDocEventChange } from "./doc-sync-validation.ts";
import { MIGRATION_DOCUMENT_POLICY_ID } from "./document-policy-ids.ts";
import type { DocSyncDifference, DocSyncUnresolvedTouch } from "./receipt-domain-registry.ts";
import { isSameExecution } from "./actor-domain-services.ts";
import { isTaskBoundRuntimeWriter, runtimeSessionIdFromActor } from "./task-bound-runtime-authority.ts";
import {
  freezeDeclaredWritePlan,
  isFrozenWritePlan,
  sameWriteTargets,
  isRecord,
  normalizeContentAddressedInputs,
  type FrozenWritePlan,
  type WriteTarget,
  sameWriteSource,
} from "./write-chain.contract.ts";

export function decideDocWrite(input: DocWriteDecisionInput): DocWriteDecision {
  return decideDocWriteInternal(input, true);
}

/** Lease/source/path criteria projection used by previews after qualification is evaluated elsewhere. */
export function decideDocWriteCriteria(input: DocWriteDecisionInput): DocWriteDecision {
  return decideDocWriteInternal(input, false);
}

function decideDocWriteInternal(input: DocWriteDecisionInput, requireAuthorization: boolean): DocWriteDecision {
  const paths = input.intent.changes.map((change, index) => ({
    path: change.path,
    baseBlobSha256: change.baseBlobSha256,
    currentBlobSha256: input.documents[index]?.blobSha256 ?? null,
    candidateBlobSha256: change.candidate?.sha256 ?? null,
  }));
  const holder =
    input.lease === null
      ? null
      : {
          taskId: input.lease.taskId,
          executionId: input.lease.executionId,
          personId: input.lease.actor.principal.personId,
          executorId: input.lease.actor.executor?.id ?? null,
          source: input.lease.source,
          expiresAt: input.lease.expiresAt,
          version: input.lease.version,
        };
  const differences: DocSyncDifference[] = [],
    unresolvedTouches: DocSyncUnresolvedTouch[] = [],
    deletions: { path: string; baseBlobSha256: string; source: "intent" }[] = [],
    changes: DocEventMutation[] = [],
    blobs: DocContentBlob[] = [];
  const authorizationDecision = input.authorizationDecision ?? null;
  const reject = (code: string): DocWriteDecision => ({
    accepted: false,
    code,
    authorizationDecision,
    detail: {
      kind: "doc_sync",
      code,
      baseLedgerSha: input.intent.baseLedgerSha,
      currentLedgerSha: input.currentLedgerSha,
      paths,
      holder,
      differences,
      unresolvedTouches,
      deletions,
    },
  });
  const retirementReason = input.retirementReason?.trim();
  if (
    retirementReason !== undefined &&
    (!retirementReason ||
      input.intent.changes.length === 0 ||
      input.intent.changes.some((change) => change.candidate !== null) ||
      input.intent.executionId !== null)
  )
    return reject("invalid_retirement");
  const runtimeSessionId = runtimeSessionIdFromActor(input.actor),
    runtimeActor = runtimeSessionId !== null,
    runtimeArchive = input.runtimeArchive,
    runtimeArchiveAccepted =
      runtimeArchive !== undefined &&
      runtimeSessionId === runtimeArchive.runtimeSessionId &&
      validRuntimeArchiveChanges(input, runtimeArchive);
  if (
    input.intent.executionId === null
      ? input.lease !== null || (runtimeArchive !== undefined ? !runtimeArchiveAccepted : runtimeActor)
      : input.lease === null || input.lease.phase !== "held" || input.lease.executionId !== input.intent.executionId
  )
    return reject("lease_conflict");
  if (
    requireAuthorization &&
    (input.intent.executionId !== null || runtimeArchiveAccepted) &&
    authorizationDecision?.outcome !== "allowed"
  )
    return reject("authorization_denied");
  const directHolder =
      input.lease !== null &&
      isSameExecution(input.lease.actor, input.actor) &&
      sameWriteSource(input.lease.source, input.source),
    runtimeWorker =
      input.lease !== null &&
      input.runtimeBinding !== undefined &&
      isTaskBoundRuntimeWriter(input.lease, input.actor, input.source, input.runtimeBinding);
  if (input.intent.executionId !== null && !directHolder) return reject("lease_conflict");
  for (const [index, change] of input.intent.changes.entries()) {
    const current = input.documents[index] ?? null,
      route = resolveDocRoute(change.path),
      task = input.resolvedTaskIds === undefined ? taskFromPath(change.path) : (input.resolvedTaskIds[index] ?? null),
      delegatedRuntimeTask = runtimeWorker && task === input.runtimeDelegatedTaskId;
    if (task !== null && input.lease !== null && task !== input.lease.taskId && !delegatedRuntimeTask)
      unresolvedTouches.push(
        touch(change.path, null, "target task does not match the execution lease", "matching-task-lease"),
      );
    if (!route.allowed)
      unresolvedTouches.push(touch(change.path, null, "path is owned by a typed route", route.requiredRoute));
    if (change.baseBlobSha256 !== (current?.blobSha256 ?? null)) return reject("base_blob_changed");
    const prosePolicyUpgradeFrom =
        change.policyId === DOC_POLICY_ID &&
        classifyTextualArtifactPath(change.path)?.policyId === DOC_POLICY_ID &&
        current !== null &&
        (current.policyId === MIGRATION_DOCUMENT_POLICY_ID || current.policyId === OPAQUE_TEXTUAL_POLICY_ID)
          ? current.policyId
          : null,
      policyUpgrade: DocPolicyUpgrade | null =
        prosePolicyUpgradeFrom === null ? null : { from: prosePolicyUpgradeFrom, to: DOC_POLICY_ID };
    if (
      (change.candidate !== null && !policyMatchesClaim(change.policyId, change.candidate)) ||
      (current !== null &&
        change.policyId !== OPAQUE_TEXTUAL_POLICY_ID &&
        policyUpgrade === null &&
        current.policyId !== change.policyId)
    )
      return reject("semantic_policy_changed");
    if (change.candidate === null) {
      if (change.baseBlobSha256 !== null) {
        deletions.push({
          path: change.path,
          baseBlobSha256: change.baseBlobSha256,
          source: "intent",
        });
        if (retirementReason !== undefined)
          changes.push({
            path: change.path,
            baseBlobSha256: change.baseBlobSha256,
            candidate: null,
            policyId: change.policyId,
            regionProofs: [],
          });
      }
      continue;
    }
    if (current === null && decisionDocumentPath(change.path)) {
      unresolvedTouches.push(
        touch(change.path, null, "Decision documents must be proposed through the typed route", "ha decision --help"),
      );
      continue;
    }
    const claim = input.claims[index];
    if (
      claim === null ||
      claim.byteLength !== change.candidate.size ||
      sha256Bytes(claim ?? new Uint8Array()) !== change.candidate.sha256
    )
      return reject("content_claim_mismatch");
    if (change.policyId === RAW_ARTIFACT_POLICY_ID) {
      // Raw bytes never become a string on the way in. The claim identity, the content object, and the
      // worktree file are all the same byte sequence, so there is nothing here for a decoder to change.
      if (!taskArtifactPath(change.path)) {
        unresolvedTouches.push(
          touch(change.path, null, "raw artifact bytes are limited to a task artifacts subtree", "task-artifact-add"),
        );
        continue;
      }
      if (change.candidate.size > RAW_ARTIFACT_MAX_BYTES) {
        unresolvedTouches.push(
          touch(change.path, null, `raw artifact exceeds ${RAW_ARTIFACT_MAX_BYTES} bytes`, "task-artifact-add"),
        );
        continue;
      }
      changes.push({
        path: change.path,
        baseBlobSha256: change.baseBlobSha256,
        candidate: {
          sha256: change.candidate.sha256,
          size: change.candidate.size,
          mediaType: change.candidate.mediaType,
        },
        policyId: change.policyId,
        regionProofs: opaqueProof().proofs,
      });
      blobs.push({
        sha256: change.candidate.sha256,
        size: change.candidate.size,
        mediaType: change.candidate.mediaType,
        body: claim,
      });
      continue;
    }
    let body: string;
    try {
      body = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: change.policyId === OPAQUE_TEXTUAL_POLICY_ID,
      }).decode(claim);
    } catch (error) {
      consumeKnownError(error);
      unresolvedTouches.push(touch(change.path, null, "claim is not valid UTF-8", "typed-binary-content"));
      continue;
    }
    if (change.policyId !== OPAQUE_TEXTUAL_POLICY_ID && body.includes("\r")) {
      unresolvedTouches.push(touch(change.path, null, "claim is not canonical LF text", "canonical-utf8-prose"));
      continue;
    }
    const semantic =
      change.policyId === OPAQUE_TEXTUAL_POLICY_ID
        ? opaqueProof()
        : additiveProof(change.path, current?.body ?? "", body, change.candidate.mediaType, current === null);
    differences.push(...semantic.differences);
    unresolvedTouches.push(...semantic.unresolved);
    changes.push({
      path: change.path,
      baseBlobSha256: change.baseBlobSha256,
      candidate: {
        sha256: change.candidate.sha256,
        size: change.candidate.size,
        mediaType: change.candidate.mediaType,
      },
      policyId: change.policyId,
      regionProofs: semantic.proofs,
      ...(policyUpgrade ? { policyUpgrade } : {}),
    });
    blobs.push({
      sha256: change.candidate.sha256,
      size: change.candidate.size,
      mediaType: change.candidate.mediaType,
      body,
    });
  }
  if (deletions.length && retirementReason === undefined) return reject("deletion_forbidden");
  // Every named path must retire: a change that records no deletion named a document the
  // projection never claimed, and one event must not silently drop part of the batch.
  if (retirementReason !== undefined && deletions.length !== input.intent.changes.length)
    return reject("document_not_found");
  if (unresolvedTouches.length) return reject("unresolved_touch");
  const event: CurrentDocEventV1 = {
    schema: "doc-event/v1",
    eventId: input.eventId,
    workspaceRevision: input.workspaceRevision,
    opId: input.opId,
    type: "documents_written",
    actor: input.actor,
    source: input.source,
    occurredAt: input.occurredAt,
    payload: {
      executionId: input.intent.executionId,
      baseLedgerSha: input.intent.baseLedgerSha,
      changes,
      ...(retirementReason === undefined ? {} : { retirementReason }),
    },
  };
  return {
    accepted: true,
    event,
    blobs: normalizeContentAddressedInputs(blobs),
    plan: docSyncWritePlan(event),
    authorizationDecision,
  };
}

function validRuntimeArchiveChanges(input: DocWriteDecisionInput, scope: RuntimeArchiveWriteScope): boolean {
  const artifactRoot = `${scope.packagePath}/artifacts`,
    requiredPath = `${artifactRoot}/dispatches/${scope.dispatchId}.json`,
    // The report is optional: a reviewer that authored its own report at the dispatch report path
    // before settlement already owns it, and the mission is only written on the first archive. The
    // ruling is optional for the same reason: only a worker that stopped for an owner ruling has
    // one, and settlement publishes the very bytes it read so the ask becomes visible to every read
    // face (dispatch row, receipt, agenda) without a second worker-side publication step.
    allowedPaths = new Set([
      requiredPath,
      `${artifactRoot}/reports/${scope.dispatchId}.md`,
      `${artifactRoot}/missions/${scope.dispatchId}.md`,
      `${artifactRoot}/rulings/${scope.dispatchId}.md`,
      // The abnormal-settlement evidence set is keyed by the same dispatch id. It is copied from
      // the execution node before archive retention rewrites or deletes the live stream, so every
      // path must stay inside this dispatch's own evidence directory.
      `${artifactRoot}/dispatches/${scope.dispatchId}/stream.jsonl`,
      `${artifactRoot}/dispatches/${scope.dispatchId}/provider-rollout.jsonl`,
      `${artifactRoot}/dispatches/${scope.dispatchId}/request-trace.json`,
    ]),
    paths = input.intent.changes.map(({ path }) => String(path));
  return (
    input.intent.executionId === null &&
    input.lease === null &&
    paths.length === new Set(paths).size &&
    paths.includes(requiredPath) &&
    paths.every((path) => allowedPaths.has(path)) &&
    input.intent.changes.every((change) => change.baseBlobSha256 === null && change.candidate !== null) &&
    input.resolvedTaskIds?.every((taskId) => taskId === scope.taskId) === true
  );
}

export function docSyncWritePlan(event: DocEventV1): FrozenWritePlan<"DocSyncSubmit"> {
  const targets: WriteTarget[] = [
    {
      kind: "event_file",
      path: eventObjectTarget(event.opId),
      operation: "create",
    },
    {
      kind: "event_head",
      path: "harness/events/head.json",
      operation: "replace",
    },
  ];
  for (const change of event.payload.changes)
    if (change.candidate === null)
      targets.push(
        {
          kind: "authored_file_delete",
          path: change.path,
          operation: "delete",
          baseSha256: change.baseBlobSha256!,
        },
        {
          kind: "projection_invalidation",
          projection: "document/v1",
          key: change.path,
        },
      );
    else
      targets.push(
        {
          kind: "authored_file",
          path: change.path,
          operation: "replace",
          sha256: change.candidate.sha256,
          size: change.candidate.size,
          mediaType: change.candidate.mediaType,
        },
        {
          kind: "projection_invalidation",
          projection: "document/v1",
          key: change.path,
        },
        {
          kind: "content_blob",
          sha256: change.candidate.sha256,
          size: change.candidate.size,
          mediaType: change.candidate.mediaType,
        },
      );
  return freezeDeclaredWritePlan({ commandType: "DocSyncSubmit", targets }, ["DocSyncSubmit"]);
}

export function assertDocSyncWritePlan(
  event: DocEventV1,
  plan: FrozenWritePlan<"DocSyncSubmit"> | undefined,
): asserts plan is FrozenWritePlan<"DocSyncSubmit"> {
  const expected = docSyncWritePlan(event);
  if (
    plan === undefined ||
    !isFrozenWritePlan(plan) ||
    plan.commandType !== expected.commandType ||
    !sameWriteTargets(plan.targets, expected.targets)
  )
    throw new DocSyncContractError("doc write plan must exactly declare event, head, projection, and content targets");
}

export function resolveDocRoute(path: PortableDocumentPath): {
  readonly allowed: boolean;
  readonly requiredRoute: string;
} {
  const taskFile = /^tasks\/[^/]+\/(.+)$/u.exec(path)?.[1],
    taskRoute =
      taskFile === "progress.md"
        ? "task-progress-append"
        : taskFile === "INDEX.md"
          ? "task-lifecycle"
          : taskFile === "task-contract.json"
            ? "task-contract-upgrade"
            : taskFile === "facts.md"
              ? "ha fact record --help"
              : taskFile?.startsWith("executions/")
                ? "task-lifecycle"
                : taskFile?.startsWith("reviews/")
                  ? "task-review-execution"
                  : null;
  if (taskRoute) return { allowed: false, requiredRoute: taskRoute };
  const denied = docRouteRegistry.find(({ prefix }) =>
    prefix === DOSSIER_DIRECTORY ? path.toLowerCase().startsWith(prefix) : path === prefix || path.startsWith(prefix),
  );
  return denied
    ? { allowed: false, requiredRoute: denied.requiredRoute }
    : { allowed: true, requiredRoute: "doc-sync" };
}

/**
 * Pure read-only route-owned projections (`route-owned` and not `workspace-config` / `harness.yaml`)
 * have no local write path, so local byte drift is repaired from canonical projections instead of
 * surfacing a user-edit conflict.
 */
export function isRouteOwnedReadOnlyProjection(route: {
  readonly allowed: boolean;
  readonly requiredRoute: string;
}): boolean {
  return !route.allowed && route.requiredRoute !== "workspace-config";
}

interface DocCandidateInspectionBase {
  readonly maxBytes: number;
  readonly route: ReturnType<typeof resolveDocRoute>;
}
export type DocCandidateInspection =
  | (DocCandidateInspectionBase & {
      readonly kind: "candidate";
      readonly bytes: Uint8Array | null;
      readonly classification: DocCandidateClassification;
    })
  | (DocCandidateInspectionBase & {
      readonly kind: "route-owned" | "inapplicable" | "unsupported" | "too-large";
      readonly bytes: Uint8Array | null;
      readonly classification: DocCandidateClassification | null;
    });

/**
 * Shared center/edge decision for a path before doc-sync consumes its bytes. The callback is invoked
 * only when the file size fits the path's one canonical channel limit; this preserves the center's
 * bounded read and makes edge membership, route ownership, and oversize outcomes identical.
 */
export function inspectDocCandidate(
  path: PortableDocumentPath,
  fileSize: number | null,
  persistedPolicyId: string | null,
  hasPersistedRow: boolean,
  readBytes: () => Uint8Array | null,
): DocCandidateInspection {
  const maxBytes = artifactSubtreePath(path) ? RAW_ARTIFACT_MAX_BYTES : DOC_SYNC_INLINE_MAX_BYTES,
    bytes = fileSize !== null && fileSize <= maxBytes ? readBytes() : null,
    byteVerdict = classifyDocCandidate(path, bytes),
    classification = effectiveDocCandidateClassification(path, byteVerdict, persistedPolicyId),
    route = resolveDocRoute(path),
    channelMember = hasPersistedRow || byteVerdict !== null,
    kind = !route.allowed
      ? "route-owned"
      : !channelMember
        ? "inapplicable"
        : classification === null
          ? "unsupported"
          : fileSize !== null && fileSize > maxBytes
            ? "too-large"
            : "candidate";
  if (kind === "candidate") {
    if (classification === null) throw new Error("candidate inspection requires a classification");
    return { kind, maxBytes, bytes, classification, route };
  }
  return { kind, maxBytes, bytes, classification, route };
}

export function isValidDocEventChange(value: unknown, allowUnknownFields = false): value is DocEventChange {
  return validDocEventChange(value, allowUnknownFields) && isRecord(value) && value.candidate !== null;
}
