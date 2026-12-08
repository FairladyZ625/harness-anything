import { statSync } from "node:fs";
import path from "node:path";
import { resolveHarnessLayout, type CanonicalEventStore } from "@harness-anything/kernel";
import { cellCodedError } from "./repo-cell-errors.ts";
import type { RepoCellActionContext, RepoCellOperationalContext } from "./repo-cell-types.ts";
import { formatShellCommand } from "./shell-command-text.ts";
import { presetSnapshotReader, taskWorktreeBinding } from "./task-worktree.ts";

/** True when this daemon node intentionally leaves the authored tree unmaterialized on disk. */
export function isAuthoredTreeUnmaterialized(
  cell?: {
    readonly input?: Partial<
      Pick<RepoCellActionContext["input"], "nodeTaskMaterializationPolicy" | "authoredTreeMaterialized">
    >;
  } | null,
): boolean {
  return cell?.input?.nodeTaskMaterializationPolicy === "none" || cell?.input?.authoredTreeMaterialized === false;
}

/** The background request completes after an attempt. Disk readers need a covered revision. */
export function settleAuthoredMaterialization(
  store: Pick<CanonicalEventStore, "materializationHealth" | "settlePendingMaterialization">,
  operation: string,
): Promise<void> | null {
  const before = store.materializationHealth();
  if (before.state === "ok" && before.pendingWalEvents === 0) return null;
  const target = before.lastCheckpointRevision + before.pendingWalEvents;
  return Promise.resolve(store.settlePendingMaterialization?.(operation)).then(() => {
    const after = store.materializationHealth();
    if (after.state === "failed" || after.lastCheckpointRevision < target)
      throw cellCodedError(
        "materialization_failed",
        `Cannot ${operation}: the authored worktree has not settled revision ${target} (checkpoint ${after.lastCheckpointRevision}). Retry after Git publication recovers.`,
      );
  });
}

/** Recheck the actual directory and its document revision at use, including changes since preparation. */
export function requireMaterializedDirectory(
  cell: Pick<RepoCellOperationalContext, "rootDir" | "store">,
  documentPath: string,
  revision: number,
): string {
  const directory = path.dirname(documentPath),
    absolute = path.join(resolveHarnessLayout(cell.rootDir).authoredRoot, directory),
    workspaceDirectory = path.relative(cell.rootDir, absolute).split(path.sep).join("/"),
    worktree = cell.store.followerStatus().worktree,
    within = (target: string, parent: string) => target === parent || target.startsWith(`${parent}/`),
    conflicts = (worktree.conflicts ?? [])
      .filter((target) => within(target, directory) || within(target, workspaceDirectory))
      .map((target) => (within(target, directory) ? workspaceDirectory + target.slice(directory.length) : target));
  if (conflicts.length > 0) {
    const command = formatShellCommand("ha", [
      "doc",
      "materialize",
      ...conflicts.flatMap((target) => ["--path", target]),
    ]);
    throw cellCodedError(
      "materialization_failed",
      `Authored directory ${workspaceDirectory} has local materialization conflicts at ${conflicts.join(", ")}. To restore the canonical files, run ${command}`,
    );
  }
  if ((worktree.cut?.revision ?? 0) < revision)
    throw cellCodedError(
      "materialization_failed",
      `Authored directory ${workspaceDirectory} is at worktree cut revision ${worktree.cut?.revision ?? 0}, behind required revision ${revision}.`,
    );
  if (!statSync(absolute, { throwIfNoEntry: false })?.isDirectory())
    throw cellCodedError(
      "materialization_failed",
      `Authored directory ${workspaceDirectory} is missing at worktree cut revision ${worktree.cut?.revision ?? 0}.`,
    );
  return workspaceDirectory;
}

export function requireTaskPackageMaterialization(
  cell: Pick<RepoCellOperationalContext, "rootDir" | "store" | "projection">,
  taskId: string,
): void {
  const { packagePath, snapshot } = cell.projection.read(taskId);
  if (!packagePath || !snapshot.task || taskWorktreeBinding(snapshot.task, presetSnapshotReader(cell.projection)))
    return;
  const plan = `${packagePath}/task_plan.md`,
    revision = cell.projection.readDocumentMetadata(plan).document?.workspaceRevision ?? snapshot.revision;
  requireMaterializedDirectory(cell, plan, revision);
}
