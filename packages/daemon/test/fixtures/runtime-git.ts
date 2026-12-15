import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cloneGoldenGitRepo, cloneGoldenLedgerRepo } from "../../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

export { cloneGoldenGitRepo, cloneGoldenLedgerRepo };

let bareTemplateDir: string | null = null;
let bareExitHookRegistered = false;

function runGit(rootDir: string, ...args: readonly string[]): void {
  execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function copyFileCow(src: string, dst: string): void {
  try {
    copyFileSync(src, dst, constants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dst);
  }
}

function copyTreeCow(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyTreeCow(src, dst);
    else if (entry.isFile()) copyFileCow(src, dst);
  }
}

function ensureBareAndRepoTemplate(): string {
  if (bareTemplateDir !== null && existsSync(bareTemplateDir)) return bareTemplateDir;
  const base = mkdtempSync(path.join(tmpdir(), "ha-golden-bare-tpl-"));
  const bare = path.join(base, "remote.git");
  const canonical = path.join(base, "project");
  runGit(base, "init", "--bare", "-q", "-b", "main", bare);
  mkdirSync(canonical, { recursive: true });
  runGit(canonical, "init", "-q", "-b", "main");
  runGit(canonical, "config", "user.email", "push-test@example.invalid");
  runGit(canonical, "config", "user.name", "Push Test");
  runGit(canonical, "config", "gc.auto", "0");
  runGit(canonical, "config", "maintenance.auto", "false");
  writeFileSync(path.join(canonical, "README.md"), "fixture\n", "utf8");
  runGit(canonical, "add", "README.md");
  runGit(canonical, "commit", "--quiet", "-m", "fixture");
  runGit(canonical, "remote", "add", "origin", "__GOLDEN_BARE_REMOTE__");
  runGit(canonical, "push", "--quiet", bare, "HEAD:refs/heads/main");
  bareTemplateDir = base;
  if (!bareExitHookRegistered) {
    bareExitHookRegistered = true;
    process.once("exit", () => {
      if (bareTemplateDir === null) return;
      const dir = bareTemplateDir;
      bareTemplateDir = null;
      try {
        removeTempRepository(dir);
      } catch {
        // Best-effort temp cleanup at process exit.
      }
    });
  }
  return base;
}

/**
 * Clones a pre-initialized bare remote (`bareDir`) and canonical repo (`canonicalDir`) with
 * `main` pushed to `origin` via CoW copy in <2ms, avoiding repeated `git init`/`commit`/`push`.
 */
export function cloneGoldenBareAndRepo(
  bareDir: string,
  canonicalDir: string,
  options: { readonly stripIdentity?: boolean } = {},
): void {
  const tpl = ensureBareAndRepoTemplate();
  copyTreeCow(path.join(tpl, "remote.git"), bareDir);
  copyTreeCow(path.join(tpl, "project"), canonicalDir);
  const configPath = path.join(canonicalDir, ".git", "config");
  let config = readFileSync(configPath, "utf8").replace("__GOLDEN_BARE_REMOTE__", bareDir);
  if (options.stripIdentity) {
    config = config.replace(/^\s*name\s*=.*\r?\n/gmu, "").replace(/^\s*email\s*=.*\r?\n/gmu, "");
  }
  writeFileSync(configPath, config, "utf8");
}

/**
 * CoW-clones the pre-initialized bare remote (`bare`), canonical repository (`canonical`),
 * and checked-out task worktree (`worker`) for worker settlement / publication tests,
 * eliminating ~9 synchronous `git` subprocess spawns per test case.
 */
export function workerGitGoldenFixture(
  context: { after(handler: () => void): unknown },
  slug: string,
  options: { readonly reachableRemote: boolean; readonly delivery?: boolean },
): { root: string; bare: string; canonical: string; worker: string } {
  const root = mkdtempSync(path.join(tmpdir(), `ha-settle-${slug}-`));
  const bare = path.join(root, "remote.git");
  const canonical = path.join(root, "project");
  const worker = path.join(root, "worker");
  const fixtureTaskId = "task_0123456789abcdef01234567";
  context.after(() => removeTempRepository(root));
  cloneGoldenBareAndRepo(bare, canonical);
  if (!options.reachableRemote) runGit(canonical, "remote", "set-url", "origin", path.join(root, "missing.git"));
  runGit(canonical, "worktree", "add", "--quiet", worker, "-b", fixtureTaskId);
  runGit(worker, "config", "user.name", "operator");
  runGit(worker, "config", "user.email", "operator@users.noreply.github.com");
  if (options.delivery !== false) {
    writeFileSync(path.join(worker, "change.txt"), "worker\n");
    runGit(worker, "add", "change.txt");
    runGit(worker, "commit", "--quiet", "-m", "feat: worker change");
  }
  return { root, bare, canonical, worker };
}
