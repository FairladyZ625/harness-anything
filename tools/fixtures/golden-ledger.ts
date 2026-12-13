import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalLedgerCut } from "@harness-anything/kernel";
import { sqliteLedgerPath } from "../../packages/storage/src/store/sqlite-ledger-layout.ts";
import { activateEmptyCanonicalGeneration } from "../../packages/storage/src/store/sqlite-event-store.ts";
import { makeSqliteTaskEventStore } from "@harness-anything/storage/sqlite";
import { makeTaskProjection } from "../../packages/storage/src/projection/rebuildable-task-projection.ts";
import { closeSqliteEventStoresUnder, closeTaskProjectionsUnder } from "@harness-anything/storage/sqlite";

export type GoldenRepoVariant = "store" | "ingress" | "basic";

const INGRESS_HARNESS_YAML =
  "schema: harness-anything/v1\nname: runtime-spawn-ingress\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n" +
  "settings:\n" +
  "  runtime:\n    allowedInstances:\n      - codex-review\n      - claude-provider\n      - codex-provider\n" +
  "      - codex-read-only\n      - claude-resume\n      - codex-resume\n      - codex-cancel\n" +
  "      - agy-provider\n      - claude-effort-provider\n      - codex-fast-provider\n";

let templateBaseDir: string | null = null;
const gitTemplates = new Map<GoldenRepoVariant, string>();
const sqliteTemplates = new Map<GoldenRepoVariant, string>();
let exitHookRegistered = false;

function ensureTemplateBaseDir(): string {
  if (templateBaseDir !== null && existsSync(templateBaseDir)) return templateBaseDir;
  templateBaseDir = mkdtempSync(path.join(tmpdir(), "ha-golden-tpl-"));
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", cleanupGoldenLedgerTemplates);
  }
  return templateBaseDir;
}

export function cleanupGoldenLedgerTemplates(): void {
  if (templateBaseDir === null) return;
  const dir = templateBaseDir;
  templateBaseDir = null;
  gitTemplates.clear();
  sqliteTemplates.clear();
  try {
    closeTaskProjectionsUnder(dir);
    closeSqliteEventStoresUnder(dir);
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort process exit cleanup; runner testTemporaryRoot also reclaims tmpdir.
  }
}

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
    if (entry.isDirectory()) {
      copyTreeCow(src, dst);
    } else if (entry.isFile()) {
      copyFileCow(src, dst);
    }
  }
}

function ensureGitTemplate(variant: GoldenRepoVariant): string {
  const existing = gitTemplates.get(variant);
  if (existing !== undefined && existsSync(existing)) return existing;
  const base = ensureTemplateBaseDir();
  const dir = path.join(base, `git-${variant}`);
  mkdirSync(dir, { recursive: true });

  if (variant === "basic") {
    runGit(dir, "init", "--quiet", "-b", "main");
    runGit(dir, "config", "user.name", "Harness Test");
    runGit(dir, "config", "user.email", "harness@example.invalid");
    runGit(dir, "config", "gc.auto", "0");
    runGit(dir, "config", "maintenance.auto", "false");
    writeFileSync(path.join(dir, "README.md"), "# Fixture\n", "utf8");
    runGit(dir, "add", "README.md");
    runGit(dir, "commit", "--quiet", "-m", "fixture base");
  } else if (variant === "ingress") {
    mkdirSync(path.join(dir, "harness"), { recursive: true });
    runGit(dir, "init", "-q");
    runGit(dir, "config", "user.name", "Spawn Test");
    runGit(dir, "config", "user.email", "spawn@example.invalid");
    runGit(dir, "config", "gc.auto", "0");
    runGit(dir, "config", "maintenance.auto", "false");
    writeFileSync(path.join(dir, "harness/harness.yaml"), INGRESS_HARNESS_YAML, "utf8");
    runGit(dir, "add", "harness");
    runGit(dir, "commit", "-qm", "fixture");
  } else {
    runGit(dir, "init", "-q");
    mkdirSync(path.join(dir, "harness"), { recursive: true });
    writeFileSync(path.join(dir, "harness/.gitattributes"), "* -text\n", "utf8");
    runGit(dir, "config", "user.name", "Store Test");
    runGit(dir, "config", "user.email", "store@example.invalid");
    runGit(dir, "config", "gc.auto", "0");
    runGit(dir, "config", "maintenance.auto", "false");
    runGit(dir, "add", "harness/.gitattributes");
    runGit(dir, "commit", "--allow-empty", "-qm", "base");
  }

  gitTemplates.set(variant, dir);
  return dir;
}

/**
 * Clones a pre-initialized Git repository template into `targetDir` via CoW/fast file copy
 * with zero child-process spawns on every call.
 */
export function cloneGoldenGitRepo(targetDir: string, options: { readonly variant?: GoldenRepoVariant } = {}): void {
  const variant = options.variant ?? "store";
  const tpl = ensureGitTemplate(variant);
  copyTreeCow(tpl, targetDir);
}

const GOLDEN_REPO_ID = "__golden_template__";

function ensureSqliteTemplate(variant: GoldenRepoVariant): string {
  const existing = sqliteTemplates.get(variant);
  if (existing !== undefined && existsSync(existing)) return existing;
  const base = ensureTemplateBaseDir();
  const dir = path.join(base, `sqlite-${variant}`);
  cloneGoldenGitRepo(dir, { variant });
  const store = makeSqliteTaskEventStore({
    repoId: GOLDEN_REPO_ID,
    rootDir: dir,
    generation: 3,
    activationPreflight: activateEmptyCanonicalGeneration,
  });
  const proj = makeTaskProjection({
    repoId: GOLDEN_REPO_ID,
    rootDir: dir,
    eventStore: store,
  });
  void proj;
  closeTaskProjectionsUnder(dir);
  closeSqliteEventStoresUnder(dir);
  // Truncate WAL so only clean standalone .sqlite files are cloned.
  const tplLedger = sqliteLedgerPath(dir, 3);
  if (existsSync(tplLedger)) {
    const db = new DatabaseSync(tplLedger);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;");
    } finally {
      db.close();
    }
  }
  sqliteTemplates.set(variant, dir);
  return dir;
}

/**
 * Clones only the pre-built golden SQLite ledger + projection cache files into an existing
 * repository `targetDir` via CoW and rebinds `repoId` metadata without touching `.git` or `harness/`.
 */
export function cloneGoldenSqliteStoreFiles(
  targetDir: string,
  repoId: string,
  options: { readonly variant?: GoldenRepoVariant } = {},
): void {
  const variant = options.variant ?? "store";
  const tpl = ensureSqliteTemplate(variant);
  const harnessSrc = path.join(tpl, ".harness");
  if (existsSync(harnessSrc)) {
    copyTreeCow(harnessSrc, path.join(targetDir, ".harness"));
  }
  rebindGoldenRepoId(targetDir, repoId);
}

function rebindGoldenRepoId(targetDir: string, repoId: string): void {
  if (repoId === GOLDEN_REPO_ID) return;
  const ledgerPath = sqliteLedgerPath(targetDir, 3);
  if (existsSync(ledgerPath)) {
    const db = new DatabaseSync(ledgerPath);
    try {
      db.prepare("UPDATE ledger_meta SET repo_id = ? WHERE singleton = 1").run(repoId);
    } finally {
      db.close();
    }
  }
  const activationPath = `${ledgerPath}.activation.json`;
  if (existsSync(activationPath)) {
    const cert = JSON.parse(readFileSync(activationPath, "utf8")) as Record<string, unknown>;
    cert.repoId = repoId;
    cert.acceptedCut = canonicalLedgerCut(repoId, null);
    writeFileSync(activationPath, `${JSON.stringify(cert)}\n`, "utf8");
  }
}

/**
 * Clones a pre-built golden Git + SQLite ledger/projection sandbox into `targetDir` via CoW
 * and rebinds `repoId` metadata in <3ms without executing 40-table DDL or `git init`.
 */
export function cloneGoldenLedgerRepo(
  targetDir: string,
  repoId: string,
  options: { readonly variant?: GoldenRepoVariant } = {},
): void {
  const variant = options.variant ?? "store";
  const tpl = ensureSqliteTemplate(variant);
  copyTreeCow(tpl, targetDir);
  rebindGoldenRepoId(targetDir, repoId);
}
