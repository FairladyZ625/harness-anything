import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";

/** Removes one checkout's dependency tree without descending through a Windows junction or symlink. */
export function removeWorktreeNodeModules(worktreeDir: string): void {
  const modules = path.join(worktreeDir, "node_modules");
  removeNodeModulesEntry(modules);
  if (lstatSync(modules, { throwIfNoEntry: false }) !== undefined)
    throw new Error(`Worktree node_modules still exists after cleanup: ${modules}`);
}

/** The sole boundary for removing a Git worktree: node_modules must be gone before Git sees the checkout. */
export function removeWorktreeAfterNodeModulesCleanup<T>(worktreeDir: string, remove: () => T): T {
  removeWorktreeNodeModules(worktreeDir);
  return remove();
}

function removeNodeModulesEntry(entryPath: string): void {
  const entry = lstatSync(entryPath, { throwIfNoEntry: false });
  if (entry === undefined) return;
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    /* @gate-identity non-state/environment-io.c7a30e8f52d14963 */ unlinkSync(entryPath);
    return;
  }
  for (const child of readdirSync(entryPath)) removeNodeModulesEntry(path.join(entryPath, child));
  /* @gate-identity non-state/environment-io.b8f21d69e3a40572 */ rmdirSync(entryPath);
}
