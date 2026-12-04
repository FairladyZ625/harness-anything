import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  classifyTextualArtifactPath,
  compileDecisionWrite,
  documentPath,
  resolveHarnessLayout,
  runtimeSessionIdFromActor,
  sha256Text,
  type DocClaimRef,
  type DocEventChange,
  type DocWriteIntent,
  type TaskProjectionQueries,
} from "@harness-anything/kernel";
import { claimBytes } from "./doc-sync-details.ts";
import { cellCodedError } from "./repo-cell-errors.ts";
import type { RepoCellBinding, RepoTaskAction } from "./repo-cell-types.ts";
import type { RepoCellOperationalContext } from "./repo-cell-types.ts";
import { readAuthoredDocumentBytes } from "./authored-document-read-port.ts";
import { readDispatchStream } from "./dispatch-stream.ts";
import { decisionWritePlan } from "@harness-anything/kernel/internal/domain/decision-event";

/**
 * The reviewer-authored Markdown report is the physical credential behind every recorded Review.
 * A dispatched review (`review-<dispatchId>`) reports at `artifacts/reports/<dispatchId>.md`; any
 * other review reports at `artifacts/reports/<reviewId>.md`. Recording requires substantive report
 * bytes, either already on disk or carried in the same atomic publication. Consent requires the
 * landed report; a Review packet alone is never sufficient.
 */
export function reviewReportRelativePath(packagePath: string, reviewId: string): string | null {
  const stem = reviewId.startsWith("review-") ? reviewId.slice("review-".length) : reviewId;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(stem) ? `${packagePath}/artifacts/reports/${stem}.md` : null;
}

type ReviewReportCredential = {
  readonly path: string;
  readonly sha256: string;
  readonly size: DocEventChange["candidate"]["size"];
  readonly mediaType: "text/markdown";
  readonly body: string;
};

export function assertPhysicalReviewReport(input: {
  readonly rootDir: string;
  readonly packagePath: string | null;
  readonly reviewId: string;
  readonly subject: string;
  readonly retry: string;
  readonly carriedReport?: { readonly path: string; readonly body: string };
  /** Absolute report the action named; absent means the canonical authored root. */
  readonly physicalReport?: string;
  /**
   * Ledger read used only when the authored file is absent. A pure PG center with
   * `nodeTaskMaterializationPolicy === "none"` persists the report here and never
   * writes the file. A file that is present stays the credential, so a local
   * overwrite is still rejected.
   */
  readonly projection?: Pick<TaskProjectionQueries, "readDocument">;
}): ReviewReportCredential {
  const retry = input.retry,
    report = input.packagePath === null ? null : reviewReportRelativePath(input.packagePath, input.reviewId);
  if (report === null)
    throw cellCodedError(
      "review_report_missing",
      `Review ${input.reviewId} has no resolvable physical report path; write the reviewer-authored Markdown ` +
        `report under the ${input.subject} package's ` +
        `artifacts/reports/ directory, then retry ${retry}.`,
    );
  const display = input.physicalReport ?? `harness/${report}`,
    absolute =
      input.physicalReport ?? path.join(resolveHarnessLayout(input.rootDir).authoredRoot, ...report.split("/"));
  if (input.carriedReport && input.carriedReport.path !== report)
    throw cellCodedError("review_report_invalid", `Review report must be ${report}.`);
  if (!input.carriedReport) {
    const entry = lstatSync(absolute, { throwIfNoEntry: false });
    if (!entry)
      return input.projection
        ? canonicalReviewReport(input.projection, report, display, input.reviewId, retry)
        : missingReviewReport(input.reviewId, display, retry);
    if (!entry.isFile() || entry.isSymbolicLink())
      throw cellCodedError(
        "review_report_invalid",
        `Review report ${display} must be a regular file, not a symbolic ` +
          `link; rewrite the reviewer-authored Markdown report there, then retry ${retry}.`,
      );
  }
  let body: string;
  try {
    body =
      input.carriedReport?.body ??
      new TextDecoder("utf-8", { fatal: true }).decode(
        input.physicalReport === undefined
          ? readAuthoredDocumentBytes(resolveHarnessLayout(input.rootDir).authoredRoot, report)
          : readFileSync(input.physicalReport),
      );
  } catch {
    throw cellCodedError(
      "review_report_invalid",
      `Review report ${display} is not readable UTF-8 text; rewrite it as the ` +
        `reviewer-authored Markdown report, then retry ${retry}.`,
    );
  }
  return substantiveReviewReport(report, body, display, retry);
}

function missingReviewReport(reviewId: string, display: string, retry: string): never {
  throw cellCodedError(
    "review_report_missing",
    `Review ${reviewId} has no physical report on disk: expected ${display}. ` +
      `Write the reviewer-authored Markdown report there, then retry ${retry}. ` +
      "A Review recorded without its landed report cannot be consented.",
  );
}

/** Same non-empty and Markdown-heading bar the on-disk credential uses. */
function substantiveReviewReport(report: string, body: string, display: string, retry: string): ReviewReportCredential {
  if (!body.trim())
    throw cellCodedError(
      "review_report_invalid",
      `Review report ${display} is empty; write the substantive Markdown ` +
        `review findings there, then retry ${retry}.`,
    );
  if (!/^ {0,3}#{1,6}\s+\S/mu.test(body))
    throw cellCodedError(
      "review_report_invalid",
      `Review report ${display} is not a substantive review document (it must ` +
        "carry at least one Markdown heading and real findings); provider error output or a placeholder does not " +
        `qualify. Rewrite it, then retry ${retry}.`,
    );
  return {
    path: report,
    sha256: sha256Text(body),
    size: Buffer.byteLength(body) as DocEventChange["candidate"]["size"],
    mediaType: "text/markdown",
    body,
  };
}

function canonicalReviewReport(
  projection: Pick<TaskProjectionQueries, "readDocument">,
  report: string,
  display: string,
  reviewId: string,
  retry: string,
): ReviewReportCredential {
  const read = projection.readDocument(report),
    document =
      read.status === "ready" && read.watermark >= read.sourceRevision && read.document !== null ? read.document : null;
  if (document === null) return missingReviewReport(reviewId, display, retry);
  return substantiveReviewReport(report, document.body, display, retry);
}

function insideAnyWorkspaceRoot(roots: readonly string[], candidate: string): boolean {
  return roots.some((rootDir) => insideWorkspace(rootDir, candidate));
}

function canonicalizeExistingPrefix(target: string): string {
  const resolved = path.resolve(target);
  if (existsSync(resolved)) return realpathSync.native(resolved);
  const pending: string[] = [];
  let current = resolved;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    pending.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync.native(current), ...pending);
}

function realWorkspaceRoots(rootDir: string): readonly string[] {
  const roots = [realpathSync.native(rootDir)],
    authoredRoot = resolveHarnessLayout(rootDir).authoredRoot;
  if (existsSync(authoredRoot)) {
    const realAuthoredRoot = realpathSync.native(authoredRoot);
    if (!roots.includes(realAuthoredRoot)) roots.push(realAuthoredRoot);
  }
  return roots;
}
/** A path is a reviewer artifact only when it stays inside the workspace boundary. */
function insideWorkspace(rootDir: string, candidate: string): boolean {
  const root = canonicalizeExistingPrefix(rootDir),
    normalizedCandidate = canonicalizeExistingPrefix(candidate);
  const comparableRoot = process.platform === "win32" ? root.toLowerCase() : root,
    comparableCandidate = process.platform === "win32" ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  return comparableCandidate === comparableRoot || comparableCandidate.startsWith(`${comparableRoot}${path.sep}`);
}

/**
 * The physical packet/report pair a review action names through `--from-file`. A dispatched
 * reviewer writes the pair into its own checkout, so an absolute spelling is resolved there rather
 * than re-derived from the canonical authored root; a relative spelling keeps the canonical
 * contract for human and legacy callers. Null means the action names no pair for this dispatch.
 */
export function reviewerArtifactFiles(input: {
  readonly rootDir: string;
  readonly packagePath: string;
  readonly dispatchId: string;
  readonly fromFile: unknown;
}): {
  readonly packet: string;
  readonly report: string;
  readonly packetAbsolute: string;
  readonly reportAbsolute: string;
} | null {
  const packet = `${input.packagePath}/artifacts/reports/${input.dispatchId}.json`,
    report = `${input.packagePath}/artifacts/reports/${input.dispatchId}.md`,
    requested = typeof input.fromFile === "string" ? input.fromFile : "",
    authoredRoot = resolveHarnessLayout(input.rootDir).authoredRoot,
    packetAbsolute = path.isAbsolute(requested)
      ? path.resolve(requested)
      : path.join(authoredRoot, ...packet.split("/")),
    reportAbsolute = `${packetAbsolute.slice(0, -".json".length)}.md`,
    allowedRoots = [input.rootDir, authoredRoot, ...realWorkspaceRoots(input.rootDir)],
    named =
      requested.replace(/^harness\//u, "") === packet ||
      (path.isAbsolute(requested) &&
        insideAnyWorkspaceRoot(allowedRoots, packetAbsolute) &&
        packetAbsolute.replace(/\\/gu, "/").endsWith(`/${packet}`));
  return named ? { packet, report, packetAbsolute, reportAbsolute } : null;
}

export function reviewerArtifactsForReview(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  binding: RepoCellBinding,
  intent?: DocWriteIntent,
): {
  readonly changes: readonly DocEventChange[];
  readonly blobs: readonly {
    readonly sha256: string;
    readonly size: number;
    readonly mediaType: string;
    readonly body: string;
  }[];
} | null {
  const taskId = cell.requiredCellText(action.taskId, "taskId"),
    task = cell.projection.read(taskId),
    reviewId = cell.requiredCellText(action.reviewId, "reviewId"),
    reportPath = task.packagePath && reviewReportRelativePath(task.packagePath, reviewId),
    runtimeSessionId = runtimeSessionIdFromActor(binding.actor);
  const session = runtimeSessionId === null ? null : cell.projection.readRuntimeSession(runtimeSessionId),
    dispatch = session && cell.projection.readRuntimeDispatch(runtimeSessionId!, session.definitionSnapshotRef);
  if (intent) {
    if (runtimeSessionId !== null && (!dispatch || reviewId !== `review-${dispatch.payload.dispatchId}`))
      throw cell.cellCodedError("actor_unauthorized", "Review report must belong to the bound reviewer dispatch.");
    if (runtimeSessionId === null && binding.actor.executor !== null)
      throw cell.cellCodedError("actor_unauthorized", "Review report requires a human or bound reviewer runtime.");
    const packetPath = reportPath ? `${reportPath.slice(0, -".md".length)}.json` : null,
      carriedPaths = intent.changes.map((change) => change.path);
    if (
      reportPath === null ||
      intent.changes.length < 1 ||
      intent.changes.length > 2 ||
      new Set(carriedPaths).size !== intent.changes.length ||
      !carriedPaths.some((candidate) => candidate === reportPath) ||
      carriedPaths.some((candidate) => candidate !== reportPath && candidate !== packetPath)
    )
      throw cell.cellCodedError("review_report_invalid", `Review must carry only its declared report: ${reportPath}.`);
    const rows = intent.changes.map((change) => {
      const candidate = change.candidate,
        classification = classifyTextualArtifactPath(change.path);
      if (
        !candidate ||
        !classification ||
        change.policyId !== classification.policyId ||
        candidate.mediaType !== classification.mediaType
      )
        throw cell.cellCodedError("review_report_invalid", "Review report requires its declared textual policy.");
      if ((cell.projection.readDocument(change.path).document?.blobSha256 ?? null) !== change.baseBlobSha256)
        throw cell.cellCodedError("base_blob_changed", "Review report base has changed at the center.");
      const bytes = claimBytes(cell.rootDir, candidate.ref);
      if (!bytes || bytes.byteLength !== candidate.size)
        throw cell.cellCodedError("content_claim_mismatch", "Review report bytes do not match the carried claim.");
      let body: string;
      try {
        body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw cell.cellCodedError("review_report_invalid", "Review report must be UTF-8 text.");
      }
      if (sha256Text(body) !== candidate.sha256)
        throw cell.cellCodedError("content_claim_mismatch", "Review report digest does not match the carried claim.");
      return {
        change: {
          ...change,
          candidate: { sha256: candidate.sha256, size: candidate.size, mediaType: candidate.mediaType },
          regionProofs: [],
        },
        blob: { sha256: candidate.sha256, size: candidate.size, mediaType: candidate.mediaType, body },
      };
    });
    return { changes: rows.map(({ change }) => change), blobs: rows.map(({ blob }) => blob) };
  }
  if (runtimeSessionId === null) return null;
  if (!dispatch) return null;
  const dispatchId = dispatch.payload.dispatchId;
  if (!task.packagePath) return null;
  const files = reviewerArtifactFiles({
    rootDir: cell.rootDir,
    packagePath: task.packagePath,
    dispatchId,
    fromFile: action.fromFile,
  });
  if (action.reviewId !== `review-${dispatchId}` || files === null) return null;
  const { packet, report, packetAbsolute, reportAbsolute } = files;
  for (const [candidate, absolute] of [
    [packet, packetAbsolute],
    [report, reportAbsolute],
  ] as const) {
    const entry = lstatSync(absolute, { throwIfNoEntry: false });
    if (!entry)
      throw cell.cellCodedError(
        "invalid_command",
        `Reviewer dispatch ${dispatchId} must write both declared artifacts before recording its review: ` +
          `${packet}, ${report}.`,
      );
    if (!entry.isFile() || entry.isSymbolicLink())
      throw cell.cellCodedError(
        "invalid_command",
        `Reviewer artifact ${candidate} must be a regular file, not a symbolic link.`,
      );
  }
  const allowedRealRoots = realWorkspaceRoots(cell.rootDir);
  const readReviewArtifact = (absolute: string): string => {
    const real = realpathSync.native(absolute);
    if (!insideAnyWorkspaceRoot(allowedRealRoots, real))
      throw cell.cellCodedError("invalid_command", "Reviewer artifact must stay inside the reviewer workspace.");
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(real));
  };
  const rows = [packet, report].map((candidate, index) => {
    const classification = classifyTextualArtifactPath(candidate);
    if (!classification)
      throw cell.cellCodedError("invalid_command", `Reviewer artifact is not textual: ${candidate}.`);
    const body = readReviewArtifact(index === 0 ? packetAbsolute : reportAbsolute),
      sha256 = sha256Text(body),
      size = Buffer.byteLength(body) as DocEventChange["candidate"]["size"];
    return {
      change: {
        path: documentPath(candidate),
        baseBlobSha256: cell.projection.readDocument(candidate).document?.blobSha256 ?? null,
        candidate: { sha256, size, mediaType: classification.mediaType },
        policyId: classification.policyId,
        regionProofs: [],
      } satisfies DocEventChange,
      blob: { sha256, size, mediaType: classification.mediaType, body },
    };
  });
  return { changes: rows.map(({ change }) => change), blobs: rows.map(({ blob }) => blob) };
}

/** Builds the same two-document Review publication as reviewerArtifactsForReview, using bytes
 * carried from a reviewer worktree that has not yet reached the canonical authored root. The
 * action and binding remain authoritative; carried bytes only replace the physical file read. */
export function reviewerArtifactsFromCarriedReview(
  cell: RepoCellOperationalContext,
  action: RepoTaskAction,
  carried: {
    readonly packet: { readonly path: string; readonly body: string };
    readonly report: { readonly path: string; readonly body: string };
  },
): NonNullable<ReturnType<typeof reviewerArtifactsForReview>> {
  const taskId = cell.requiredCellText(action.taskId, "taskId"),
    task = cell.projection.read(taskId),
    reviewId = cell.requiredCellText(action.reviewId, "reviewId"),
    packagePath = task.packagePath,
    expectedPacket = packagePath ? `${packagePath}/artifacts/reports/${reviewId.slice("review-".length)}.json` : null,
    expectedReport = packagePath ? reviewReportRelativePath(packagePath, reviewId) : null;
  if (expectedPacket === null || expectedReport === null)
    throw cell.cellCodedError("review_report_missing", `Review ${reviewId} has no resolvable task package.`);
  if (carried.packet.path !== expectedPacket || carried.report.path !== expectedReport)
    throw cell.cellCodedError(
      "review_report_invalid",
      `Reviewer artifacts must be ${expectedPacket} and ${expectedReport}.`,
    );
  const report = assertPhysicalReviewReport({
      rootDir: cell.rootDir,
      packagePath,
      reviewId,
      subject: `Task ${taskId}`,
      retry: `ha task review-execution ${taskId} --review-id ${reviewId}`,
      carriedReport: carried.report,
    }),
    packetClassification = classifyTextualArtifactPath(carried.packet.path);
  if (!packetClassification)
    throw cell.cellCodedError("review_report_invalid", `Reviewer packet is not textual: ${carried.packet.path}.`);
  if (!carried.packet.body.trim())
    throw cell.cellCodedError("review_report_invalid", `Reviewer packet ${carried.packet.path} is empty.`);
  const packetSha256 = sha256Text(carried.packet.body),
    packetSize = Buffer.byteLength(carried.packet.body) as DocEventChange["candidate"]["size"],
    reportClassification = classifyTextualArtifactPath(report.path);
  if (!reportClassification)
    throw cell.cellCodedError("review_report_invalid", `Reviewer report is not textual: ${report.path}.`);
  const rows = [
    {
      path: documentPath(carried.packet.path),
      baseBlobSha256: cell.projection.readDocument(carried.packet.path).document?.blobSha256 ?? null,
      candidate: { sha256: packetSha256, size: packetSize, mediaType: packetClassification.mediaType },
      policyId: packetClassification.policyId,
      regionProofs: [],
      body: carried.packet.body,
    },
    {
      path: documentPath(report.path),
      baseBlobSha256: cell.projection.readDocument(report.path).document?.blobSha256 ?? null,
      candidate: { sha256: report.sha256, size: report.size, mediaType: reportClassification.mediaType },
      policyId: reportClassification.policyId,
      regionProofs: [],
      body: report.body,
    },
  ];
  return {
    changes: rows.map(({ body: _body, ...change }) => change satisfies DocEventChange),
    blobs: rows.map(({ body, candidate }) => ({
      sha256: candidate.sha256,
      size: candidate.size,
      mediaType: candidate.mediaType,
      body,
    })),
  };
}

export function decisionReviewerArtifact(input: {
  readonly rootDir: string;
  readonly projection: RepoCellOperationalContext["projection"];
  readonly action: RepoTaskAction;
  readonly binding: RepoCellBinding;
}): {
  readonly changes: readonly DocEventChange[];
  readonly blobs: readonly {
    readonly sha256: string;
    readonly size: number;
    readonly mediaType: string;
    readonly body: string;
  }[];
} | null {
  const decisionId = String(input.action.decisionId ?? ""),
    reviewId = String(input.action.reviewId ?? ""),
    digest = String(input.action.reviewContentDigest ?? ""),
    reportRef = typeof input.action.reportRef === "string" ? input.action.reportRef.replace(/^harness\//u, "") : null,
    runtimeSessionId = runtimeSessionIdFromActor(input.binding.actor);
  if (runtimeSessionId === null) {
    if (input.binding.actor.executor !== null)
      throw cellCodedError(
        "actor_unauthorized",
        "Decision reviews require a bound reviewer dispatch or a direct human actor.",
      );
    const packagePath = `decisions/decision-${decisionId}`,
      expected = reviewReportRelativePath(packagePath, reviewId);
    if (expected === null || reportRef !== expected)
      throw cellCodedError("review_report_invalid", `Decision review reportRef must be ${expected ?? "<invalid>"}.`);
    if (Array.isArray(input.action.docChanges))
      return carriedDecisionReviewerArtifact({
        rootDir: input.rootDir,
        projection: input.projection,
        packagePath,
        decisionId,
        reviewId,
        expected,
        rawChanges: input.action.docChanges,
      });
    const artifact = assertPhysicalReviewReport({
      rootDir: input.rootDir,
      packagePath,
      reviewId,
      subject: `Decision ${decisionId}`,
      retry: `ha decision review ${decisionId} --review-id ${reviewId}`,
      projection: input.projection,
    });
    const { path: artifactPath, ...blob } = artifact;
    return {
      changes: [
        {
          path: documentPath(artifactPath),
          baseBlobSha256: input.projection.readDocument(artifactPath).document?.blobSha256 ?? null,
          candidate: { sha256: artifact.sha256, size: artifact.size, mediaType: artifact.mediaType },
          policyId: classifyTextualArtifactPath(artifactPath)!.policyId,
          regionProofs: [],
        },
      ],
      blobs: [blob],
    };
  }
  const session = input.projection.readRuntimeSession(runtimeSessionId),
    dispatch = session && input.projection.readRuntimeDispatch(runtimeSessionId, session.definitionSnapshotRef),
    dispatchId = dispatch?.payload.dispatchId ?? "",
    target =
      dispatch?.payload.reviewTarget ??
      (dispatchId ? readDispatchStream(input.rootDir, dispatchId)?.header.reviewTarget : undefined);
  if (
    target?.kind !== "decision" ||
    target.decisionId !== decisionId ||
    target.digest !== digest ||
    reviewId !== `review-${dispatchId}`
  )
    throw cellCodedError(
      "actor_unauthorized",
      "Decision review does not match the dispatch's persisted review target.",
    );
  const packagePath = `decisions/decision-${decisionId}`,
    authoredRoot = resolveHarnessLayout(input.rootDir).authoredRoot,
    expected = reviewReportRelativePath(packagePath, reviewId),
    packetRef = `${packagePath}/artifacts/reports/${dispatchId}.json`,
    requestedPacket =
      typeof input.action.fromFile === "string" ? input.action.fromFile.replace(/^harness\//u, "") : null;
  if (expected === null || reportRef !== expected)
    throw cellCodedError("review_report_invalid", `Decision review reportRef must be ${expected ?? "<invalid>"}.`);
  if (Array.isArray(input.action.docChanges))
    return carriedDecisionReviewerArtifact({
      rootDir: input.rootDir,
      projection: input.projection,
      packagePath,
      decisionId,
      reviewId,
      expected,
      rawChanges: input.action.docChanges,
    });
  const artifact = assertPhysicalReviewReport({
      rootDir: input.rootDir,
      packagePath,
      reviewId,
      subject: `Decision ${decisionId}`,
      retry: `ha decision review ${decisionId} --review-id ${reviewId}`,
      projection: input.projection,
    }),
    reportClassification = classifyTextualArtifactPath(artifact.path);
  if (!reportClassification)
    throw cellCodedError("review_report_invalid", `Decision review report is not textual: ${artifact.path}.`);
  const { path: artifactPath, ...reportBlob } = artifact,
    // A reviewer that registered through the dispatch-assigned packet path published that packet
    // with the review; one that used inline JSON authored no packet file, so nothing is carried.
    packet = requestedPacket === packetRef ? readDecisionReviewPacket(authoredRoot, packetRef, input.projection) : null,
    packetClassification = packet === null ? null : classifyTextualArtifactPath(packetRef);
  if (packet !== null && !packetClassification)
    throw cellCodedError("review_report_invalid", `Decision review packet is not textual: ${packetRef}.`);
  const packetChange =
    packet === null || packetClassification === null
      ? null
      : ({
          path: packet.path,
          baseBlobSha256: input.projection.readDocument(packetRef).document?.blobSha256 ?? null,
          candidate: {
            sha256: sha256Text(packet.body),
            size: Buffer.byteLength(packet.body) as DocEventChange["candidate"]["size"],
            mediaType: packetClassification.mediaType,
          },
          policyId: packetClassification.policyId,
          regionProofs: [],
        } satisfies DocEventChange);
  return {
    changes: [
      {
        path: documentPath(artifactPath),
        baseBlobSha256: input.projection.readDocument(artifactPath).document?.blobSha256 ?? null,
        candidate: { sha256: artifact.sha256, size: artifact.size, mediaType: reportClassification.mediaType },
        policyId: reportClassification.policyId,
        regionProofs: [],
      },
      ...(packetChange === null ? [] : [packetChange]),
    ],
    blobs: [
      reportBlob,
      ...(packetChange === null
        ? []
        : [
            {
              sha256: packetChange.candidate.sha256,
              size: packetChange.candidate.size,
              mediaType: packetChange.candidate.mediaType,
              body: packet!.body,
            },
          ]),
    ],
  };
}

export function attachDecisionReviewerArtifact(
  bundle: ReturnType<typeof compileDecisionWrite>,
  input: Parameters<typeof decisionReviewerArtifact>[0],
): ReturnType<typeof compileDecisionWrite> {
  const artifact = decisionReviewerArtifact(input);
  if (!artifact || bundle.event.type !== "decision_review_recorded") return bundle;
  const event = {
    ...bundle.event,
    payload: { ...bundle.event.payload, carriedDocumentClaims: artifact.changes },
  };
  return {
    ...bundle,
    event,
    plan: decisionWritePlan(event),
    blobs: [...bundle.blobs, ...artifact.blobs],
  };
}

function readDecisionReviewPacket(
  authoredRoot: string,
  packetRef: string,
  projection: Pick<TaskProjectionQueries, "readDocument">,
): { readonly path: ReturnType<typeof documentPath>; readonly body: string } {
  const absolute = path.join(authoredRoot, ...packetRef.split("/")),
    entry = lstatSync(absolute, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isFile() || entry.isSymbolicLink())
      throw cellCodedError(
        "review_report_invalid",
        `Decision review packet harness/${packetRef} must be a regular file, not a symbolic link.`,
      );
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(readAuthoredDocumentBytes(authoredRoot, packetRef));
    } catch {
      throw cellCodedError(
        "review_report_invalid",
        `Decision review packet harness/${packetRef} is not readable UTF-8 text.`,
      );
    }
    if (!body.trim())
      throw cellCodedError("review_report_invalid", `Decision review packet harness/${packetRef} is empty.`);
    return { path: documentPath(packetRef), body };
  }
  const read = projection.readDocument(packetRef),
    document =
      read.status === "ready" && read.watermark >= read.sourceRevision && read.document !== null ? read.document : null;
  if (document === null)
    throw cellCodedError(
      "review_report_missing",
      `Decision review packet harness/${packetRef} is missing on disk and in the canonical ledger.`,
    );
  if (!document.body.trim())
    throw cellCodedError("review_report_invalid", `Decision review packet harness/${packetRef} is empty.`);
  if (sha256Text(document.body) !== document.blobSha256)
    throw cellCodedError("review_report_invalid", `Decision review packet harness/${packetRef} digest mismatch.`);
  return { path: documentPath(packetRef), body: document.body };
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function carriedDecisionReviewerArtifact(input: {
  readonly rootDir: string;
  readonly projection: RepoCellOperationalContext["projection"];
  readonly packagePath: string;
  readonly decisionId: string;
  readonly reviewId: string;
  readonly expected: string;
  readonly rawChanges: readonly unknown[];
}): NonNullable<ReturnType<typeof decisionReviewerArtifact>> {
  const packetPath = `${input.expected.slice(0, -".md".length)}.json`,
    changes = input.rawChanges.map((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw cellCodedError("review_report_invalid", "Carried decision review change must be an object.");
      const row = raw as {
          readonly path?: unknown;
          readonly baseBlobSha256?: unknown;
          readonly policyId?: unknown;
          readonly candidate?: unknown;
        },
        candidate =
          row.candidate && typeof row.candidate === "object" && !Array.isArray(row.candidate)
            ? (row.candidate as {
                readonly ref?: unknown;
                readonly sha256?: unknown;
                readonly size?: unknown;
                readonly mediaType?: unknown;
              })
            : null;
      if (!isText(row.path) || (row.baseBlobSha256 !== null && !isText(row.baseBlobSha256)) || !isText(row.policyId))
        throw cellCodedError("review_report_invalid", "Carried decision review document claim is malformed.");
      if (
        !candidate ||
        !isText(candidate.ref) ||
        !candidate.ref.startsWith("doc-sync-claims/") ||
        !isText(candidate.sha256) ||
        typeof candidate.size !== "number" ||
        !Number.isSafeInteger(candidate.size) ||
        candidate.size < 0 ||
        !isText(candidate.mediaType)
      )
        throw cellCodedError("review_report_invalid", "Carried decision review document claim is malformed.");
      return {
        path: documentPath(row.path),
        baseBlobSha256: row.baseBlobSha256,
        policyId: row.policyId,
        candidate: {
          ref: candidate.ref as DocClaimRef,
          sha256: candidate.sha256,
          size: candidate.size as DocEventChange["candidate"]["size"],
          mediaType: candidate.mediaType,
        },
      };
    }),
    carriedPaths = changes.map((change) => change.path);
  if (
    changes.length < 1 ||
    changes.length > 2 ||
    new Set(carriedPaths).size !== changes.length ||
    !carriedPaths.includes(documentPath(input.expected)) ||
    carriedPaths.some((candidate) => candidate !== input.expected && candidate !== packetPath)
  )
    throw cellCodedError(
      "review_report_invalid",
      `Decision review must carry only its declared report: ${input.expected}.`,
    );
  const rows = changes.map((change) => {
    const classification = classifyTextualArtifactPath(change.path);
    if (
      !classification ||
      change.policyId !== classification.policyId ||
      change.candidate.mediaType !== classification.mediaType
    )
      throw cellCodedError("review_report_invalid", "Decision review artifact requires its declared textual policy.");
    if ((input.projection.readDocument(change.path).document?.blobSha256 ?? null) !== change.baseBlobSha256)
      throw cellCodedError("base_blob_changed", "Decision review artifact base has changed at the center.");
    const bytes = claimBytes(input.rootDir, change.candidate.ref);
    if (!bytes || bytes.byteLength !== change.candidate.size)
      throw cellCodedError("content_claim_mismatch", "Decision review bytes do not match the carried claim.");
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw cellCodedError("review_report_invalid", `Decision review artifact ${change.path} must be UTF-8 text.`);
    }
    if (sha256Text(body) !== change.candidate.sha256)
      throw cellCodedError("content_claim_mismatch", "Decision review digest does not match the carried claim.");
    if (change.path === input.expected) {
      assertPhysicalReviewReport({
        rootDir: input.rootDir,
        packagePath: input.packagePath,
        reviewId: input.reviewId,
        subject: `Decision ${input.decisionId}`,
        retry: `ha decision review ${input.decisionId} --review-id ${input.reviewId}`,
        carriedReport: { path: input.expected, body },
      });
    } else if (!body.trim()) {
      throw cellCodedError("review_report_invalid", `Decision review packet ${change.path} is empty.`);
    }
    return {
      change: {
        path: change.path,
        baseBlobSha256: change.baseBlobSha256,
        candidate: {
          sha256: change.candidate.sha256,
          size: change.candidate.size,
          mediaType: classification.mediaType,
        },
        policyId: classification.policyId,
        regionProofs: [],
      } satisfies DocEventChange,
      blob: {
        sha256: change.candidate.sha256,
        size: change.candidate.size,
        mediaType: classification.mediaType,
        body,
      },
    };
  });
  return {
    changes: rows.map(({ change }) => change),
    blobs: rows.map(({ blob }) => blob),
  };
}
