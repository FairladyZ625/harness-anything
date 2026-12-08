import { statSync } from "node:fs";
import path from "node:path";
import { resolveHarnessLayout, type CanonicalEventStore } from "@harness-anything/kernel";
import { cellCodedError } from "./repo-cell-errors.ts";
import type { RepoCellActionContext, RepoCellOperationalContext } from "./repo-cell-types.ts";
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
  store: Pick<CanonicalEventStore, "materializationHealth" | "settlePendingMaterialization" | "followerStatus">,
  operation: string,
): Promise<void> | null {
  const before = store.materializationHealth(),
    worktree = store.followerStatus().worktree;
  if (before.state === "ok" && before.pendingWalEvents === 0 && worktree.status === "verified") return null;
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
    conflicts =
      worktree.conflicts?.filter((target) => within(target, directory) || within(target, workspaceDirectory)) ?? [],
    workspacePath = (target: string) =>
      within(target, directory) ? `${workspaceDirectory}${target.slice(directory.length)}` : target,
    shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`,
    materializeCommand = (paths: readonly string[]) =>
      `ha doc materialize${paths.map((target) => ` --path ${shellQuote(workspacePath(target))}`).join("")}`,
    conflictCommand = materializeCommand(conflicts),
    directoryCommand = materializeCommand([documentPath]);
  if (conflicts.length > 0)
    throw cellCodedError(
      "materialization_failed",
      `Authored directory ${workspaceDirectory} has local materialization conflict${conflicts.length === 1 ? "" : "s"} at ${conflicts.map(workspacePath).join(", ")}. Restore the canonical document${conflicts.length === 1 ? "" : "s"} with ${conflictCommand}.`,
    );
  if ((worktree.cut?.revision ?? 0) < revision)
    throw cellCodedError(
      "materialization_failed",
      `Authored directory ${workspaceDirectory} is at worktree cut revision ${worktree.cut?.revision ?? 0}, behind required revision ${revision}. Restore the task document with ${directoryCommand}.`,
    );
  if (!statSync(absolute, { throwIfNoEntry: false })?.isDirectory())
    throw cellCodedError(
      "materialization_failed",
      `Authored directory ${workspaceDirectory} is missing at worktree cut revision ${worktree.cut?.revision ?? 0}. Restore the task document with ${directoryCommand}.`,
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
