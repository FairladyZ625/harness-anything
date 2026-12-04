import { isNativeExecution, type TaskProjection } from "@harness-anything/kernel";
import type { SubmissionArtifactCell } from "../commands/command-ports.ts";
import { readSubmissionArtifact } from "../commands/submission-artifacts.ts";

/** Wire schema for one task's frozen submission artifacts. CLI and GUI render this object; they do not read a second copy. */
export const TASK_SUBMISSION_ARTIFACTS_SCHEMA = "task-submission-artifacts/v1" as const;

export interface TaskSubmissionArtifactRead {
  /** Package-relative path (`artifacts/…`), the same spelling the task file tree uses. */
  readonly path: string;
  /** Ledger path stored on the submission anchor. */
  readonly ledgerPath: string;
  readonly revision: number;
  readonly blobSha256: string;
  readonly size: number;
  readonly encoding: "utf8" | "base64";
  readonly body: string;
}

export interface TaskSubmissionArtifactsRead {
  readonly ok: true;
  readonly schema: typeof TASK_SUBMISSION_ARTIFACTS_SCHEMA;
  readonly taskId: string;
  readonly packagePath: string;
  readonly packageDisposition: string;
  readonly executionId: string;
  readonly artifacts: readonly TaskSubmissionArtifactRead[];
}

export interface SubmissionArtifactReadPort {
  readonly projection: Pick<TaskProjection, "read">;
  readonly store: SubmissionArtifactCell["store"];
  readonly cellCodedError: SubmissionArtifactCell["cellCodedError"];
}

/**
 * Read the delivery cut's accepted artifact bytes from the ledger content store.
 * Archive dematerializes the working copy; the submission anchor still names the blob.
 */
export function readTaskSubmissionArtifacts(
  port: SubmissionArtifactReadPort,
  payload: { readonly taskId: string; readonly path?: string },
): TaskSubmissionArtifactsRead {
  const read = port.projection.read(payload.taskId);
  if (read.watermark < read.sourceRevision)
    throw port.cellCodedError(
      "projection_pending",
      `Task ${payload.taskId} package projection for submission artifacts is behind the canonical event stream.`,
    );
  const task = read.snapshot.task;
  if (task === null || !read.packagePath)
    throw port.cellCodedError("task_not_found", `Task ${payload.taskId} does not exist.`);
  const packagePath = read.packagePath;
  const requested = payload.path?.trim();
  const executions = read.snapshot.executions
    .filter(isNativeExecution)
    .flatMap((execution) => {
      const artifacts = execution.submission?.artifacts ?? [];
      return artifacts.length > 0 ? [{ execution, artifacts }] : [];
    })
    .sort((left, right) => right.execution.iteration - left.execution.iteration);
  if (executions.length === 0)
    throw port.cellCodedError(
      "submission_artifacts_absent",
      `Task ${payload.taskId} has no submitted artifacts. Submit the delivery with ha task submit ${payload.taskId} before reading it.`,
    );
  const selected = requested
    ? executions.find((candidate) =>
        candidate.artifacts.some((anchor) => artifactPathMatches(packagePath, anchor.path, requested)),
      )
    : executions[0];
  if (!selected)
    throw port.cellCodedError(
      "artifact_not_found",
      `Task ${payload.taskId} submission has no artifact ${requested ?? ""}. Run ha task artifact read ${payload.taskId} to list the frozen delivery.`,
    );
  const anchors = requested
    ? selected.artifacts.filter((anchor) => artifactPathMatches(packagePath, anchor.path, requested))
    : selected.artifacts;
  const cell: SubmissionArtifactCell = { store: port.store, cellCodedError: port.cellCodedError };
  return {
    ok: true,
    schema: TASK_SUBMISSION_ARTIFACTS_SCHEMA,
    taskId: payload.taskId,
    packagePath,
    packageDisposition: task.packageDisposition ?? "active",
    executionId: selected.execution.executionId,
    artifacts: anchors.map((anchor) => {
      const resolved = readSubmissionArtifact(cell, packagePath, anchor.path, anchor.revision, anchor.blobSha256);
      const relative = relativeArtifactPath(port, packagePath, resolved.anchor.path);
      const size =
        resolved.encoding === "utf8"
          ? Buffer.byteLength(resolved.body, "utf8")
          : Buffer.from(resolved.body, "base64").byteLength;
      return {
        path: relative,
        ledgerPath: resolved.anchor.path,
        revision: resolved.anchor.revision,
        blobSha256: resolved.anchor.blobSha256,
        size,
        encoding: resolved.encoding,
        body: resolved.body,
      };
    }),
  };
}

function artifactPathMatches(packagePath: string, anchorPath: string, requested: string): boolean {
  const relative = packageRelativeArtifact(packagePath, anchorPath);
  const requestedKey = normalizeArtifactKey(requested);
  return (
    requestedKey === relative ||
    requestedKey === normalizeArtifactKey(anchorPath) ||
    requestedKey === `${normalizeArtifactKey(packagePath)}/${relative}`
  );
}

function relativeArtifactPath(port: SubmissionArtifactReadPort, packagePath: string, anchorPath: string): string {
  const relative = packageRelativeArtifact(packagePath, anchorPath);
  if (relative === null)
    throw port.cellCodedError(
      "invalid_submission",
      `Artifact ${anchorPath} is outside ${packagePath}/artifacts. Sync deliverables with ha doc sync --submit --task before submitting.`,
    );
  return relative;
}

function packageRelativeArtifact(packagePath: string, anchorPath: string): string | null {
  const packageKey = normalizeArtifactKey(packagePath);
  const key = normalizeArtifactKey(anchorPath);
  const relative = key.startsWith(`${packageKey}/`) ? key.slice(packageKey.length + 1) : key;
  if (!relative.startsWith("artifacts/") || relative.split("/").includes("..")) return null;
  return relative;
}

function normalizeArtifactKey(value: string): string {
  return value.replace(/^harness\//u, "").replaceAll("\\", "/");
}
