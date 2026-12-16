import type { TaskProjection } from "@harness-anything/kernel";
import {
  currentWorkerEscalations,
  type WorkerEscalationContext,
} from "@harness-anything/kernel/internal/domain/worker-escalation-context.ts";
import { readFrontmatter, readScalar } from "@harness-anything/kernel";
import { requireSameProjectionCut, type ProjectionCut } from "./projection-cut.ts";
import { decodeEvidencePayload } from "./evidence-payload.ts";

type EscalationProjection = Pick<
  TaskProjection,
  | "readTaskIndex"
  | "readDocuments"
  | "readDocument"
  | "readDocumentBatch"
  | "readEventWitness"
  | "readEventWitnessBatch"
>;

/** Decode the existing immutable resolution format; original questions live beside it. */
export function readEscalationResolution(body: string, dispatchId: string, taskId: string) {
  const value = decodeEvidencePayload(body);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return row.schema === "worker-escalation-resolution/v1" &&
    row.dispatchId === dispatchId &&
    row.taskId === taskId &&
    typeof row.answer === "string" &&
    row.answer.trim() !== "" &&
    typeof row.answeredAt === "string" &&
    Number.isFinite(Date.parse(row.answeredAt))
    ? { answer: row.answer, answeredAt: row.answeredAt }
    : null;
}

/** One task-scoped indexed listing; no package filesystem, global event scan, or persisted copy.
 * Original records remain the truth. The document's event witness supplies the resolving actor. */
export function readTaskEscalations(
  projection: EscalationProjection,
  taskId: string,
  packagePath = projection.readTaskIndex({ taskIds: [taskId] }).rows.find((row) => row.taskId === taskId)?.packagePath,
  cut?: ProjectionCut,
): readonly WorkerEscalationContext[] {
  if (!packagePath) return [];
  const documents = projection.readDocuments(`${packagePath}/artifacts/rulings/`),
    records: WorkerEscalationContext[] = [];
  const rulings = documents.documents.flatMap(({ path }) => {
    const dispatchId = /\/(dispatch_[a-f0-9]{24})\.resolution\.md$/u.exec(path)?.[1];
    return dispatchId ? [{ dispatchId, path, questionPath: `${packagePath}/artifacts/rulings/${dispatchId}.md` }] : [];
  });
  function load(paths: string[]) {
    const reads = paths.length
      ? (projection.readDocumentBatch?.(paths) ?? paths.map((path) => projection.readDocument(path)))
      : [];
    requireSameProjectionCut("Task escalation context", [cut ?? documents, documents, ...reads]);
    return new Map(paths.map((path, i) => [path, reads[i]!.document]));
  }
  const bodies = load(rulings.flatMap(({ path, questionPath }) => [path, questionPath]));
  const pending = rulings.flatMap(({ dispatchId, path, questionPath }) => {
    const resolution = bodies.get(path),
      parsed = readEscalationResolution(resolution?.body ?? "", dispatchId, taskId);
    if (!resolution || !parsed) return [];
    const request = bodies.get(questionPath);
    const value = decodeEvidencePayload(request?.body ?? ""),
      row =
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : null,
      frontmatter = row === null ? readFrontmatter(request?.body ?? "") : null;
    const question: unknown =
      row?.schema === "worker-escalation/v1" && row.taskId === taskId && row.dispatchId === dispatchId
        ? row.question
        : frontmatter && readScalar(frontmatter, "ruling") === "awaiting"
          ? readScalar(frontmatter, "question")
          : null;
    const archivePath =
      typeof question === "string" && question.trim() ? null : `${packagePath}/artifacts/dispatches/${dispatchId}.json`;
    return [
      {
        dispatchId,
        questionPath,
        question,
        archivePath,
        parsed,
        resolutionPath: path,
        revision: resolution.workspaceRevision,
      },
    ];
  });
  // The immutable archive preserves the question if the working request was cleared.
  const archives = load(pending.flatMap(({ archivePath }) => (archivePath ? [archivePath] : [])));
  for (const item of pending) {
    const { dispatchId, archivePath, parsed, revision, resolutionPath } = item;
    let { question, questionPath } = item;
    if (archivePath) {
      const archive = decodeEvidencePayload(archives.get(archivePath)?.body ?? "") as
        | Record<string, unknown>
        | undefined;
      if (
        archive?.schema === "runtime-dispatch/v1" &&
        archive.taskId === taskId &&
        archive.dispatchId === dispatchId &&
        archive.classification === "awaiting_ruling"
      ) {
        question = archive.reason;
        questionPath = archivePath;
      }
    }
    if (typeof question !== "string" || question.trim() === "") continue;
    records.push({
      dispatchId,
      question: question.trim(),
      ...parsed,
      actor: null,
      revision,
      questionPath,
      resolutionPath,
    });
  }
  const current = currentWorkerEscalations(records);
  if (!current.length) return [];
  const revisions = current.map((record) => record.revision),
    witnesses =
      projection.readEventWitnessBatch?.(revisions) ??
      revisions.map((revision) => projection.readEventWitness(revision));
  return current.map((record, i) => ({ ...record, actor: witnesses[i]?.actor ?? null }));
}

/** The same human-readable context for mission assembly and the CLI read set. */
export function renderTaskEscalations(records: readonly WorkerEscalationContext[]): string | null {
  return (
    records
      .map((record) =>
        [
          `Owner answer to worker escalation ${record.dispatchId}: ${record.answer}`,
          `Question: ${record.question}`,
          `Answered by: ${record.actor?.principal.personId ?? "unknown"}${record.actor?.executor ? ` (${record.actor.executor.kind}:${record.actor.executor.id})` : ""}`,
          `Answered at: ${record.answeredAt}`,
          `Sources: ${record.questionPath}; ${record.resolutionPath}`,
        ].join("\n"),
      )
      .join("\n\n") || null
  );
}
