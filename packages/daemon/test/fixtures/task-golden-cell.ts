import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeTaskProjection } from "@harness-anything/storage";
import {
  closeSqliteEventStoresUnder,
  closeTaskProjectionsUnder,
  makeSqliteTaskEventStore,
} from "@harness-anything/storage/sqlite";
import { sqliteLedgerPath } from "../../../storage/src/store/sqlite-ledger-layout.ts";
import {
  cloneGoldenGitRepo,
  cloneGoldenSqliteStoreFiles,
  type GoldenRepoVariant,
} from "../../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";
import { canonicalRoot, workspaceId } from "../../src/daemon-host/protocol/daemon-protocol.contract.ts";
import {
  fixtureFence,
  openBootstrappedRepoCell,
  openFencedRepoCell,
  settleSettingsEvent,
} from "../repo-settings.fixture.ts";

let taskGoldenBaseDir: string | null = null;
const bootstrappedTemplates = new Map<string, string>();
const bootstrappedTemplateBuilds = new Map<string, Promise<string>>();
let exitHookRegistered = false;

const DEFAULT_HARNESS_YAML = "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n";

function cleanupTaskGoldenTemplates(): void {
  if (taskGoldenBaseDir === null) return;
  const dir = taskGoldenBaseDir;
  taskGoldenBaseDir = null;
  bootstrappedTemplates.clear();
  bootstrappedTemplateBuilds.clear();
  try {
    closeTaskProjectionsUnder(dir);
    closeSqliteEventStoresUnder(dir);
    removeTempRepository(dir);
  } catch {
    // Best-effort process exit cleanup; test runner tmpdir reclamation covers leftovers.
  }
}

function ensureTaskGoldenBaseDir(): string {
  if (taskGoldenBaseDir !== null && existsSync(taskGoldenBaseDir)) return taskGoldenBaseDir;
  taskGoldenBaseDir = mkdtempSync(path.join(tmpdir(), "ha-task-golden-tpl-"));
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", cleanupTaskGoldenTemplates);
  }
  return taskGoldenBaseDir;
}

export function copyFileCow(src: string, dst: string): void {
  if (existsSync(dst)) {
    // Git loose objects are content-addressed and created read-only (0444); identical path => identical bytes.
    if (dst.includes(`${path.sep}.git${path.sep}objects${path.sep}`)) return;
    unlinkSync(dst);
  }
  try {
    copyFileSync(src, dst, constants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dst);
  }
}

export function copyTreeCow(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeCow(src, dst);
    } else if (entry.isFile()) {
      copyFileCow(src, dst);
    }
  }
}

/**
 * Reset fixture writer epoch state in a saved golden template so the first `openFencedRepoCell`
 * on every CoW clone acquires `epoch = 1`, matching a cold `openBootstrappedRepoCell` identically.
 */
export function resetTemplateWriterEpoch(rootDir: string): void {
  const epochsDir = path.join(rootDir, ".harness", "fixture-writer-epochs");
  if (existsSync(epochsDir)) removeTempRepository(epochsDir);
  const ledgerFile = sqliteLedgerPath(rootDir, 3);
  if (existsSync(ledgerFile)) {
    const db = new DatabaseSync(ledgerFile);
    try {
      db.exec("DELETE FROM writer_lease;");
    } finally {
      db.close();
    }
  }
}

/** Checkpoint and switch every SQLite file under `dir` out of WAL mode so CoW cloning copies clean standalone files. */
export function checkpointSqliteFilesUnder(dir: string): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      checkpointSqliteFilesUnder(full);
    } else if (entry.isFile() && entry.name.endsWith(".sqlite")) {
      const db = new DatabaseSync(full);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;");
      } finally {
        db.close();
      }
    }
  }
}

export interface GoldenBootstrappedRepoOptions {
  readonly baseVariant?: GoldenRepoVariant;
  readonly harnessYaml?: string;
  readonly gitSetupKey?: string;
  readonly beforeSettle?: (tplDir: string) => void;
}

/**
 * Clones a pre-bootstrapped Git + SQLite ledger/projection repository (with settled
 * `settings-event/v1` and `vertical-declaration-event/v1`) into `targetDir` via CoW.
 *
 * Defaults to `baseVariant: "basic"` (branch `main` + `README.md`) so Linux CI never
 * regresses on `git init` defaulting to `master`.
 */
let templateSeq = 0;

export async function cloneGoldenBootstrappedRepo(
  targetDir: string,
  repoIdInput: string,
  options: GoldenBootstrappedRepoOptions = {},
): Promise<void> {
  const repoId = workspaceId(repoIdInput);
  const baseVariant = options.baseVariant ?? "basic";
  const harnessYaml = options.harnessYaml ?? DEFAULT_HARNESS_YAML;
  // Key by `repoId` so SQLite ledger_meta, activation certificate, Git follower ref, and
  // worktree manifest all bind the exact repoId without mutating signed follower state.
  const cacheKey = `${repoId}\0${baseVariant}\0${options.gitSetupKey ?? ""}\0${harnessYaml}`;

  let tplDir = bootstrappedTemplates.get(cacheKey);
  if (tplDir === undefined || !existsSync(tplDir)) {
    let inflight = bootstrappedTemplateBuilds.get(cacheKey);
    if (inflight === undefined) {
      inflight = (async () => {
        const base = ensureTaskGoldenBaseDir();
        const dir = path.join(base, `bootstrapped-${templateSeq++}`);
        try {
          cloneGoldenGitRepo(dir, { variant: baseVariant });
          options.beforeSettle?.(dir);
          mkdirSync(path.join(dir, "harness"), { recursive: true });
          writeFileSync(path.join(dir, "harness", "harness.yaml"), harnessYaml, "utf8");
          cloneGoldenSqliteStoreFiles(dir, repoId, { variant: baseVariant });
          const canonicalTpl = canonicalRoot(dir);
          const writerEpochFence = fixtureFence(
            repoId,
            canonicalTpl,
            path.join(canonicalTpl, ".harness", "fixture-writer-epochs"),
          );
          await settleSettingsEvent({ repoId, rootDir: canonicalTpl, writerEpochFence });
          // Warm the projection cache so subsequent RepoCell opens skip replay of bootstrap events.
          const store = makeSqliteTaskEventStore({
            repoId,
            rootDir: canonicalTpl,
            generation: 3,
          });
          const projection = makeTaskProjection({
            repoId,
            rootDir: canonicalTpl,
            eventStore: store,
          });
          projection.catchUp();
          closeTaskProjectionsUnder(canonicalTpl);
          closeSqliteEventStoresUnder(canonicalTpl);
          resetTemplateWriterEpoch(canonicalTpl);
          checkpointSqliteFilesUnder(path.join(canonicalTpl, ".harness"));
          bootstrappedTemplates.set(cacheKey, dir);
          return dir;
        } catch (error) {
          closeTaskProjectionsUnder(dir);
          closeSqliteEventStoresUnder(dir);
          removeTempRepository(dir);
          throw error;
        } finally {
          bootstrappedTemplateBuilds.delete(cacheKey);
        }
      })();
      bootstrappedTemplateBuilds.set(cacheKey, inflight);
    }
    tplDir = await inflight;
  }
  copyTreeCow(tplDir, targetDir);
}

/**
 * Opens a fenced RepoCell backed by a CoW-cloned golden bootstrapped repository, eliminating
 * per-test `git init`, 40-table SQLite DDL, and repeated settings/vertical bootstrap commits.
 *
 * Safe drop-in for `openBootstrappedRepoCell`:
 * - Fresh/empty `rootDir` (no `.git`, no `.harness`): CoW-clones the pre-settled Git+SQLite template.
 * - Pre-initialized `.git` without `.harness` and without custom `harness/harness.yaml` (and no extra commits):
 *   when `options.replaceBasicGit !== false` and `rootDir` only has `.git` + `README.md`, CoW-clones template;
 *   otherwise clones golden SQLite store files to skip 40-table DDL and delegates to `openBootstrappedRepoCell`.
 * - Already-bootstrapped `.harness`: delegates directly to `openBootstrappedRepoCell`.
 */
let cachedBasicHeadSha: string | null = null;

function isUntouchedBasicGitRepo(rootDir: string): boolean {
  const entries = readdirSync(rootDir).filter((name) => name !== ".git" && name !== "README.md");
  if (entries.length > 0) return false;
  const readmePath = path.join(rootDir, "README.md");
  if (!existsSync(readmePath) || readFileSync(readmePath, "utf8") !== "# Fixture\n") return false;
  const headPath = path.join(rootDir, ".git", "HEAD");
  if (!existsSync(headPath) || readFileSync(headPath, "utf8").trim() !== "ref: refs/heads/main") return false;
  const mainRefPath = path.join(rootDir, ".git", "refs", "heads", "main");
  if (!existsSync(mainRefPath)) return false;
  const tagsDir = path.join(rootDir, ".git", "refs", "tags");
  if (existsSync(tagsDir) && readdirSync(tagsDir).length > 0) return false;
  if (cachedBasicHeadSha === null) {
    const probeDir = path.join(ensureTaskGoldenBaseDir(), "basic-head-probe");
    if (!existsSync(probeDir)) cloneGoldenGitRepo(probeDir, { variant: "basic" });
    cachedBasicHeadSha = readFileSync(path.join(probeDir, ".git", "refs", "heads", "main"), "utf8").trim();
  }
  return readFileSync(mainRefPath, "utf8").trim() === cachedBasicHeadSha;
}

export async function openGoldenBootstrappedRepoCell(
  input: Parameters<typeof openFencedRepoCell>[0],
  options: GoldenBootstrappedRepoOptions = {},
): Promise<Awaited<ReturnType<typeof openFencedRepoCell>>> {
  if (input.mode === "remote-edge" || (input.storage && input.storage.backend !== "sqlite")) {
    return openBootstrappedRepoCell(input);
  }
  const hasHarnessLocal = existsSync(path.join(input.rootDir, ".harness"));
  if (hasHarnessLocal) {
    return openBootstrappedRepoCell(input);
  }
  const hasGit = existsSync(path.join(input.rootDir, ".git"));
  if (!hasGit) {
    await cloneGoldenBootstrappedRepo(input.rootDir, input.repoId, options);
    return openFencedRepoCell(input);
  }
  if (!options.beforeSettle && isUntouchedBasicGitRepo(input.rootDir)) {
    await cloneGoldenBootstrappedRepo(input.rootDir, input.repoId, options);
    return openFencedRepoCell(input);
  }
  cloneGoldenSqliteStoreFiles(input.rootDir, workspaceId(input.repoId), {
    variant: options.baseVariant ?? "basic",
  });
  return openBootstrappedRepoCell(input);
}

export function runGitInDir(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}
