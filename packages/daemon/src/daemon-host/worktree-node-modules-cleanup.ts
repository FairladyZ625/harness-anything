import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";

/** Removes one checkout's dependency tree without descending through a Windows junction. */
export function removeWorktreeNodeModules(worktreeDir: string): void {
  const modules = path.join(worktreeDir, "node_modules");
  if (!existsSync(modules) && lstatSync(modules, { throwIfNoEntry: false }) === undefined) return;

  if (process.platform === "win32") {
    const entry = lstatSync(modules)!;
    if (!entry.isDirectory() && !statSync(modules, { throwIfNoEntry: false })?.isDirectory()) unlinkSync(modules);
    else {
      /* @gate-identity non-state/environment-io.a9e31f60c027be51 */ execFileSync(
        process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe",
        ["/d", "/s", "/c", "rmdir /s /q node_modules"],
        {
          cwd: worktreeDir,
          stdio: "ignore",
        },
      );
    }
  } else {
    unlinkReparsePoints(modules);
    /* @gate-identity non-state/environment-io.b8f21d69e3a40572 */ rmSync(modules, { recursive: true, force: true });
  }

  if (lstatSync(modules, { throwIfNoEntry: false }) !== undefined)
    throw new Error(`Worktree node_modules still exists after cleanup: ${modules}`);
}

/** The sole boundary for removing a Git worktree: node_modules must be gone before Git sees the checkout. */
export function removeWorktreeAfterNodeModulesCleanup<T>(worktreeDir: string, remove: () => T): T {
  removeWorktreeNodeModules(worktreeDir);
  return remove();
}

function unlinkReparsePoints(directory: string): void {
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (entry === undefined) return;
  if (entry.isSymbolicLink()) {
    /* @gate-identity non-state/environment-io.c7a30e8f52d14963 */ unlinkSync(directory);
    return;
  }
  if (!entry.isDirectory()) return;
  for (const child of readdirSync(directory)) unlinkReparsePoints(path.join(directory, child));
}
