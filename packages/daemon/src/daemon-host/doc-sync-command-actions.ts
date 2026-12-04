import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CanonicalEventStore, TaskProjection } from "@harness-anything/kernel";
import { ledgerGitPath, localGitWorktreeSettlement, findCanonicalLedgerGitLayout } from "@harness-anything/storage";
import {
  classifyRawArtifactPath,
  resolveWorkspaceDocumentPath,
  classifyTextualArtifactPath,
  DOC_SYNC_INLINE_MAX_BYTES,
  documentPath,
  isDocEvent,
  parseDocWriteIntent,
  RAW_ARTIFACT_MAX_BYTES,
  resolveDocRoute,
  resolveHarnessLayout,
  sha256Bytes,
  stableStringify,
  normalizeCommandEnvelope,
  type ActorIdentity,
  type AuthorizationDecision,
  type EventPublicationKillpoint,
  type RuntimeArchiveWriteScope,
  type WriteReceiptDraft as WriteReceipt,
  type WriteSource,
} from "@harness-anything/kernel";
import { nodeIntent, scannerSubmit } from "./doc-sync-adjudication.ts";
import { intentFromScan, resolveDocExecutionBinding } from "./doc-sync-candidate-scanner.ts";
import type { AuthoredCandidateInventoryV1, DocCandidateScan } from "./doc-sync-candidate-scanner.ts";
import { claimBytes, directPaths } from "./doc-sync-details.ts";
import {
  artifactSource,
  docSyncError,
  gitModified,
  gitTracked,
  hasExactDocSyncActionFields,
  localProseSource,
  proof,
  rejectDocSyncAction,
  requiredDocSyncText,
} from "./doc-sync-files.ts";
import { publishDocIntent } from "./doc-sync-publication.ts";
import { readAction, readDocReceipt } from "./doc-sync-reads.ts";
import { readAuthoredDocumentBytes } from "./authored-document-read-port.ts";
import { runDocMaterialize } from "./doc-sync-materialize-action.ts";
import type { CanonicalMaterializationState } from "@harness-anything/kernel/internal/domain/entity-relation.ts";
import type { NodeTaskMaterializationPolicy } from "@harness-anything/kernel/internal/domain/task-wip-policy.ts";
import { taskWorktreeCandidateInventory, taskWorktreeRoot } from "./task-worktree-candidates.ts";
import { acceptTaskWorktreeDocumentBase } from "./worktree-setup.ts";
import { executionCredentialRejected, type RuntimeExecutionPrincipal } from "./runtime-execution-credential.ts";
import { requireExecutionDocumentSelection, selectedDocPaths } from "./runtime-execution-scope.ts";
import {
  noOp,
  scanDetail,
  scanRejectionSummary,
  workspacePathOf,
  scannerSettlement,
  scopeRequiredRejection,
} from "./doc-sync-settlement.ts";
import { scrubProviderValue, scrubSecretText } from "../runtime-engine/secret-scrub.ts";

export const DOC_COMMAND_FRAME_MAX_BYTES = DOC_SYNC_INLINE_MAX_BYTES;

const notJsonArtifact = Symbol("not-json-artifact");

export type Action = Readonly<Record<string, unknown>> & { readonly kind: string };

export interface Binding {
  readonly actor: ActorIdentity;
  readonly source: WriteSource;
  readonly authorizationDecision?: AuthorizationDecision;
  readonly executionPrincipal?: RuntimeExecutionPrincipal;
  readonly observedDocGitPaths?: readonly string[] | null;
}

export type Input = {
  readonly action: Action;
  readonly binding: Binding;
  readonly workspaceId: string;
  readonly rootDir: string;
  readonly store: CanonicalEventStore;
  readonly projection: TaskProjection;
  readonly nodeTaskMaterializationPolicy?: NodeTaskMaterializationPolicy;
  readonly now: () => string;
  readonly killpoint?: (point: EventPublicationKillpoint) => void;
  readonly authoredCandidateInventory?: AuthoredCandidateInventoryV1;
  readonly runtimeArchive?: RuntimeArchiveWriteScope;
  readonly unleasedTaskCommandId?: string;
  /**
   * The caller typed workspace-relative paths at the CLI boundary. Only then may a receipt print
   * the workspace spelling; daemon-internal callers keep the ledger's canonical authored keys.
   */
  readonly workspaceCoordinate?: boolean;
  readonly artifactDestinationWorkspaceCoordinate?: boolean;
};

export type DocSettlementReceipt = WriteReceipt & {
  readonly commitSha?: string | null;
  readonly settlement?: WriteReceipt["outcome"];
  readonly receiptId?: string;
  readonly summary?: string;
  readonly materializationState?: CanonicalMaterializationState;
};

export type ArtifactAddReceipt = DocSettlementReceipt & {
  readonly source?: string;
  readonly destination?: string;
};

export function isDocAction(kind: string): boolean {
  return (
    kind === "doc-status" ||
    kind === "doc-dry-run" ||
    kind === "doc-submit" ||
    kind === "doc-materialize" ||
    kind === "doc-show" ||
    kind === "doc-retire" ||
    kind === "doc-conflict-resolve" ||
    kind === "doc-conflict-discard-local" ||
    kind === "doc-conflict-overwrite-center"
  );
}

/**
 * The request entry holds no projection, so task ownership is proved here. Declared surfaces admit
 * non-task authored documents only; a different task package still requires its own lease.
 */
export function requireOwnTaskDocSelection(
  input: Pick<Input, "action" | "binding" | "rootDir"> & {
    readonly projection: Pick<Input["projection"], "taskIdForDocumentPath">;
  },
): void {
  const principal = input.binding.executionPrincipal,
    action = input.action;
  if (
    principal === undefined ||
    (principal.role !== "implementation" && principal.role !== "coordinator") ||
    principal.taskId === null
  )
    return;
  if (typeof action.taskId === "string") {
    if (action.taskId !== principal.taskId) throw executionCredentialRejected("write-other-task");
  }
  const paths = selectedDocPaths(action);
  if (paths === null) return;
  // A task's declared surfaces are workspace-relative grants written next to the plan; path
  // selections arrive here already translated to the authored key.
  requireExecutionDocumentSelection(
    {
      ...principal,
      surfaces: (principal.surfaces ?? []).map((surface) => authoredSurface(input.rootDir, surface)),
    },
    paths,
    (value) => {
      const logicalPath = documentPath(value);
      return { path: logicalPath, taskId: input.projection.taskIdForDocumentPath(logicalPath) };
    },
  );
}

/** The workspace spelling of a declared surface grant, translated to the authored key. */
export function authoredSurface(rootDir: string, surface: string): string {
  const prefix = path.relative(rootDir, resolveHarnessLayout(rootDir).authoredRoot).split(path.sep).join("/");
  return prefix && surface.startsWith(`${prefix}/`) ? surface.slice(prefix.length + 1) : surface;
}

/**
 * The worker authors its package in the task worktree, whose atomic-replaced files the canonical
 * checkout never sees. Feed the scanner the same worktree candidate inventory `task submit` carries,
 * so both channels publish the bytes that were actually written. The selection must name one task:
 * a mixed or unowned path set keeps the canonical scan and its own admission rules.
 */
function withWorktreeCandidates(input: Input): Input {
  if (input.authoredCandidateInventory !== undefined) return input;
  const taskId = singleSelectedTask(input);
  if (taskId === null) return input;
  const task = input.projection.read(taskId),
    taskRoot = task.packagePath === null ? null : taskWorktreeRoot(input, task.snapshot);
  if (taskRoot === null) return input;
  const inventory = taskWorktreeCandidateInventory(
    input.rootDir,
    taskRoot,
    task.packagePath,
    input.store.currentCut(),
    {
      store: input.store,
      projection: input.projection,
      executionIds: task.snapshot.executions.map((execution) => execution.executionId),
    },
  );
  if (inventory === undefined) return input;
  return { ...input, authoredCandidateInventory: inventory };
}

function singleSelectedTask(input: Input): string | null {
  const action = input.action;
  if (typeof action.taskId === "string") return action.taskId;
  if (!Array.isArray(action.paths) || action.paths.length === 0) return null;
  const owners = new Set(
    action.paths.map((value) =>
      typeof value === "string" ? input.projection.taskIdForDocumentPath(documentPath(value)) : null,
    ),
  );
  const [only] = owners;
  return owners.size === 1 && only !== null ? only : null;
}

/**
 * CLI-typed document paths are workspace-relative and carry an explicit coordinate marker. Translate
 * them once here and drop the marker before any doc action reads the action; daemon-internal callers
 * pass authored keys without the marker and keep their canonical coordinate.
 */
export function withWorkspaceDocumentPaths(
  input: Pick<Input, "action" | "rootDir" | "workspaceCoordinate">,
): Pick<Input, "action" | "rootDir" | "workspaceCoordinate"> {
  const action = input.action;
  if (action.pathCoordinate !== "workspace") return input;
  const { pathCoordinate: _pathCoordinate, ...authoredAction } = action,
    toAuthored = (value: string): string => {
      const resolved = resolveWorkspaceDocumentPath(input.rootDir, value);
      if (!resolved.ok) throw docSyncError("invalid_field", resolved.reason);
      return resolved.documentPath;
    };
  if (Array.isArray(authoredAction.paths) && authoredAction.paths.every((value) => typeof value === "string"))
    return {
      ...input,
      workspaceCoordinate: true,
      action: { ...authoredAction, paths: (authoredAction.paths as readonly string[]).map(toAuthored) },
    };
  if (typeof authoredAction.path === "string")
    return {
      ...input,
      workspaceCoordinate: true,
      action: { ...authoredAction, path: toAuthored(authoredAction.path) },
    };
  return { ...input, workspaceCoordinate: true, action: authoredAction };
}

export function requireDocCommandFrame(action: Action): void {
  if (Buffer.byteLength(JSON.stringify(action)) > DOC_COMMAND_FRAME_MAX_BYTES)
    throw docSyncError("invalid_command", "doc command frame exceeds the descriptor-only limit");
}

export function runDocAction(rawInput: Input): DocSettlementReceipt | Promise<DocSettlementReceipt> {
  const input = { ...rawInput, ...withWorkspaceDocumentPaths(rawInput) };
  requireDocCommandFrame(input.action);
  if (input.action.kind.startsWith("doc-conflict-")) return runLocalDocConflictExit(input);
  if (input.action.kind === "doc-materialize") {
    requireOwnTaskDocSelection(input);
    return runDocMaterialize(input);
  }
  if (input.action.kind === "doc-retire") return runDocRetire(input);
  if (input.action.kind !== "doc-submit") return readAction(withWorktreeCandidates(input));
  requireOwnTaskDocSelection(input);
  if (Array.isArray(input.action.paths)) {
    const derived = input.action.paths.find((candidate) => {
      if (typeof candidate !== "string" || !candidate.endsWith("/artifacts/explainer.html")) return false;
      const taskId = input.projection.taskIdForDocumentPath(candidate);
      if (typeof taskId === "string") return input.projection.read(taskId).snapshot.task?.taskClass === "work";
      return (
        input.projection
          .readTaskIndex?.({ activePackagesOnly: true })
          .rows.some(
            (row) =>
              row.taskClass === "work" && row.packagePath !== null && candidate.startsWith(`${row.packagePath}/`),
          ) ?? false
      );
    });
    if (derived)
      throw docSyncError(
        "derived_document_read_only",
        "Work explainers are rendered from the current work projection and cannot be written.",
      );
  }
  const scanInput = withWorktreeCandidates(input);
  const scan = localProseSource(scanInput.binding.source) ? scannerSubmit(scanInput) : null;
  if (scan && isScopelessSubmit(input.action)) return scopeRequiredRejection(input, scan);
  if (scan) {
    const explicitSelection = Array.isArray(input.action.paths) && input.action.paths.length > 0;
    if (explicitSelection && scan.rows.some((row) => row.state === "conflict")) {
      const rejection = rejectDocSyncAction(
        scanCommandId(input, scan),
        "preview_blocked",
        scanDetail(input, scan, "preview_blocked"),
      );
      const conflictIds = scan.rows
        .filter((row) => row.state === "conflict")
        .flatMap((row) => row.conflicts)
        .map((value) => /(?:^|\/)(doc-[0-9a-f]{64})(?:\/|$)/u.exec(value)?.[1] ?? null)
        .filter((value): value is string => value !== null);
      return {
        ...rejection,
        nextActions: conflictIds.map((id) => `ha doc conflict resolve ${id}`),
        summary: [
          "doc-submit: op_rejected",
          "skipped:",
          ...scan.rows
            .filter((row) => row.state === "conflict")
            .map(
              (row) =>
                `${workspacePathOf(input)(row.path)}\t${row.state}\t${row.reason ?? "candidate is not eligible"}`,
            ),
        ].join("\n"),
      };
    }
  }
  if (scan?.rows.some((row) => row.rejectionCode === "base_blob_changed"))
    return Object.assign(
      rejectDocSyncAction(
        scanCommandId(input, scan),
        "base_blob_changed",
        scanDetail(input, scan, "base_blob_changed"),
      ),
      { summary: scanRejectionSummary("base_blob_changed", scan, workspacePathOf(input)) },
    );
  if (scan && !scan.rows.some((row) => row.state === "eligible")) {
    const code = scanRejectionCode(scan),
      blocked = scanDetail(input, scan, code ?? "preview_blocked");
    return scan.rows.some((row) => row.state === "blocked" || row.state === "deletion")
      ? Object.assign(rejectDocSyncAction(scanCommandId(input, scan), code ?? "preview_blocked", blocked), {
          summary: scanRejectionSummary(code ?? "preview_blocked", scan, workspacePathOf(input)),
        })
      : acceptWorktreeBases(scanInput, scan, noOp(input, scan));
  }
  const prepared = scan ? intentFromScan(scan, input.workspaceId) : null,
    intent = prepared?.intent ?? nodeIntent(input);
  const receipt = publishDocIntent(
    input,
    intent,
    prepared?.claims ??
      intent.changes.map((change) =>
        change.candidate === null ? null : claimBytes(input.rootDir, change.candidate.ref),
      ),
    scan?.lease ??
      (intent.executionId === null ? null : input.projection.currentLeaseForExecution(intent.executionId, input.now())),
  );
  if (scan && (receipt.outcome === "applied" || receipt.outcome === "pending")) {
    acceptWorktreeBases(scanInput, scan, receipt);
    return scannerSettlement(input, scan, receipt);
  }
  return receipt;
}

/** Acknowledged bytes become the next local base; rejected paths never advance it. */
function acceptWorktreeBases(
  input: Input,
  scan: DocCandidateScan,
  receipt: DocSettlementReceipt,
): DocSettlementReceipt {
  const taskId = singleSelectedTask(input),
    taskRoot = taskId === null ? null : taskWorktreeRoot(input, input.projection.read(taskId).snapshot),
    rows = new Map(input.authoredCandidateInventory?.rows.map((row) => [row.path, row]));
  if (taskRoot === null || rows.size === 0) return receipt;
  for (const row of scan.rows) {
    const candidate = rows.get(row.path);
    if (!candidate?.bytes || row.candidateBlobSha256 !== input.projection.readDocument(row.path).document?.blobSha256)
      continue;
    acceptTaskWorktreeDocumentBase(taskRoot, row.path, candidate.bytes, input.rootDir);
  }
  return receipt;
}

function scanCommandId(input: Input, scan: DocCandidateScan): string {
  return normalizeCommandEnvelope({
    workspaceId: input.workspaceId,
    actor: input.binding.actor,
    source: input.binding.source,
    expectedRevision: scan.baseLedgerSha.revision ?? 0,
    command: input.action,
  }).opId;
}

// A local doc-submit that names neither a task nor a path is the deleted submit-all shape;
// `all: true` only spells the same whole-tree sweep, so it rides the same refusal.
function isScopelessSubmit(action: Action): boolean {
  return !Object.hasOwn(action, "taskId") && Array.isArray(action.paths) && action.paths.length === 0;
}

function scanRejectionCode(scan: DocCandidateScan): string | null {
  const blocked = scan.rows.filter(
    (row) => row.state === "blocked" || row.state === "deletion" || row.state === "conflict",
  );
  return (
    blocked
      .map((row) => row.rejectionCode)
      .find(
        (candidate) =>
          candidate === "lease_conflict" ||
          candidate === "deletion_forbidden" ||
          candidate === "doc_candidate_too_large" ||
          candidate === "task_package_unregistered",
      ) ?? (blocked.length > 0 ? "preview_blocked" : null)
  );
}

async function runLocalDocConflictExit(input: Input): Promise<WriteReceipt> {
  if (!hasExactDocSyncActionFields(input.action, ["kind", "conflictId"]))
    throw docSyncError("invalid_command", "doc conflict exit requires one conflictId");
  const conflictId = requiredDocSyncText(input.action.conflictId, "conflictId");
  if (!/^doc-[0-9a-f]{64}$/u.test(conflictId))
    throw docSyncError("invalid_command", "local doc conflictId must be a doc-prefixed SHA-256 identity");
  const conflict = localDocConflict(input.rootDir, conflictId);
  if (input.action.kind === "doc-conflict-discard-local") {
    localGitWorktreeSettlement.settleDocSyncConflict(input.rootDir, conflictId);
    const revision = input.store.readHead()?.revision ?? 0;
    return {
      outcome: "applied",
      opId: `doc-conflict:discard-local:${conflictId}:${revision}`,
      revision,
      origin: "doc-sync",
      evidence: stableStringify({ conflictId, path: conflict.logical, resolvedVia: "discard-local" }),
      visibility: "center",
      proof: proof(revision, revision, true, true),
    };
  }
  const source = input.action.kind === "doc-conflict-overwrite-center" ? conflict.scratch : conflict.target;
  if (!existsSync(source) || !lstatSync(source).isFile())
    throw docSyncError(
      "conflict_source_missing",
      input.action.kind === "doc-conflict-overwrite-center"
        ? "local conflict scratch is not a direct regular file"
        : "merge the conflict into its canonical document before resolving it",
    );
  const sourceBytes = readFileSync(source),
    submitted = await runDocAction({
      ...input,
      action: { kind: "doc-submit", paths: [conflict.logical] },
      authoredCandidateInventory: {
        schema: "harness-authored-candidate-inventory/v1",
        baseLedgerSha: input.store.currentCut(),
        rows: [
          {
            path: conflict.logical,
            safe: true,
            size: sourceBytes.byteLength,
            bytes: sourceBytes,
            conflicts: [],
          },
        ],
      },
    });
  if (["applied", "pending", "no_changes"].includes(submitted.outcome))
    localGitWorktreeSettlement.settleDocSyncConflict(input.rootDir, conflictId);
  return submitted;
}

function localDocConflict(
  rootDir: string,
  conflictId: string,
): { readonly logical: string; readonly scratch: string; readonly target: string } {
  const layout = resolveHarnessLayout(rootDir),
    record = localGitWorktreeSettlement.docSyncConflict(rootDir, conflictId);
  if (record === null) throw docSyncError("conflict_not_found", `local doc conflict ${conflictId} was not found`);
  const scratch = path.join(layout.rootDir, ...record.localPath.split("/")),
    target = path.join(layout.authoredRoot, ...record.logicalPath.split("/"));
  if (!directPaths(rootDir, [record.logicalPath]))
    throw docSyncError("conflict_not_found", `local doc conflict ${conflictId} has an invalid document path`);
  return { logical: record.logicalPath, scratch, target };
}

export function runDocRetire(input: Input): DocSettlementReceipt {
  const rawPaths = input.action.paths;
  if (
    !hasExactDocSyncActionFields(input.action, ["kind", "paths", "reason"]) ||
    !Array.isArray(rawPaths) ||
    !rawPaths.length ||
    rawPaths.some((item) => typeof item !== "string")
  )
    throw docSyncError("invalid_command", "doc retire requires paths and reason");
  const reason = requiredDocSyncText(input.action.reason, "reason").trim();
  let targets: ReturnType<typeof documentPath>[];
  try {
    targets = (rawPaths as readonly string[]).map((item) => documentPath(requiredDocSyncText(item, "path")));
  } catch {
    throw docSyncError("invalid_command", "doc retire requires valid doc-sync paths");
  }
  if (!directPaths(input.rootDir, targets) || targets.some((target) => !resolveDocRoute(target).allowed))
    throw docSyncError("invalid_command", "doc retire requires valid doc-sync paths");
  const changes: {
    readonly path: ReturnType<typeof documentPath>;
    readonly baseBlobSha256: string;
    readonly policyId: string;
    readonly candidate: null;
  }[] = [];
  for (const target of targets) {
    const read = input.projection.readDocument(target);
    if (read.watermark !== read.sourceRevision)
      throw docSyncError("projection_pending", "retry after the canonical projection catches up");
    const document = read.document;
    if (document === null) throw docSyncError("document_not_found", `canonical document does not exist: ${target}`);
    const authoredRoot = resolveHarnessLayout(input.rootDir).authoredRoot,
      authoredTarget = path.join(authoredRoot, ...target.split("/"));
    if (
      existsSync(authoredTarget) &&
      sha256Bytes(readAuthoredDocumentBytes(authoredRoot, target)) !== document.blobSha256
    )
      throw docSyncError(
        "retirement_local_modified",
        `restore or sync the locally modified document before retiring it: ${target}`,
      );
    changes.push({ path: target, baseBlobSha256: document.blobSha256, policyId: document.policyId, candidate: null });
  }
  const intent = parseDocWriteIntent(
    {
      schema: "doc-write-intent/v1",
      executionId: null,
      baseLedgerSha: input.store.currentCut(),
      changes,
    },
    input.workspaceId,
  );
  return publishDocIntent(
    input,
    intent,
    changes.map(() => null),
    null,
    { retirementReason: reason },
  );
}

export function runArtifactAdd(input: Input): ArtifactAddReceipt {
  // `pathCoordinate` is the thin CLI's caller-coordinate marker. Strip it before the exact action
  // check and keep the marker local to this boundary: daemon-internal artifact publishers continue
  // to receive and return the ledger's authored key.
  const pathCoordinate = input.action.pathCoordinate,
    workspaceCoordinate = pathCoordinate === "workspace" || pathCoordinate === "task-artifact",
    { pathCoordinate: _pathCoordinate, ...artifactAction } = input.action,
    normalizedInput: Input = {
      ...input,
      action: artifactAction,
      workspaceCoordinate,
      artifactDestinationWorkspaceCoordinate: pathCoordinate === "workspace",
    },
    toWorkspace = workspacePathOf(normalizedInput),
    taskId = requiredDocSyncText(artifactAction.taskId, "taskId"),
    destinationValue = requiredDocSyncText(artifactAction.destination, "destination"),
    inline = typeof artifactAction.content === "string" ? artifactAction.content : undefined,
    sourceValue = typeof artifactAction.source === "string" ? artifactAction.source : undefined;
  if (
    (inline === undefined) === (sourceValue === undefined) ||
    !hasExactDocSyncActionFields(artifactAction, [
      "kind",
      "taskId",
      inline === undefined ? "source" : "content",
      "destination",
    ])
  )
    throw docSyncError("invalid_command", "task artifact add requires exactly one of source or content");
  if (inline !== undefined && Buffer.byteLength(JSON.stringify(artifactAction)) > DOC_COMMAND_FRAME_MAX_BYTES)
    throw docSyncError("invalid_command", "inline task artifact exceeds the command frame limit");
  if (inline !== undefined) {
    const receipt = publishTaskArtifactBytes(
      normalizedInput,
      taskArtifactTarget(normalizedInput, taskId, destinationValue),
      Buffer.from(inline),
    );
    return (receipt.outcome === "applied" || receipt.outcome === "pending") && typeof receipt.destination === "string"
      ? { ...receipt, destination: toWorkspace(receipt.destination) }
      : receipt;
  }
  const source = artifactSource(normalizedInput, requiredDocSyncText(sourceValue, "source")),
    target = taskArtifactTarget(normalizedInput, taskId, destinationValue, source.absolute);
  // Size is settled from the file, not from a buffer: a source past the blob contract is refused
  // without first reading 50 MB of it into the daemon.
  if (lstatSync(source.absolute).size > RAW_ARTIFACT_MAX_BYTES)
    throw docSyncError(
      "artifact_too_large",
      `artifact source exceeds the ${RAW_ARTIFACT_MAX_BYTES} byte content object contract`,
    );
  const receipt = publishTaskArtifactBytes(normalizedInput, target, readFileSync(source.absolute));
  return receipt.outcome === "applied" || receipt.outcome === "pending"
    ? {
        ...receipt,
        source: source.relative,
        destination: toWorkspace(target.destination),
      }
    : receipt;
}

export function publishTaskArtifact(
  input: Omit<Input, "action">,
  artifact: {
    readonly taskId: string;
    readonly destination: string;
    readonly bytes: Uint8Array;
  },
): ArtifactAddReceipt {
  const taskId = requiredDocSyncText(artifact.taskId, "taskId"),
    destinationValue = requiredDocSyncText(artifact.destination, "destination"),
    action = { kind: "task-artifact-add", taskId },
    publicationInput: Input = { ...input, action },
    target = taskArtifactTarget(publicationInput, taskId, destinationValue);
  return publishTaskArtifactBytes(publicationInput, target, artifact.bytes);
}

function taskArtifactTarget(input: Input, taskId: string, destinationValue: string, sourceAbsolute?: string) {
  const task = input.projection.read(taskId);
  if (task.watermark !== task.sourceRevision || !task.packagePath || !task.snapshot.task)
    throw docSyncError("content_not_ready", `Task ${taskId} is not ready for artifact add`);
  let destination: ReturnType<typeof documentPath>;
  if (input.artifactDestinationWorkspaceCoordinate === true) {
    const resolved = resolveWorkspaceDocumentPath(input.rootDir, destinationValue);
    if (!resolved.ok) throw docSyncError("invalid_artifact_path", resolved.reason);
    try {
      destination = documentPath(resolved.documentPath);
    } catch {
      throw docSyncError(
        "invalid_artifact_path",
        "destination must be an artifact path under the current task artifacts/ directory",
      );
    }
  } else {
    const relativeDestination = destinationValue.startsWith("artifacts/")
      ? destinationValue
      : `artifacts/${destinationValue}`;
    try {
      destination = documentPath(`${task.packagePath}/${relativeDestination}`);
    } catch {
      throw docSyncError(
        "invalid_artifact_path",
        "destination must be an artifact path under the current task artifacts/ directory",
      );
    }
  }
  const classification = classifyTextualArtifactPath(destination),
    rawClassification = classifyRawArtifactPath(destination);
  if (
    !destination.startsWith(`${task.packagePath}/artifacts/`) ||
    (classification === null && rawClassification === null) ||
    !directPaths(input.rootDir, [destination])
  )
    throw docSyncError(
      "invalid_artifact_path",
      "destination must be an artifact path under the current task artifacts/ directory",
    );
  const layout = resolveHarnessLayout(input.rootDir),
    ledger = findCanonicalLedgerGitLayout(input.rootDir, input.store),
    authoredTarget = path.join(layout.authoredRoot, ...destination.split("/")),
    gitTarget = ledger ? ledgerGitPath(ledger, destination) : destination,
    projected = input.projection.readDocument(destination),
    tracked = ledger !== null && gitTracked(ledger.rootDir, gitTarget),
    sameUntrackedSource = sourceAbsolute === authoredTarget && !tracked && projected.document === null;
  return {
    taskId,
    destination,
    classification,
    rawClassification,
    authoredTarget,
    gitTarget,
    ledgerRootDir: ledger?.rootDir ?? layout.authoredRoot,
    projected,
    tracked,
    sameUntrackedSource,
  };
}

function publishTaskArtifactBytes(
  input: Input,
  target: ReturnType<typeof taskArtifactTarget>,
  bytes: Uint8Array,
): ArtifactAddReceipt {
  // A task artifact is evidence, and a command transcript is exactly where a provider's raw output
  // lands. Every task artifact write funnels through here (inline content, a text source file and
  // an internally published report), so this is the one place the byte form meets the scrubber.
  const content = scrubTaskArtifactBytes(bytes);
  const {
    taskId,
    destination,
    classification,
    rawClassification,
    authoredTarget,
    gitTarget,
    ledgerRootDir,
    projected,
    tracked,
    sameUntrackedSource,
  } = target;
  const authored = path.relative(input.rootDir, authoredTarget).split(path.sep).join("/"),
    authoredRoot = resolveHarnessLayout(input.rootDir).authoredRoot,
    authoredLogical = path.relative(authoredRoot, authoredTarget).split(path.sep).join("/");
  const projectedEdit =
    projected.document !== null &&
    existsSync(authoredTarget) &&
    sha256Bytes(readAuthoredDocumentBytes(authoredRoot, authoredLogical)) !== projected.document.blobSha256;
  if (projectedEdit || (tracked && gitModified(ledgerRootDir, gitTarget)))
    throw docSyncError(
      "artifact_tracked_edit",
      `destination is a tracked edit; use ha doc sync --submit --path ${workspacePathOf(input)(destination)}`,
    );
  if (tracked || (existsSync(authoredTarget) && !sameUntrackedSource) || projected.document !== null) {
    const sha = sha256Bytes(content),
      document = projected.document,
      // The projection names the revision that last wrote this path, so a same-bytes republish reads that one event.
      replay =
        document?.blobSha256 === sha &&
        existsSync(authoredTarget) &&
        sha256Bytes(readAuthoredDocumentBytes(authoredRoot, authoredLogical)) === sha
          ? input.store.readEventAtRevision?.(document.workspaceRevision)
          : undefined;
    if (
      replay &&
      isDocEvent(replay) &&
      replay.payload.changes.some((change) => change.path === destination && change.candidate?.sha256 === sha)
    )
      return { ...readDocReceipt(input, replay), destination };
    // The one-shot content channel never rewrites an accepted document: it carries no base sha, so an
    // overwrite here could not prove the writer read the current bytes. The base-sha doc channel is the
    // authorized update route, and the receipt names it instead of leaving a dead end.
    throw docSyncError(
      "artifact_collision",
      `artifact destination already exists: ${destination}; the published copy ${authored} is the source of truth. ` +
        `Edit it in place, then update it with ha doc sync --submit --path ${workspacePathOf(input)(destination)}`,
    );
  }
  if (projected.watermark !== projected.sourceRevision)
    return {
      outcome: "indeterminate",
      opId: `artifact:${input.store.currentCut().headDigest}`,
      code: "projection_pending",
      origin: "N/A",
    };
  // The bytes decide the policy, not the file name. Text keeps its opaque textual classification and
  // its real media type; anything that is not UTF-8 is published as raw bytes under the same claim
  // schema, so a PDF or a log with one stray byte keeps its filename and its exact content.
  const policy = utf8Decodable(content) ? classification : rawClassification;
  if (policy === null)
    throw docSyncError(
      "artifact_invalid_utf8",
      `${destination} names a textual format, so its source must be valid UTF-8`,
    );
  const sha = sha256Bytes(content),
    base = input.store.currentCut(),
    execution = resolveDocExecutionBinding(
      [destination],
      undefined,
      input.projection,
      input.binding.actor,
      input.binding.source,
      input.now(),
      taskId,
    ),
    lease = execution.lease,
    intent = parseDocWriteIntent(
      {
        schema: "doc-write-intent/v1",
        executionId: lease?.executionId ?? null,
        baseLedgerSha: base,
        changes: [
          {
            path: destination,
            baseBlobSha256: null,
            policyId: policy.policyId,
            candidate: {
              ref: `doc-sync-claims/${sha}`,
              sha256: sha,
              size: content.byteLength,
              mediaType: policy.mediaType,
            },
          },
        ],
      },
      input.workspaceId,
    ),
    receipt = publishDocIntent(input, intent, [content], lease);
  return receipt.outcome === "applied" || receipt.outcome === "pending" ? { ...receipt, destination } : receipt;
}

function utf8Decodable(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function scrubTaskArtifactBytes(bytes: Uint8Array): Uint8Array {
  if (!utf8Decodable(bytes)) return bytes;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    scrubbed = scrubTaskArtifactText(text);
  // Only allocate when a rule fired, so an artifact without credentials keeps its exact bytes.
  return scrubbed === text ? bytes : Buffer.from(scrubbed);
}

/**
 * A JSON artifact is scrubbed as data: a credential value then ends at its own JSON string, and a
 * credential-named key is dropped as a unit. Scrubbing the serialized text instead would read the
 * `\n` escape as ordinary characters and swallow the word that follows the secret.
 */
function scrubTaskArtifactText(text: string): string {
  const parsed = parseJsonArtifact(text);
  if (parsed === notJsonArtifact || parsed === null || typeof parsed !== "object") return scrubSecretText(text);
  const scrubbed = scrubProviderValue(parsed);
  return JSON.stringify(scrubbed) === JSON.stringify(parsed)
    ? text
    : `${JSON.stringify(scrubbed, null, 2)}${text.endsWith("\n") ? "\n" : ""}`;
}

/** JSON.parse is the classifier here; its syntax error means "not a JSON artifact", not a failure. */
function parseJsonArtifact(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return notJsonArtifact;
  }
}
