#!/usr/bin/env node
// One command for the data-migration review's real old-data copy evidence: copy the live
// canonical ledger to a temp workspace, attach an isolated daemon from a chosen build, read
// through the build's own production functions, cold-rebuild the projection from zero, and
// print one pasteable JSON receipt. The canonical daemon and canonical data are never opened
// for writing; the only reads of canonical are APFS clones and sqlite3 .backup source handles.
// The loaded build must be stamped with the checkout's HEAD (a stale dist is rebuilt, and a
// daemon whose commit differs from its loaded dist is recorded as a failure, so the receipt
// can never attribute evidence to a build that did not run). SIGINT/SIGTERM at any stage stop
// the isolated daemon, delete the temp copy, and exit non-zero without printing a receipt.
//   node tools/old-data-copy-evidence.mjs [--tier <golden|full>] [--source <repo-root>] [--build <worktree|sha>]
//        [--out <dir>] [--temp-root <dir>] [--keep] [--reuse-workspace <ws>] [--cold-attach]
//        [--attach-timeout-ms <ms>] [--medium-submit]
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  readdirSync,
  statSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  renameSync,
  realpathSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readDaemonRegistry } from "../packages/kernel/src/daemon/registry.ts";
import { canonicalLedgerCut } from "../packages/kernel/src/ports/canonical-event-store.ts";
import {
  INITIAL_SETTINGS_V1,
  localSettings,
  parseLocalSettings,
  serializeLocalSettings,
} from "../packages/kernel/src/domain/settings.ts";
import { nodeMaterializationPolicyForMode } from "../packages/kernel/src/domain/task-wip-policy.ts";
import { resolveHarnessLayout } from "../packages/kernel/src/layout/index.ts";
import { writeFileDurably } from "../packages/storage/src/durable-file.ts";
import { cloneImmutableTree } from "../packages/storage/src/immutable-tree-clone.ts";
import { readFleetEdgeReplicaView } from "../packages/daemon/src/daemon-host/client/fleet-edge-config.ts";
import {
  formatWindowsDefenderAdvisory,
  probeWindowsDefenderExclusions,
} from "../packages/daemon/src/daemon-host/windows-defender-preflight.ts";
import {
  copyFilesIntoDirectoryWithRunner,
  copyTreeArgs,
  copyTreeMethod,
  copyTreeWithRunner,
  dirnameCrossPlatform,
  ensureDaemonDist as ensureDaemonDistWithRunner,
  externalWorkspaceLinks,
  isInsideDir,
  mirrorWorkspaceNodeModules,
  npmInvocation,
  planDaemonDistSteps,
  prepareRunnableBuild as prepareRunnableBuildWithRunner,
  reportProgress,
  resolveBuild as resolveBuildWithSource,
  withProgressHeartbeat,
} from "./old-data-copy-build.mjs";
import { generateGoldenOldDataSnapshot, GOLDEN_REQUIRED_EVENT_SCHEMAS } from "./fixtures/old-data-copy-golden.mjs";

export {
  copyTreeArgs,
  copyTreeMethod,
  externalWorkspaceLinks,
  mirrorWorkspaceNodeModules,
  npmInvocation,
  planDaemonDistSteps,
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Derived dirs that attach and the cold rebuild never open; copying them is how earlier
// hand-rolled runs walked into a 28G restore-drills copy.
const HARNESS_COPY_DIRS = ["wal", "generated", "presets"];
const HARNESS_COPY_FILES = ["settings.local.json"];
const VALID_TIERS = new Set(["golden", "full"]);
const SUPPORTED_REPLICA_SCHEMAS = new Set(["fleet-basebackup/v3", "fleet-basebackup/v4"]);
const MIN_ATTACH_TIMEOUT_MS = 1000;
const MAX_ATTACH_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 12 * 60 * 60 * 1000;
const STALE_TEMP_AGE_MS = 24 * 60 * 60 * 1000;
const TERMINAL_ATTACH_EVENTS = new Set([
  "repo_attach_completed",
  "repo_attach_failed",
  "repo_attach_timed_out",
  "repo_attach_discarded",
]);

export function parseArgs(argv) {
  const option = (name) => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  const flagTier = option("--tier");
  if (argv.includes("--tier") && (!flagTier || !VALID_TIERS.has(flagTier)))
    throw new Error("--tier must be 'golden' or 'full'");
  const args = {
    tier: flagTier ?? "full",
    source: option("--source"),
    build: option("--build"),
    out: option("--out"),
    tempRoot: option("--temp-root"),
    keep: argv.includes("--keep"),
    mediumSubmit: argv.includes("--medium-submit"),
    reuseWorkspace: option("--reuse-workspace"),
    coldAttach: argv.includes("--cold-attach"),
    attachTimeoutMs: Number(option("--attach-timeout-ms") ?? 900_000),
    timeoutMs: Number(option("--timeout-ms") ?? DEFAULT_TIMEOUT_MS),
  };
  if (argv.includes("--temp-root") && (!args.tempRoot || args.tempRoot.startsWith("--")))
    throw new Error("--temp-root requires a directory path");
  if (
    !Number.isInteger(args.attachTimeoutMs) ||
    args.attachTimeoutMs < MIN_ATTACH_TIMEOUT_MS ||
    args.attachTimeoutMs > MAX_ATTACH_TIMEOUT_MS
  )
    throw new Error(
      `--attach-timeout-ms must be an integer between ${MIN_ATTACH_TIMEOUT_MS} and ${MAX_ATTACH_TIMEOUT_MS}`,
    );
  if (!Number.isInteger(args.timeoutMs) || args.timeoutMs < MIN_ATTACH_TIMEOUT_MS || args.timeoutMs > MAX_TIMEOUT_MS)
    throw new Error(`--timeout-ms must be an integer between ${MIN_ATTACH_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
  return args;
}

/** The source workspace holding the real old data: --source, else the main checkout that owns
 *  this worktree (git-common-dir's parent), so a worker in any worktree needs no extra flags.
 *  Stays synchronous: it resolves before the temp root exists, so there is nothing to
 *  interrupt and nothing to clean up. */
export function resolveSourceRoot(explicit, cwd = repoRoot) {
  if (explicit) return path.resolve(explicit);
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  });
  if (result.status !== 0 || result.error)
    throw new Error(
      `git rev-parse --git-common-dir failed under ${cwd}: ${result.stderr ?? ""}${result.error?.message ?? ""}`,
    );
  return path.resolve(path.dirname(result.stdout.trim()));
}

function stripWorkerGitHooksFromPath(pathValue, platform = process.platform) {
  if (typeof pathValue !== "string" || pathValue.length === 0) return pathValue;
  const delimiter = platform === "win32" ? ";" : ":";
  return pathValue
    .split(delimiter)
    .filter((entry) => !/[\\/]tools[\\/]git-hooks[\\/]?$/iu.test(entry.trim()))
    .join(delimiter);
}

/** Everything a dispatched worker carries that must not reach an isolated forensic daemon:
 *  all HARNESS_* injections, the worker git-hooks PATH wrapper, plus provider/runtime session
 *  keys (CEO ruling 2026-10-22 22:40 — local identity is the sanctioned way to attach a
 *  temporary copy). */
export function forensicEnv(base, platform = process.platform) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.startsWith("HARNESS_")) continue;
    if (
      [
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_BASE_URL",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "CLAUDE_CODE_SESSION_ID",
        "CODEX_THREAD_ID",
        "CODEX_SESSION_ID",
      ].includes(key)
    )
      continue;
    if (key.toUpperCase() === "PATH" && typeof value === "string") {
      env[key] = stripWorkerGitHooksFromPath(value, platform);
      continue;
    }
    env[key] = value;
  }
  // Same heap ceiling the production daemon runs with; without it a full-ledger attach dies
  // with ERR_WORKER_OUT_OF_MEMORY (task_e37fdc67 first-run evidence, 2026-10-22).
  env.NODE_OPTIONS = "--max-old-space-size=8192";
  // Tie the forensic daemon to this script's lifetime: even a crash between start and stop
  // cannot leak a detached daemon holding a socket inside the temp root.
  env.HARNESS_DAEMON_OWNER_PID = String(process.pid);
  return env;
}

/** The daemon's JSON receipts can be preceded by plain-text progress lines; take the last
 *  top-level JSON object printed. */
export function parseLastJsonObject(text) {
  for (const line of text.trim().split("\n").reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      continue;
    }
  }
  return null;
}

export function parsePeakRssBytes(timeStderr, platform = process.platform) {
  // darwin /usr/bin/time -l puts the byte count before the label; GNU time -v puts kbytes after it.
  const match =
    platform === "darwin"
      ? timeStderr.match(/(\d+)\s+maximum resident set size/u)
      : timeStderr.match(/Maximum resident set size \(kbytes\):\s+(\d+)/u);
  if (!match) return null;
  return Number(match[1]) * (platform === "darwin" ? 1 : 1024);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PROGRESS_INTERVAL_MS = 15_000;

// Every long-running child runs here as a tracked, detached process group (or killed via taskkill
// /T /F on Windows). Node cannot run a JS signal handler while it blocks inside
// spawnSync/Atomics.wait, so a signal arriving during an npm ci or a multi-gigabyte copy would
// otherwise sit unprocessed until the child finished on its own — and a throw from the old-style
// handler never reached the finally block. With tracked async children the event loop stays free
// between steps, the interrupt handler kills whole child groups immediately, and cleanup always runs.
const liveChildren = new Set();

function killChildTree(child) {
  try {
    if (process.platform === "win32") {
      if (child.pid)
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      else child.kill();
      return;
    }
    if (child.pid) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already exited before tree termination ran.
    }
  }
}

async function run(command, args, options = {}) {
  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    liveChildren.add(child);
    let stdout = "",
      stderr = "",
      settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      liveChildren.delete(child);
      resolve({ ...result, stdout, stderr });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => finish({ status: null, error: error.message }));
    child.on("close", (status, signal) => finish({ status, signal, error: null }));
  });
}

async function runText(command, args, cwd, env) {
  const result = await run(command, args, { cwd, env });
  if (result.status !== 0 || result.error)
    throw new Error(
      `${command} ${args.join(" ")} failed:\n${result.stdout ?? ""}${result.stderr ?? ""}${result.error ?? ""}`,
    );
  return result.stdout;
}

/** Generations 1 and 2 are offline conversion inputs and can still carry activation files of
 *  their own; ordinary readers and writers only ever open generation 3 (kernel
 *  resolveActiveGeneration), so the live ledger to snapshot is exactly that one. */
function activeGeneration(sourceGenerations) {
  const generation = "3",
    ledger = path.join(sourceGenerations, generation, "ledger.sqlite");
  if (!existsSync(ledger))
    throw new Error(
      `no active generation-3 ledger at ${ledger} (generations present: ${readdirSync(sourceGenerations).join(", ") || "none"})`,
    );
  return generation;
}

/** Where the source repository's own `harness.yaml` says its local ledger lives. Deriving this
 *  (instead of hardcoding `.harness`) is what lets the command serve a repository that renamed
 *  `layout.localRoot`: the copy must receive the data under the same relative root the copy's own
 *  config resolves to, or attach would open an empty ledger next to untouched data and print a
 *  meaningless green receipt. `--source` may name the project root or anything inside it; the
 *  config's project root is authoritative, and a source with no discoverable config is refused
 *  rather than defaulted — defaulting is the exact bug this command exists to avoid. */
export function copyLayout(sourceRoot) {
  const requested = path.resolve(sourceRoot),
    layout = resolveHarnessLayout(requested),
    projectRoot = layout.rootDir;
  if (layout.configPath === undefined)
    throw new Error(
      `no harness.yaml found for --source ${requested} (searched up to ${projectRoot}); ` +
        `pass the repository root that owns its layout`,
    );
  const relative = (target) => path.relative(projectRoot, target).split(path.sep).join("/");
  return {
    requested,
    projectRoot,
    localRoot: layout.localRoot,
    localRootRelative: relative(layout.localRoot),
    configPath: layout.configPath,
    configRelative: relative(layout.configPath),
  };
}

/** On a remote-edge mirror (registered as `remote-edge` with `<userRoot>/fleet/replica-views/<repoId>.json`),
 *  the workspace's own `<localRoot>` carries no replicated ledger (or only an empty pre-sync shell); the live
 *  generation-3 ledger, content-addressed objects, and warm projection live inside `<viewRoot>/repos/<repoId>/views/<nodeId>`
 *  under the published `fleet-basebackup/v3` or `fleet-basebackup/v4` pointer (`current.json`). Resolve that store
 *  read-only through `readFleetEdgeReplicaView` without ever reading, copying, or logging `fleet-edge.json` credentials. */
export function resolveSourceDataRoot(
  sourceProjectRoot,
  localRoot,
  userRoot = process.env.HARNESS_DAEMON_USER_ROOT || path.join(homedir(), ".harness"),
) {
  const resolvedSource = existsSync(sourceProjectRoot)
      ? realpathSync(sourceProjectRoot)
      : path.resolve(sourceProjectRoot),
    edgeRepo = readDaemonRegistry({ userRoot }).repos.find(
      (repo) =>
        repo.mode === "remote-edge" &&
        repo.canonicalRoot !== null &&
        (existsSync(repo.canonicalRoot) ? realpathSync(repo.canonicalRoot) : path.resolve(repo.canonicalRoot)) ===
          resolvedSource,
    );
  if (!edgeRepo) return { dataLocalRoot: localRoot, replica: null };
  const replicaView = readFleetEdgeReplicaView(userRoot, edgeRepo.repoId, resolvedSource);
  if (!replicaView) return { dataLocalRoot: localRoot, replica: null };
  const { repoId, nodeId, viewRoot: viewRootRel } = replicaView,
    viewRoot = path.resolve(sourceProjectRoot, viewRootRel),
    viewDir = path.join(viewRoot, "repos", repoId, "views", nodeId),
    pointerPath = path.join(viewDir, "current.json");
  if (!existsSync(pointerPath))
    throw new Error(
      `remote-edge workspace ${sourceProjectRoot} has no published replica generation at ${pointerPath}; run ha daemon fleet edge sync first`,
    );
  let pointer;
  try {
    pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
  } catch (error) {
    throw new Error(
      `replica pointer at ${pointerPath} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const generationId = typeof pointer?.id === "string" && /^[A-Za-z0-9-]+$/u.test(pointer.id) ? pointer.id : null;
  const schema = typeof pointer?.metadata?.schema === "string" ? pointer.metadata.schema : null;
  if (!generationId || !schema || !SUPPORTED_REPLICA_SCHEMAS.has(schema))
    throw new Error(
      `replica pointer at ${pointerPath} does not name an active fleet-basebackup/v3 or fleet-basebackup/v4 generation`,
    );
  const pointerRepoId =
    typeof pointer?.metadata?.repoId === "string" && pointer.metadata.repoId.length > 0
      ? pointer.metadata.repoId
      : null;
  if (pointerRepoId !== repoId)
    throw new Error(
      `replica pointer at ${pointerPath} repoId (${String(pointerRepoId ?? "missing")}) does not match replica view repoId (${repoId})`,
    );
  const ledgerGeneration = pointer?.metadata?.ledgerGeneration;
  if (ledgerGeneration !== 3)
    throw new Error(
      `replica pointer at ${pointerPath} names unsupported ledgerGeneration ${String(ledgerGeneration)}; expected 3`,
    );
  const replicaRevision = pointer?.metadata?.position?.revision;
  if (typeof replicaRevision !== "number" || !Number.isSafeInteger(replicaRevision) || replicaRevision < 0)
    throw new Error(`replica pointer at ${pointerPath} has invalid position.revision (${String(replicaRevision)})`);
  const replicaLocalRoot = path.join(viewDir, "generations", generationId, ".harness");
  if (!existsSync(path.join(replicaLocalRoot, "store", "generations")))
    throw new Error(`replica generation ${generationId} has no store/generations under ${replicaLocalRoot}`);
  const sharedObjectsDir = path.join(viewDir, "objects", "sha256");
  return {
    dataLocalRoot: replicaLocalRoot,
    replica: {
      schema,
      repoId,
      generationId,
      ledgerGeneration,
      replicaRevision,
      sharedObjectsDir: existsSync(sharedObjectsDir) ? sharedObjectsDir : null,
    },
  };
}

/** Synthesize a strict generation-activation/v3 certificate strictly read-only from a copied or
 *  published fleet-basebackup/v4 generation-3 ledger's own `ledger_meta` and head `event` row.
 *  Never writes to the source ledger; callers may write the result only inside an isolated temp copy. */
export function synthesizeReplicaActivationCertificate(ledgerPath, expectedRepoId) {
  if (!existsSync(ledgerPath))
    throw new Error(`cannot derive generation-3 activation: missing ledger at ${ledgerPath}`);
  if (statSync(ledgerPath).size === 0)
    throw new Error(`cannot derive generation-3 activation: empty ledger at ${ledgerPath}`);
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ledger_meta'").get();
    const metadata = hasMeta
      ? db.prepare("SELECT repo_id, generation, revision FROM ledger_meta WHERE singleton=1").get()
      : undefined;
    if (!metadata) throw new Error(`cannot derive generation-3 activation: ledger has no ledger_meta at ${ledgerPath}`);
    const repoId = typeof metadata.repo_id === "string" ? metadata.repo_id : "";
    const generation = Number(metadata.generation);
    const revision = Number(metadata.revision);
    if (!repoId || generation !== 3 || !Number.isSafeInteger(revision) || revision < 0)
      throw new Error(
        `cannot derive generation-3 activation: invalid ledger_meta at ${ledgerPath} (repo_id=${String(metadata.repo_id)}, generation=${String(metadata.generation)}, revision=${String(metadata.revision)})`,
      );
    if (expectedRepoId !== undefined && repoId !== expectedRepoId)
      throw new Error(`ledger metadata repo_id (${repoId}) differs from replica pointer repoId (${expectedRepoId})`);
    let head = null;
    if (revision > 0) {
      const row = db.prepare("SELECT revision, op_id, digest FROM event WHERE revision = ?").get(revision);
      if (!row || typeof row.op_id !== "string" || typeof row.digest !== "string")
        throw new Error(`cannot derive generation-3 activation: head event at revision ${revision} is absent`);
      head = {
        revision: Number(row.revision),
        opId: row.op_id,
        eventDigest: row.digest,
      };
    }
    return {
      schema: "generation-activation/v3",
      repoId,
      generation: 3,
      sourceCut: null,
      importedPrefixRevision: 0,
      acceptedCut: canonicalLedgerCut(repoId, head),
    };
  } finally {
    db.close();
  }
}

/** The ledger's own identity, read from the generation-3 activation certificate the store wrote,
 *  or (for `fleet-basebackup/v4` edge replicas that do not ship an activation file) derived strictly
 *  read-only from the validated `current.json` pointer and generation-3 `ledger.sqlite` head cut.
 *  A copy registered under any other id is a different repository to the attach path: the
 *  certificate's repoId is checked against the registered one and attach fails closed with
 *  "generation 3 activation certificate differs". The copy therefore has to keep the identity it
 *  was written with — the id a node happens to use is not part of the data being reviewed. */
export function copyRepoId(sourceRoot, userRoot) {
  const layout = copyLayout(sourceRoot),
    { dataLocalRoot, replica } = resolveSourceDataRoot(layout.projectRoot, layout.localRoot, userRoot),
    ledgerPath = path.join(dataLocalRoot, "store", "generations", "3", "ledger.sqlite"),
    certificate = `${ledgerPath}.activation.json`;
  if (existsSync(certificate)) {
    let value;
    try {
      value = JSON.parse(readFileSync(certificate, "utf8"));
    } catch (error) {
      throw new Error(`${certificate} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof value?.repoId !== "string" || value.repoId.length === 0)
      throw new Error(`${certificate} carries no repoId`);
    if (replica !== null && value.repoId !== replica.repoId)
      throw new Error(
        `${certificate} repoId (${value.repoId}) differs from replica pointer repoId (${replica.repoId})`,
      );
    return {
      repoId: value.repoId,
      certificate,
      // The cut the certificate was published with; the live head is read from the store later.
      activationRevision: value.acceptedCut?.revision ?? null,
    };
  }
  if (replica?.schema === "fleet-basebackup/v4") {
    const synthesized = synthesizeReplicaActivationCertificate(ledgerPath, replica.repoId);
    return {
      repoId: synthesized.repoId,
      certificate: null,
      activationRevision: synthesized.acceptedCut.revision,
      synthesizedFrom: "fleet-basebackup/v4",
    };
  }
  throw new Error(`no generation-3 activation certificate at ${certificate}; the ledger would not attach`);
}

/** A harness sub-repository in the copy serves exactly two consumers: `resolveHarnessLayout`
 *  reads the working-tree `harness.yaml` (the live config is copied verbatim below, uncommitted
 *  values included), and the daemon's ledger probes run `git rev-parse`/`config`/hook writes
 *  inside the repository. Neither opens a tracked source file, so the clone transfers objects
 *  without materializing the authored tree — the checkout was 1.92 GB and 17-21 s of every
 *  snapshot (cow-compare.md §5), all of it unread. */
export function harnessCloneArgs(sourceRoot, targetRoot) {
  return ["clone", "--quiet", "--no-checkout", sourceRoot, targetRoot];
}

function excludedHarnessSubtree(harnessSource, entryPath) {
  const rel = path.relative(harnessSource, entryPath);
  if (!rel) return false;
  const topSegment = rel.split(path.sep)[0];
  return topSegment === ".git" || topSegment === "node_modules" || topSegment === "restore-drills";
}

async function initMinimalHarnessGitRepo(harnessTarget, configRelative) {
  await runText("git", ["-C", harnessTarget, "init", "--quiet"], harnessTarget);
  await runText("git", ["-C", harnessTarget, "symbolic-ref", "HEAD", "refs/heads/main"], harnessTarget);
  await runText("git", ["-C", harnessTarget, "config", "core.autocrlf", "false"], harnessTarget);
  const configTarget = configRelative ? path.join(path.dirname(harnessTarget), ...configRelative.split("/")) : null;
  if (configTarget && existsSync(configTarget)) {
    const rel = path.relative(harnessTarget, configTarget);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel))
      await runText("git", ["-C", harnessTarget, "add", "--", rel.split(path.sep).join("/")], harnessTarget);
  }
  await runText(
    "git",
    [
      "-C",
      harnessTarget,
      "-c",
      "user.name=Old Copy Snapshot",
      "-c",
      "user.email=oldcopy@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "old-data-copy snapshot",
    ],
    harnessTarget,
  );
}

export async function copyTree(sourceDir, targetDir, options = {}) {
  return await copyTreeWithRunner(runText, sourceDir, targetDir, options);
}

export async function copyFilesIntoDirectory(sources, targetDir, options = {}) {
  return await copyFilesIntoDirectoryWithRunner(runText, sources, targetDir, options);
}

export async function snapshotRepository(sourceRoot, workspace, options = {}) {
  const layout = copyLayout(sourceRoot),
    sourceProjectRoot = layout.projectRoot,
    sourceLocalRoot = layout.localRoot,
    { dataLocalRoot, replica } = resolveSourceDataRoot(sourceProjectRoot, sourceLocalRoot, options.userRoot),
    workspaceLocalRoot = path.join(workspace, ...layout.localRootRelative.split("/")),
    storeGenerations = path.join(dataLocalRoot, "store", "generations");
  if (!existsSync(storeGenerations))
    throw new Error(`no ${layout.localRootRelative}/store/generations under ${sourceProjectRoot}`);
  const generation = activeGeneration(storeGenerations);
  mkdirSync(workspace, { recursive: true });
  const steps = [];
  if (replica !== null) {
    steps.push({
      item: "fleet-edge-replica",
      method: `active ${replica.schema} replica generation`,
      generationId: replica.generationId,
      replicaRevision: replica.replicaRevision,
    });
  }
  const harnessSource = path.join(sourceProjectRoot, "harness");
  const harnessTarget = path.join(workspace, "harness");
  let harnessPlainCopy = false;
  if (existsSync(harnessSource)) {
    if (existsSync(path.join(harnessSource, ".git"))) {
      await runText("git", harnessCloneArgs(harnessSource, harnessTarget));
      steps.push({ item: "harness", method: "git local clone --no-checkout (no working tree)" });
    } else {
      const method = await copyTree(harnessSource, harnessTarget, {
        ...options,
        progressLabel: "harness",
        filter: (entryPath) => !excludedHarnessSubtree(harnessSource, entryPath),
      });
      harnessPlainCopy = true;
      steps.push({ item: "harness", method: `${method} + git init (no nested .git)` });
    }
  }
  // The clone carries committed state only, but the live daemon resolves the config from the
  // working tree. A repository whose localRoot rename is not committed yet (the motivating
  // shape) would otherwise get data under the renamed root and a config naming the old one:
  // attach would then create an empty ledger and the receipt would be green about nothing.
  if (layout.configPath !== undefined && layout.configRelative !== undefined) {
    const target = path.join(workspace, ...layout.configRelative.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(layout.configPath, target);
    steps.push({ item: layout.configRelative, method: "live working-tree copy (may be uncommitted)" });
  }
  if (harnessPlainCopy) await initMinimalHarnessGitRepo(harnessTarget, layout.configRelative);
  const placed = copyLayout(workspace);
  if (placed.localRoot !== workspaceLocalRoot)
    throw new Error(
      `copied config resolves localRoot to ${placed.localRoot}, but the snapshot placed data at ${workspaceLocalRoot}`,
    );
  mkdirSync(path.join(workspaceLocalRoot, "store"), { recursive: true });
  // Cache cuts precede the ledger snapshot, and the object tree follows it. Content objects
  // are immutable once written, so every object referenced by the captured ledger exists
  // before the object clone starts. Reversing these two snapshots can capture a new event but
  // miss the blob it names when a writer commits during the multi-minute tree clone.
  const sourceCache = path.join(dataLocalRoot, "cache");
  if (existsSync(sourceCache)) {
    mkdirSync(path.join(workspaceLocalRoot, "cache"), { recursive: true });
    for (const name of readdirSync(sourceCache).filter(
      (entry) =>
        entry === "task.sqlite" || entry === "projections.sqlite" || /^task\.v[1-9][0-9]*\.sqlite$/u.test(entry),
    )) {
      const file = path.join(sourceCache, name);
      if (!existsSync(file)) continue;
      await snapshotCacheDatabase(file, path.join(workspaceLocalRoot, "cache", name), steps, {
        ...options,
        progressLabel: `cache/${name}`,
      });
    }
  }

  const sourceLedger = path.join(storeGenerations, generation, "ledger.sqlite"),
    copiedGenerations = path.join(workspaceLocalRoot, "store", "generations"),
    copiedLedger = path.join(copiedGenerations, generation, "ledger.sqlite"),
    ledgerSnapshot = path.join(workspace, ".ledger-snapshot.sqlite");
  await sqliteBackup(sourceLedger, ledgerSnapshot);
  steps.push({ item: `store/generations/${generation}/ledger.sqlite`, method: "VACUUM INTO before object clone" });

  const activeLedgerRel = `${generation}/ledger.sqlite`;
  const cloneStats = await withProgressHeartbeat(`clone store/generations/${generation}`, () =>
    cloneImmutableTree(storeGenerations, copiedGenerations, {
      exclude: (_src, rel) =>
        rel === activeLedgerRel || rel === `${activeLedgerRel}-wal` || rel === `${activeLedgerRel}-shm`,
    }),
  );
  if (replica?.sharedObjectsDir) {
    const sharedStats = await withProgressHeartbeat(`clone replica shared objects`, () =>
      cloneImmutableTree(replica.sharedObjectsDir, path.join(copiedGenerations, generation, "objects", "sha256"), {
        onExisting: "skip-if-same-size",
      }),
    );
    steps.push({
      item: `store/generations/${generation}/objects/sha256 (replica shared view pool)`,
      method: `hardlink (immutable CAS: ${sharedStats.hardlinkedFiles}) + ${sharedStats.mutableCloneMethod} (${sharedStats.clonedFiles + sharedStats.copiedFiles} mutable)`,
      cloneStats: (({
        hardlinkedFiles,
        clonedFiles,
        copiedFiles,
        skippedExistingFiles,
        fallbackReason,
        elapsedMs,
      }) => ({
        hardlinkedFiles,
        clonedFiles,
        copiedFiles,
        skippedExistingFiles,
        fallbackReason,
        elapsedMs,
      }))(sharedStats),
    });
  }
  rmSync(copiedLedger, { force: true, maxRetries: 5, retryDelay: 20 });
  rmSync(`${copiedLedger}-wal`, { force: true });
  rmSync(`${copiedLedger}-shm`, { force: true });
  mkdirSync(path.dirname(copiedLedger), { recursive: true });
  renameSync(ledgerSnapshot, copiedLedger);
  const copiedActivation = `${copiedLedger}.activation.json`;
  if (replica?.schema === "fleet-basebackup/v4" && !existsSync(copiedActivation)) {
    // fleet-basebackup/v4 does not ship ledger.sqlite.activation.json; synthesize a strict
    // generation-activation/v3 certificate inside the isolated temp copy only (never in source).
    const synthesized = synthesizeReplicaActivationCertificate(copiedLedger, replica.repoId);
    writeFileDurably(copiedActivation, `${JSON.stringify(synthesized)}\n`, 0o600);
    steps.push({
      item: `store/generations/${generation}/ledger.sqlite.activation.json`,
      method: "synthesized in isolated copy from fleet-basebackup/v4 ledger head",
      activationRevision: synthesized.acceptedCut.revision,
    });
  }
  const mutableCopied = cloneStats.clonedFiles + cloneStats.copiedFiles;
  const generationsCopyMethod =
    cloneStats.hardlinkedFiles > 0
      ? `hardlink (immutable CAS: ${cloneStats.hardlinkedFiles}) + ${cloneStats.mutableCloneMethod} (${mutableCopied} mutable)`
      : cloneStats.fallbackReason
        ? `${cloneStats.mutableCloneMethod} (hardlink fallback: ${cloneStats.fallbackReason})`
        : `hardlink (immutable CAS: 0) + ${cloneStats.mutableCloneMethod}`;
  steps.push({
    item: `store/generations/${generation} objects and retired generations`,
    method: generationsCopyMethod,
    cloneStats: (({ hardlinkedFiles, clonedFiles, copiedFiles, fallbackReason, elapsedMs }) => ({
      hardlinkedFiles,
      clonedFiles,
      copiedFiles,
      fallbackReason,
      elapsedMs,
    }))(cloneStats),
  });
  for (const dir of HARNESS_COPY_DIRS) {
    const from = [path.join(dataLocalRoot, dir), path.join(sourceLocalRoot, dir)].find((candidate) =>
      existsSync(candidate),
    );
    if (from) {
      const dirCopyMethod = await copyTree(from, path.join(workspaceLocalRoot, dir), {
        ...options,
        progressLabel: dir,
      });
      steps.push({ item: dir, method: dirCopyMethod });
    }
  }
  for (const name of HARNESS_COPY_FILES) {
    const from = [path.join(dataLocalRoot, name), path.join(sourceLocalRoot, name)].find((candidate) =>
      existsSync(candidate),
    );
    if (from) {
      copyFileSync(from, path.join(workspaceLocalRoot, name));
      steps.push({ item: name, method: "copy" });
    }
  }
  // An isolated evidence copy registers as mode=local without a working tree; leaving
  // nodeTaskMaterializationPolicy unset (or invalid) falls back to include_done and forces the
  // orchestration worker to synchronously read and hash every historical document blob at open.
  configureIsolatedMaterializationPolicy(workspaceLocalRoot, steps);
  return {
    generation,
    replicaSchema: replica?.schema ?? null,
    localRootRelative: layout.localRootRelative,
    configRelative: layout.configRelative,
    steps,
    excluded: [
      "restore-drills",
      "operations",
      "runtime",
      "requests",
      "replica",
      "recovery",
      "credentials",
      ".harness (default root, never read when localRoot names another directory)",
      "store/imports",
      "store/retired",
      "cache/completion-conversion-verification.sqlite",
    ],
  };
}

function configureIsolatedMaterializationPolicy(workspaceLocalRoot, steps) {
  const settingsPath = path.join(workspaceLocalRoot, "settings.local.json");
  let base = localSettings(INITIAL_SETTINGS_V1);
  if (existsSync(settingsPath)) {
    const parsed = parseLocalSettings(JSON.parse(readFileSync(settingsPath, "utf8")));
    if (parsed !== null) base = parsed;
  }
  const isolated = localSettings({
    ...base,
    nodeTaskMaterializationPolicy: nodeMaterializationPolicyForMode("remote-center"),
  });
  writeFileDurably(settingsPath, serializeLocalSettings(isolated), 0o600);
  steps.push({
    item: "settings.local.json",
    method: "configured nodeTaskMaterializationPolicy=none for isolated evidence copy",
  });
}

/** Cache databases are derived state, so they take the cheap block clone instead of a full
 *  VACUUM rewrite. A block clone of a live WAL pair can still be torn at block granularity,
 *  and the projection readers rethrow corruption they do not recognize — so recovery is forced
 *  on the copy (checkpoint) and verified; a torn copy is discarded rather than trusted, which
 *  only costs attach a catch-up from the ledger. The -shm sidecar is a live shared-memory
 *  index and is never copied; every sqlite open rebuilds it. */
async function snapshotCacheDatabase(sourceFile, targetFile, steps, options = {}) {
  const sources = [sourceFile, `${sourceFile}-wal`].filter((candidate) => existsSync(candidate));
  const method = await copyFilesIntoDirectory(sources, path.dirname(targetFile), options);
  const label = options.progressLabel ?? path.basename(targetFile);
  const checkpointStartedAt = Date.now();
  const checkpointTimer = setInterval(() => {
    reportProgress(`checkpoint ${label} running (${Math.round((Date.now() - checkpointStartedAt) / 1000)}s elapsed)`);
  }, PROGRESS_INTERVAL_MS);
  checkpointTimer.unref?.();
  const recovered = await run(process.execPath, ["-e", CHECKPOINT_CLONE, targetFile], {
    cwd: path.dirname(targetFile),
  });
  clearInterval(checkpointTimer);
  const [check, witnessJson] = (recovered.stdout ?? "").trim().split("\n");
  const healthy = recovered.status === 0 && check === "ok";
  if (healthy) {
    steps.push({
      item: path
        .relative(path.dirname(path.dirname(targetFile)), targetFile)
        .split(path.sep)
        .join("/"),
      method: `${method} + checkpoint`,
      witness: JSON.parse(witnessJson),
    });
    return;
  }
  rmSync(targetFile, { force: true, maxRetries: 5, retryDelay: 20 });
  rmSync(`${targetFile}-wal`, { force: true });
  rmSync(`${targetFile}-shm`, { force: true });
  steps.push({
    item: path
      .relative(path.dirname(path.dirname(targetFile)), targetFile)
      .split(path.sep)
      .join("/"),
    method: `${method} (torn clone discarded; attach will catch up)`,
    discarded: true,
    raw: `${recovered.stdout ?? ""}${recovered.stderr ?? ""}`.trim(),
  });
}

const CHECKPOINT_CLONE = `
const { DatabaseSync } = require("node:sqlite");
const { statSync } = require("node:fs");
const db = new DatabaseSync(process.argv[1]);
try {
  db.exec("PRAGMA busy_timeout = 10000; PRAGMA cache_size = -524288; PRAGMA mmap_size = 2147483648; PRAGMA temp_store = MEMORY; PRAGMA wal_checkpoint(TRUNCATE)");
  const check = db.prepare("PRAGMA quick_check").get();
  if (String(check?.quick_check ?? "") !== "ok") throw new Error("quick_check: " + JSON.stringify(check));
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const identity = statSync(process.argv[1]);
  const meta = tables.has("projection_meta") ? db.prepare("SELECT schema_version,watermark FROM projection_meta WHERE singleton=1").get() : null;
  const archived = tables.has("fact") ? db.prepare("SELECT fact_id FROM fact WHERE json_extract(row_json,'$.archived')=1").all() : [];
  const present = table => tables.has(table) ? db.prepare("SELECT 1 FROM " + table + " WHERE path=?") : null;
  const active = present("document"), history = present("document_history");
  const missing = archived.filter(row => {
    const target = "facts/" + row.fact_id + ".md";
    return !active?.get(target) && !history?.get(target);
  }).length;
  console.log("ok");
  console.log(JSON.stringify({ dev:identity.dev, ino:identity.ino, birthtimeMs:identity.birthtimeMs,
    schemaVersion:meta?.schema_version ?? null, watermark:meta?.watermark ?? null,
    archivedFactCount:archived.length, missingArchivedDescriptors:missing }));
} finally { db.close(); }
`;

/** The same snapshot technique the kernel's own ledger backup uses (ledger-backup.ts
 *  vacuumSqlite): read-only open of the live database, VACUUM INTO a fresh self-contained
 *  file. No sqlite3 CLI dependency — the isolated test hosts do not ship the binary. */
async function sqliteBackup(from, to) {
  const sqlTarget = to.replace(/'/gu, "''");
  const code =
    `const { DatabaseSync } = require("node:sqlite");\n` +
    `const db = new DatabaseSync(process.argv[1], { readOnly: true });\n` +
    `try { db.exec("PRAGMA cache_size = -524288; PRAGMA mmap_size = 2147483648; VACUUM INTO '" + ${JSON.stringify(sqlTarget)} + "'"); } finally { db.close(); }\n`;
  await withProgressHeartbeat(`sqlite-backup ${path.basename(from)}`, () =>
    runText(process.execPath, ["-e", code, from]),
  );
}

export async function resolveBuild(buildArg, tempRoot, sourceRoot = repoRoot) {
  return await resolveBuildWithSource(buildArg, tempRoot, sourceRoot);
}

async function prepareRunnableBuild(build, tempRoot, donorRoot = repoRoot) {
  return await prepareRunnableBuildWithRunner(runText, build, tempRoot, donorRoot);
}

async function ensureDaemonDist(buildRoot, head) {
  return await ensureDaemonDistWithRunner(runText, buildRoot, head);
}

/** The forensic env strips worker injections, so every CLI call restores the isolated daemon
 *  target explicitly instead of resolving the default ~/.harness endpoint. */
export function cliInvocation(buildRoot, args, env, workspaceRoot, identity) {
  return {
    command: process.execPath,
    args: [path.join(buildRoot, "packages", "cli", "src", "index.ts"), "--root", workspaceRoot, "--json", ...args],
    // User-root is a daemon-control flag, not a global task-command option. Keep the isolated
    // endpoint explicit through the supported environment contract while selecting the daemon
    // ID on each invocation.
    options: {
      env: {
        ...env,
        HARNESS_DAEMON_USER_ROOT: identity.userRoot,
        HARNESS_DAEMON_ID: identity.daemonId,
        ...(identity.attachTimeoutMs === undefined
          ? {}
          : { HARNESS_DAEMON_ATTACH_TIMEOUT_MS: String(identity.attachTimeoutMs) }),
      },
      cwd: workspaceRoot,
    },
  };
}

function interpretCli(result) {
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    receipt: parseLastJsonObject(result.stdout ?? ""),
  };
}

function buildCliEntry(buildRoot) {
  return path.join(buildRoot, "packages", "cli", "src", "index.ts");
}

function buildCliOptions(env, workspaceRoot, identity) {
  return cliInvocation("", [], env, workspaceRoot, identity).options;
}

function requireAppliedCli(result, phase) {
  if (result.status !== 0 || !["applied", "no_changes"].includes(result.receipt?.outcome))
    throw new Error(`${phase} failed: ${result.stdout}${result.stderr}`);
  return result.receipt;
}

function taskShowPayload(receipt, phase) {
  if (typeof receipt.evidence !== "string") throw new Error(`${phase} returned no task-show evidence`);
  try {
    return JSON.parse(receipt.evidence);
  } catch (error) {
    throw new Error(`${phase} returned invalid task-show evidence: ${String(error)}`);
  }
}

async function createAndSubmitMediumEvidenceTask(buildRoot, workspace, env, identity) {
  const title = `Medium risk-tier evidence task_${randomBytes(12).toString("hex")}`,
    cliOptions = buildCliOptions(env, workspace, identity),
    created = requireAppliedCli(
      interpretCli(
        await run(
          process.execPath,
          [
            buildCliEntry(buildRoot),
            "--root",
            workspace,
            "--json",
            "task",
            "create",
            "--title",
            title,
            "--kind",
            "test",
            "--risk-tier",
            "medium",
            "--preset",
            "docs-task",
            "--locale",
            "en-US",
          ],
          cliOptions,
        ),
      ),
      "medium task create",
    ),
    createPayload = taskShowPayload(created, "medium task create"),
    taskId = createPayload.taskId;
  if (typeof taskId !== "string" || !/^task_[A-Za-z0-9_-]+$/u.test(taskId))
    throw new Error(`medium task create returned an invalid task id: ${String(taskId)}`);
  const createdPayload = taskShowPayload(
      requireAppliedCli(
        interpretCli(
          await run(
            process.execPath,
            [buildCliEntry(buildRoot), "--root", workspace, "--json", "task", "show", taskId],
            cliOptions,
          ),
        ),
        "created task show",
      ),
      "created task show",
    ),
    workspacePackagePath = createdPayload.workspacePackagePath;
  // `ha task show` prints workspace-relative paths (`harness/tasks/...`) under
  // `workspacePackagePath`; resolve from the copied workspace root once instead of re-joining the
  // package under a second `harness/`.
  if (typeof workspacePackagePath !== "string" || !/^harness\/tasks\/[A-Za-z0-9_-]+$/u.test(workspacePackagePath))
    throw new Error(`medium task has an invalid package path: ${String(workspacePackagePath)}`);
  const packageRoot = path.join(workspace, workspacePackagePath),
    artifactRelative = `${workspacePackagePath}/artifacts/medium-submit-evidence.md`,
    artifactPath = path.join(workspace, artifactRelative),
    closeoutPath = path.join(packageRoot, "closeout.md");
  mkdirSync(path.dirname(artifactPath), { recursive: true });
  writeFileSync(
    artifactPath,
    `# Medium submit evidence\n\nTemporary-copy probe for ${taskId}; no repository source files were changed.\n`,
    "utf8",
  );
  writeFileSync(
    closeoutPath,
    `# Closeout\n\n## Summary\n\nSubmitted an isolated medium-tier evidence task in the copied ledger.\n\n## Verification\n\nThe task submit receipt must contain a task-risk-tier-assessment/v1 assessment with declared and effective tier medium.\n`,
    "utf8",
  );
  const started = requireAppliedCli(
      interpretCli(
        await run(
          process.execPath,
          [buildCliEntry(buildRoot), "--root", workspace, "--json", "task", "start", taskId],
          cliOptions,
        ),
      ),
      "medium task start",
    ),
    synced = requireAppliedCli(
      interpretCli(
        await run(
          process.execPath,
          [
            buildCliEntry(buildRoot),
            "--root",
            workspace,
            "--json",
            "doc",
            "sync",
            "--submit",
            "--task",
            taskId,
            "--path",
            `${workspacePackagePath}/closeout.md`,
            "--path",
            artifactRelative,
          ],
          cliOptions,
        ),
      ),
      "medium task document sync",
    ),
    submitted = requireAppliedCli(
      interpretCli(
        await run(
          process.execPath,
          [buildCliEntry(buildRoot), "--root", workspace, "--json", "task", "submit", taskId],
          cliOptions,
        ),
      ),
      "medium task submit",
    ),
    shown = requireAppliedCli(
      interpretCli(
        await run(
          process.execPath,
          [buildCliEntry(buildRoot), "--root", workspace, "--json", "task", "show", taskId],
          cliOptions,
        ),
      ),
      "submitted task show",
    ),
    task = taskShowPayload(shown, "submitted task show"),
    execution = Array.isArray(task.executions)
      ? task.executions.find((candidate) => candidate && typeof candidate === "object" && candidate.submission)
      : null,
    assessment = execution?.submission?.riskTierAssessment;
  if (assessment?.schema !== "task-risk-tier-assessment/v1" || assessment.declaredTier !== "medium")
    throw new Error(
      `medium task show did not contain the expected submission assessment: ${JSON.stringify(assessment)}`,
    );
  return {
    taskId,
    executionId: execution.executionId ?? null,
    workspacePackagePath,
    create: created,
    start: started,
    documentSync: synced,
    submit: submitted,
    taskShow: shown,
    riskTierAssessment: assessment,
  };
}

/** Sync twin for the interrupt path only: the signal handler must stop the daemon before the
 *  temp root goes away and cannot await. */
function cliSync(buildRoot, args, env, workspaceRoot, identity) {
  const invocation = cliInvocation(buildRoot, args, env, workspaceRoot, identity);
  const result = spawnSync(invocation.command, invocation.args, {
    ...invocation.options,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
  });
  return interpretCli(result);
}

function daemonLifecyclePath(userRoot, daemonId) {
  const safe = daemonId.replace(/[^A-Za-z0-9_.-]/gu, "-");
  return path.join(userRoot, "logs", `daemon-${safe}-lifecycle.jsonl`);
}

function readLifecycle(pathname) {
  if (!existsSync(pathname)) return [];
  return readFileSync(pathname, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((record) => record !== null);
}

export function parseProcessRssBytes(stdout, platform = process.platform) {
  const trimmed = String(stdout ?? "").trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) return null;
  return platform === "win32" ? value : value * 1024;
}

export function processRssMethod(platform = process.platform) {
  return platform === "win32"
    ? "PowerShell Get-Process WorkingSet64 polled every 500ms"
    : "ps -o rss= polled every 500ms";
}

export function processRssBytes(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const result =
    platform === "win32"
      ? spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).WorkingSet64`,
          ],
          { encoding: "utf8", windowsHide: true, timeout: 5000 },
        )
      : spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  if (result.status !== 0 || result.error) return null;
  return parseProcessRssBytes(result.stdout ?? "", platform);
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Wait until the lifecycle log carries a terminal attach record for this workspace, the
 *  daemon pid dies, or the deadline passes. Monotonic: elapsed time; terminal signal: the
 *  daemon's own lifecycle records, never a fixed sleep count. The daemon records the
 *  realpath of the workspace (/var -> /private/var on macOS), so both spellings match.
 *  The wait uses real async sleeps so the event loop — and with it the interrupt handler —
 *  stays responsive for the whole (default 15-minute) attach budget. */
async function awaitAttach(userRoot, daemonId, workspace, pid, timeoutMs, sampleDaemonRss) {
  const lifecycle = daemonLifecyclePath(userRoot, daemonId);
  const spellings = new Set([path.resolve(workspace), realpathSync.native(workspace)]);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastProgressAt = startedAt;
  let pollCount = 0;
  for (;;) {
    // On Windows, PowerShell RSS sampling spawns a ~700ms child; sample periodically during long
    // attaches and once on terminal completion so short golden runs stay fast while still recording peak RSS.
    if (process.platform !== "win32" || (pollCount > 0 && pollCount % 40 === 0)) sampleDaemonRss();
    pollCount += 1;
    const records = readLifecycle(lifecycle);
    const terminal = records.find(
      (record) => TERMINAL_ATTACH_EVENTS.has(record.event) && spellings.has(path.resolve(String(record.rootDir ?? ""))),
    );
    if (terminal) {
      sampleDaemonRss();
      return { outcome: "terminal-record", record: terminal };
    }
    if (!processAlive(pid)) return { outcome: "daemon-exited" };
    const now = Date.now();
    if (now > deadline) return { outcome: "timeout" };
    if (now - lastProgressAt >= PROGRESS_INTERVAL_MS) {
      lastProgressAt = now;
      const latestEvent = records.at(-1)?.event ?? "waiting-for-lifecycle";
      reportProgress(
        `awaitAttach pid=${pid} lastEvent=${latestEvent} (${Math.round((now - startedAt) / 1000)}s elapsed)`,
      );
    }
    await sleep(200);
  }
}

async function awaitDaemonDown(pid, timeoutMs = 300_000) {
  return await withProgressHeartbeat(`awaitDaemonDown pid=${pid}`, async () => {
    const deadline = Date.now() + timeoutMs;
    while (processAlive(pid) && Date.now() < deadline) await sleep(200);
    return !processAlive(pid);
  });
}

/** Sync twin with a tighter cap for the interrupt path: it must not sit in an uninterruptible
 *  wait; if the daemon ignores a clean stop it is left to the owner-pid watchdog. */
function awaitDaemonDownSync(pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (processAlive(pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  return !processAlive(pid);
}

const DIRECT_RUNNER = String.raw`
const { DatabaseSync } = await import("node:sqlite");
const { appendFileSync, statSync } = await import("node:fs");
const path = await import("node:path");
const { pathToFileURL } = await import("node:url");
const toUrl = (p) => pathToFileURL(path.resolve(p)).href;
const record = (step, value) => {
  const line = JSON.stringify({ step, at: new Date().toISOString(), value });
  appendFileSync(OUT_FILE, line + "\n");
  console.log(line);
};
let projection = null;
try {
  const kernel = await import(toUrl(path.join(BUILD_ROOT, "packages/kernel/src/index.ts")));
  const storage = await import(toUrl(path.join(BUILD_ROOT, "packages/storage/src/index.ts")));
  const { readTaskDispatches } = await import(toUrl(path.join(BUILD_ROOT, "packages/daemon/src/daemon-host/dispatch-read.ts")));
  // Record the root the build itself resolves, so the receipt shows the data it read is the data
  // the copy actually holds — not an empty default directory next to it.
  const layout = kernel.resolveHarnessLayout(WORKSPACE);
  record("layout", {
    localRoot: layout.localRoot,
    localRootRelative: path.relative(WORKSPACE, layout.localRoot).split(path.sep).join("/"),
    configPath: layout.configPath ?? null,
    taskProjectionPath: layout.taskProjectionPath,
  });
  const REPLICA_SCHEMA = process.env.OLD_DATA_COPY_REPLICA_SCHEMA || null;
  const store = storage.makeTaskEventReader({ repoId: REPO_ID, rootDir: WORKSPACE });
  record("store-head", store.readHead() ?? null);
  let v4ColdState = null;
  let projectionEventStore = store;
  if (REPLICA_SCHEMA === "fleet-basebackup/v4") {
    const { registerBatchContentReader } = await import(
      toUrl(path.join(BUILD_ROOT, "packages/storage/src/store/content-objects.ts"))
    );
    const resolveV4DeferredColdBlobs = () => {
      if (v4ColdState !== null) return v4ColdState;
      const tracker = storage.createHotSetTracker();
      const ledgerDb = new DatabaseSync(path.join(layout.localRoot, "store/generations/3/ledger.sqlite"), { readOnly: true });
      try {
        for (const row of ledgerDb.prepare("SELECT event_json FROM event ORDER BY revision").iterate()) {
          tracker.observeEvent(JSON.parse(String(row.event_json)));
        }
      } finally {
        ledgerDb.close();
      }
      const { entries, hotCount, coldCount } = tracker.finalize();
      const deferredSizes = new Map();
      let missingHotObjects = 0;
      let presentColdObjects = 0;
      const missingHotSample = [];
      for (const entry of entries) {
        const diskSize = store.readContentBlobSize(entry.sha256);
        if (entry.tier === "cold") {
          if (diskSize === null) deferredSizes.set(entry.sha256, entry.size);
          else presentColdObjects += 1;
        } else if (diskSize === null || diskSize !== entry.size) {
          missingHotObjects += 1;
          if (missingHotSample.length < 5) missingHotSample.push(entry.sha256);
        }
      }
      if (missingHotObjects > 0) {
        throw new Error(
          "fleet-basebackup/v4 replica is missing or has size-mismatched hot object(s) (" +
            missingHotObjects +
            "): " +
            missingHotSample.join(", "),
        );
      }
      v4ColdState = {
        hotObjects: hotCount,
        coldObjects: coldCount,
        presentColdObjects,
        deferredMissingColdObjects: deferredSizes.size,
        missingHotObjects,
        deferredSizes,
        deferredMissesResolved: 0,
      };
      return v4ColdState;
    };
    const readContentBlobSizeWithV4Cold = (sha256) => {
      const diskSize = store.readContentBlobSize(sha256);
      if (diskSize !== null) return diskSize;
      const state = resolveV4DeferredColdBlobs();
      const deferredSize = state.deferredSizes.get(sha256);
      if (deferredSize === undefined) return null;
      state.deferredMissesResolved += 1;
      return deferredSize;
    };
    projectionEventStore = {
      ...store,
      // readContentBlob is never faked: interpreted digests and archived Facts must read real disk bytes.
      readContentBlobSize: readContentBlobSizeWithV4Cold,
      readBatch: (cursor, maxItems) => {
        const batch = store.readBatch(cursor, maxItems);
        if (batch.prefetchContent === undefined) return batch;
        const wrappedPrefetch = (replay) => batch.prefetchContent(replay);
        registerBatchContentReader(wrappedPrefetch, {
          prefetchBytes: (digests) => {
            const map = new Map();
            for (const sha256 of digests) map.set(sha256, store.readContentBlob(sha256));
            return map;
          },
          prefetchSizes: (digests) => {
            const map = new Map();
            for (const sha256 of digests) map.set(sha256, readContentBlobSizeWithV4Cold(sha256));
            return map;
          },
        });
        return { ...batch, prefetchContent: wrappedPrefetch };
      },
    };
  }
  const v4ColdSummary = () => ({
    replicaSchema: REPLICA_SCHEMA,
    scanned: v4ColdState !== null,
    hotObjects: v4ColdState?.hotObjects ?? null,
    coldObjects: v4ColdState?.coldObjects ?? null,
    presentColdObjects: v4ColdState?.presentColdObjects ?? null,
    deferredMissingColdObjects: v4ColdState?.deferredMissingColdObjects ?? 0,
    missingHotObjects: v4ColdState?.missingHotObjects ?? 0,
    deferredMissesResolved: v4ColdState?.deferredMissesResolved ?? 0,
  });
  projection = storage.makeTaskProjection({ rootDir: WORKSPACE, eventStore: projectionEventStore, catchUpLimit: 32 });
  record("attach-catch-up", projection.catchUp?.() ?? "async-only");
  const index = projection.readTaskIndex({ limit: 5 });
  const rows = index.rows ?? [];
  record("task-index", { count: rows.length, hasAnyTask: rows.length > 0 });
  if (rows.length > 0) {
    const dispatches = readTaskDispatches({ projection, rootDir: WORKSPACE, taskId: rows[0].taskId });
    const dispatchRows = dispatches.dispatches ?? dispatches.rows ?? [];
    record("task-dispatches", { count: dispatches.length ?? dispatchRows.length });
  }
  record("event-read", store.queryEvents({ limit: 3 }).map((event) => ({ schema: event.schema, type: event.type, revision: event.workspaceRevision })));
  const activeProjectionPath = projection.path;
  const archivedFactDocuments = () => {
    const db = new DatabaseSync(activeProjectionPath, { readOnly: true });
    try {
      return db.prepare("SELECT fact_id FROM fact WHERE json_extract(row_json,'$.archived')=1 ORDER BY fact_id").all().map(({ fact_id }) => {
        const target = "facts/" + fact_id + ".md";
        const document = projection.readDocument(target).document ?? projection.readDocumentHistory(target).document;
        if (!document) throw new Error("warm/cold archived Fact descriptor is missing: " + target);
        const bytes = store.readContentBlob(document.blobSha256);
        if (!bytes || bytes.byteLength !== document.size || new TextDecoder("utf-8", { fatal: true }).decode(bytes) !== document.body)
          throw new Error("archived Fact content is unreadable: " + target);
        return [target,document.blobSha256,document.size,document.mediaType,document.policyId,document.workspaceRevision];
      });
    } finally { db.close(); }
  };
  const warmArchivedFacts = archivedFactDocuments();
  const identity = statSync(activeProjectionPath);
  record("archived-fact-warm-read", { count: warmArchivedFacts.length, allContentReadable: true,
    projectionIdentity: { dev:identity.dev, ino:identity.ino, birthtimeMs:identity.birthtimeMs } });
  const startedAt = Date.now();
  const rebuilt = projection.rebuild();
  const sourceRevision = store.readHead()?.revision ?? 0;
  record("cold-rebuild-receipt", {
    watermark: rebuilt.watermark,
    sourceRevision,
    stateDigest: rebuilt.stateDigest,
    metrics: rebuilt.metrics,
    elapsedMs: Date.now() - startedAt,
  });
  if (REPLICA_SCHEMA === "fleet-basebackup/v4") record("v4-deferred-cold-blobs", v4ColdSummary());
  const after = projection.readTaskIndex({ limit: 5 });
  record("post-rebuild-task-index", { count: (after.rows ?? []).length, watermark: rebuilt.watermark });
  const coldArchivedFacts = archivedFactDocuments();
  if (JSON.stringify(warmArchivedFacts) !== JSON.stringify(coldArchivedFacts))
    throw new Error("warm upgrade and cold rebuild disagree on archived Fact descriptors");
  record("archived-fact-warm-cold", { warmCount: warmArchivedFacts.length, coldCount: coldArchivedFacts.length, equal: true, allContentReadable: true });
  const quoteIdentifier = (value) => '"' + value.replaceAll('"', '""') + '"';
  const countRows = (db, table) => Number(db.prepare("SELECT COUNT(*) AS count FROM " + quoteIdentifier(table)).get().count);
  const ledgerDb = new DatabaseSync(path.join(layout.localRoot, "store/generations/3/ledger.sqlite"), { readOnly: true });
  try {
    const schemas = ledgerDb.prepare(
      "SELECT json_extract(event_json, '$.schema') AS schema, COUNT(*) AS count FROM event GROUP BY schema ORDER BY schema",
    ).all();
    const documentCounts = ledgerDb
      .prepare(
        "SELECT CASE WHEN path LIKE '%harness.yaml' THEN 'settings' WHEN path LIKE '%vertical.json' THEN 'vertical' END AS surface, COUNT(*) AS count FROM document_head WHERE path LIKE '%harness.yaml' OR path LIKE '%vertical.json' GROUP BY surface ORDER BY surface",
      )
      .all();
    record("persisted-census-ledger", {
      eventRows: countRows(ledgerDb, "event"),
      eventSchemas: schemas.map((row) => ({ schema: row.schema, count: Number(row.count) })),
      documentHeads: countRows(ledgerDb, "document_head"),
      entityDeclarationHeads: countRows(ledgerDb, "entity_declaration_head"),
      settingsAndVerticalDocumentHeads: documentCounts.map((row) => ({ surface: row.surface, count: Number(row.count) })),
    });
  } finally {
    ledgerDb.close();
  }
  const projectionDb = new DatabaseSync(activeProjectionPath, { readOnly: true });
  try {
    const tables = projectionDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => ({ table: row.name, rows: countRows(projectionDb, row.name) }));
    record("persisted-census-projections", {
      tableCount: tables.length,
      tables,
      presetSnapshotRows: tables.find((table) => table.table === "preset_snapshot")?.rows ?? 0,
    });
  } finally {
    projectionDb.close();
  }
} catch (error) {
  record("fatal", { message: String(error instanceof Error ? error.message : error), stack: error instanceof Error ? (error.stack ?? null) : null });
  process.exitCode = 1;
} finally {
  try {
    projection?.close?.();
  } catch (error) {
    console.error(String(error instanceof Error ? error.message : error));
  }
}
`;

async function runDirectEvidence(buildRoot, workspace, tempRoot, env, repoId) {
  const outFile = path.join(tempRoot, "logs", "direct-evidence.jsonl");
  const runnerPath = path.join(tempRoot, "direct-evidence-runner.mjs");
  writeFileSync(
    runnerPath,
    `const OUT_FILE = ${JSON.stringify(outFile)};\nconst BUILD_ROOT = ${JSON.stringify(buildRoot)};\nconst WORKSPACE = ${JSON.stringify(workspace)};\nconst REPO_ID = ${JSON.stringify(repoId)};\n` +
      DIRECT_RUNNER,
    "utf8",
  );
  const timeBinary = existsSync("/usr/bin/time") ? "/usr/bin/time" : null;
  const command = timeBinary ?? process.execPath;
  const args = timeBinary ? [process.platform === "darwin" ? "-l" : "-v", process.execPath, runnerPath] : [runnerPath];
  const result = await run(command, args, { env, cwd: tempRoot });
  const steps = existsSync(outFile)
    ? readFileSync(outFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return {
    status: result.status,
    steps,
    peakRssBytes: timeBinary ? parsePeakRssBytes(result.stderr ?? "") : null,
    stderr: result.stderr ?? "",
  };
}

function boundedRm(target) {
  const resolved = path.resolve(target);
  rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

export function resolveTempParent(explicitTempRoot) {
  const resolved = path.resolve(explicitTempRoot ?? tmpdir());
  if (explicitTempRoot) mkdirSync(resolved, { recursive: true });
  return resolved;
}

export async function cleanupTempRoot(target, tempParent = tmpdir()) {
  const resolved = path.resolve(target);
  const resolvedParent = path.resolve(tempParent);
  if (
    !isInsideDir(resolvedParent, resolved) ||
    dirnameCrossPlatform(resolved) !== resolvedParent ||
    !path.basename(resolved).startsWith("ha-oldcopy-")
  )
    throw new Error(`refusing to remove outside an owned ha-oldcopy temp root: ${resolved}`);
  const code =
    "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });";
  await withProgressHeartbeat("temp-cleanup", () => runText(process.execPath, ["-e", code, resolved]));
}

/** Remove only expired ha-oldcopy roots created by this version. A live owner pid always wins
 *  over age. Legacy directories without an embedded owner pid are left for inspection. */
export function cleanupStaleTempRoots({ now = Date.now(), tempDir = tmpdir(), maxAgeMs = STALE_TEMP_AGE_MS } = {}) {
  const removed = [];
  for (const entry of readdirSync(tempDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("ha-oldcopy-")) continue;
    const target = path.resolve(tempDir, entry.name);
    if (dirnameCrossPlatform(target) !== path.resolve(tempDir)) continue;
    const ownerPid = Number(/^ha-oldcopy-(\d+)-/u.exec(entry.name)?.[1]);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0) continue;
    if (now - statSync(target).birthtimeMs < maxAgeMs || processAlive(ownerPid)) continue;
    boundedRm(target);
    removed.push(target);
  }
  return removed;
}

export async function main(argv, session = {}) {
  const args = parseArgs(argv);
  const tempParent = resolveTempParent(args.tempRoot);
  const staleTempRoots = cleanupStaleTempRoots({ tempDir: tempParent });
  const label = `ha-oldcopy-${process.pid}-${randomBytes(4).toString("hex")}`;
  const tempRoot = mkdtempSync(path.join(tempParent, `${label}-`));
  const sourceRoot =
    args.tier === "golden" && !args.source && !args.reuseWorkspace
      ? path.join(tempRoot, "golden-source")
      : resolveSourceRoot(args.source);
  const daemonId = `oldcopy-${randomBytes(4).toString("hex")}`;
  const userRoot = path.join(tempRoot, "user-root");
  mkdirSync(path.join(tempRoot, "logs"), { recursive: true });
  const receipt = {
    schema: "old-data-copy-evidence/v1",
    tier: args.tier,
    at: new Date().toISOString(),
    ok: false,
    source: { root: sourceRoot, repository: null, identity: null },
    build: null,
    copy: null,
    attach: null,
    reads: null,
    coldRebuild: null,
    census: null,
    mediumSubmission: null,
    peakRss: null,
    failures: [],
  };
  let daemonStopReceipt = null;
  let daemonHandle = null;
  const env = forensicEnv(process.env);
  session.tempRoot = tempRoot;
  session.keep = args.keep;
  session.timeoutMs = args.timeoutMs;
  session.startedAt = Date.now();
  session.staleTempRoots = staleTempRoots;
  session.env = env;
  session.daemonHandle = null;
  const timeout = session.abort
    ? setTimeout(() => session.abort("SIGTERM", `timed out after ${args.timeoutMs}ms`), args.timeoutMs)
    : null;
  // Any error between start and the in-flow stop must not leak a detached daemon holding a
  // socket inside the temp root we are about to delete.
  const stopDaemonBestEffort = async () => {
    if (daemonHandle === null || !processAlive(daemonHandle.pid)) return;
    try {
      const stopped = interpretCli(
        await run(
          process.execPath,
          [buildCliEntry(daemonHandle.buildRoot), "--root", daemonHandle.workspace, "--json", "daemon", "stop"],
          buildCliOptions(env, daemonHandle.workspace, daemonHandle),
        ),
      );
      let effectiveStop = stopped;
      if (effectiveStop.receipt?.ok !== true && processAlive(daemonHandle.pid)) {
        effectiveStop = cliSync(
          daemonHandle.buildRoot,
          ["daemon", "stop", "--daemon-id", daemonHandle.daemonId],
          env,
          daemonHandle.workspace,
          daemonHandle,
        );
      }
      if (effectiveStop.receipt?.ok !== true && processAlive(daemonHandle.pid)) {
        effectiveStop = cliSync(
          daemonHandle.buildRoot,
          ["daemon", "stop", "--daemon-id", daemonHandle.daemonId, "--force"],
          env,
          daemonHandle.workspace,
          daemonHandle,
        );
      }
      if (daemonStopReceipt === null) daemonStopReceipt = effectiveStop.receipt;
    } catch {
      // The finally block reports the leftover pid; nothing here may mask the primary failure.
    }
    await awaitDaemonDown(daemonHandle.pid);
  };
  try {
    if (process.platform === "win32") {
      const defenderPreflight = await probeWindowsDefenderExclusions({
        userRoot,
        repoRoot: sourceRoot,
        tmpDir: tempParent,
      });
      if (!defenderPreflight.skipped) {
        receipt.windowsDefenderPreflight = defenderPreflight;
        const advisory = formatWindowsDefenderAdvisory(defenderPreflight);
        if (advisory) reportProgress(`windows-defender-preflight: ${advisory}`);
      }
    }
    // 1. Build resolution and daemon dist. A stale dist (older HEAD than the checkout) is
    //    rebuilt here, before anything can run it. When a Windows worktree's workspace links
    //    point outside the worktree (or a historical archive shares our lockfile), mirror an
    //    isolated runnable build under tempRoot so every @harness-anything/* import resolves
    //    inside the build under test without mutating any shared node_modules.
    const resolvedBuild = await resolveBuild(args.build, tempRoot);
    const build = await prepareRunnableBuild(resolvedBuild, tempRoot);
    const { steps: buildSteps, head } = await ensureDaemonDist(build.root, build.head);
    if (head) env.HARNESS_BUILD_COMMIT = head;
    // 2. Snapshot (or reuse a kept workspace for negative-control arms on the same copy). The
    //    copy keeps the ledger's own identity: registering it under a different id makes attach
    //    reject the copy's activation certificate, which would be a fact about the harness's
    //    registry, not about the data under review.
    let workspace;
    if (args.reuseWorkspace) {
      workspace = path.resolve(args.reuseWorkspace);
      const reused = copyLayout(workspace);
      if (!existsSync(path.join(reused.localRoot, "store")))
        throw new Error(`--reuse-workspace has no ${reused.localRootRelative}/store: ${workspace}`);
      receipt.copy = { reused: args.reuseWorkspace, sourceRevision: null, localRootRelative: reused.localRootRelative };
    } else {
      if (args.tier === "golden" && !args.source) {
        const goldenStartedAt = Date.now();
        const golden = generateGoldenOldDataSnapshot(sourceRoot);
        receipt.source.goldenProfile = {
          profileVersion: golden.profileVersion,
          eventCount: golden.eventCount,
          schemaCount: golden.schemaCount,
          archivedFactCount: golden.archivedFactCount,
          migrationsApplied: golden.migrationsApplied,
          generatedMs: Date.now() - goldenStartedAt,
        };
      }
      workspace = path.join(tempRoot, "ws");
      receipt.copy = { reused: null, ...(await snapshotRepository(sourceRoot, workspace)) };
    }
    const identity = copyRepoId(workspace);
    receipt.source.repository = identity.repoId;
    receipt.source.identity = {
      certificate: path.relative(workspace, identity.certificate).split(path.sep).join("/"),
      activationRevision: identity.activationRevision,
    };
    if (!isInsideDir(tempParent, workspace))
      throw new Error(`workspace must live under the configured temp dir (${tempParent}), got ${workspace}`);
    if (args.coldAttach) {
      const cacheDir = path.join(copyLayout(workspace).localRoot, "cache");
      const cacheTargets = existsSync(cacheDir)
        ? readdirSync(cacheDir).filter(
            (entry) => entry === "task.sqlite" || /^task\.v[1-9][0-9]*\.sqlite$/u.test(entry),
          )
        : ["task.sqlite"];
      for (const fileName of cacheTargets.length > 0 ? cacheTargets : ["task.sqlite"]) {
        const projectionPath = path.join(cacheDir, fileName);
        for (const suffix of ["", "-wal", "-shm"])
          rmSync(`${projectionPath}${suffix}`, { force: true, maxRetries: 5, retryDelay: 20 });
      }
      receipt.copy.coldAttach = true;
      receipt.copy.steps ??= [];
      receipt.copy.steps.push({
        item: "cache/task.sqlite",
        method: "removed before attach for cold projection",
        discarded: true,
      });
    }
    const daemonCliOptions = buildCliOptions(env, workspace, {
      userRoot,
      daemonId,
      attachTimeoutMs: args.attachTimeoutMs,
    });
    receipt.build = {
      requested: build.requested,
      root: build.requestedRoot,
      ...(build.isolatedMirror && build.root !== build.requestedRoot ? { runnableRoot: build.root } : {}),
      sourceArchive: build.sourceArchive,
      headCommit: head,
      prepared: buildSteps,
    };
    // 3. Isolated daemon: fresh user root and daemon id hash to their own socket, so the
    //    production daemon's endpoint namespace is untouched by construction.
    const started = interpretCli(
      await run(
        process.execPath,
        [buildCliEntry(build.root), "--root", workspace, "--json", "daemon", "start", "--service"],
        daemonCliOptions,
      ),
    );
    writeFileSync(path.join(tempRoot, "logs", "daemon-start.txt"), started.stdout + started.stderr, "utf8");
    if (!started.receipt?.ok) {
      receipt.failures.push({ phase: "daemon-start", raw: started.stdout + started.stderr });
      throw new Error("daemon start failed; see failures[0].raw");
    }
    // The start receipt carries entry ("dist"/"source") at its top level and the build ids
    // inside .build; both belong in the evidence receipt's build section.
    receipt.build = {
      ...receipt.build,
      ...started.receipt.build,
      entry: started.receipt.entry,
      pid: started.receipt.pid,
      daemonId,
    };
    // The invariant behind "the build the receipt names is the build that ran": the daemon's
    // own commit stamp and the loaded dist marker are two independent sources that must agree
    // no matter how the dist was provisioned. (Both are null/absent only in a tree with no git,
    // where there is nothing to compare.)
    if (
      typeof receipt.build.headCommit === "string" &&
      typeof receipt.build.loadedBuildId === "string" &&
      receipt.build.headCommit !== receipt.build.loadedBuildId
    )
      receipt.failures.push({
        phase: "build-identity",
        message: `selected build commit ${receipt.build.headCommit} but the loaded dist is ${receipt.build.loadedBuildId}`,
      });
    const pid = started.receipt.pid;
    daemonHandle = { pid, userRoot, daemonId, buildRoot: build.root, workspace };
    session.daemonHandle = daemonHandle;
    let daemonPeakRss = process.platform === "win32" ? 0 : (processRssBytes(pid) ?? 0);
    const sampleDaemonRss = () => {
      const rss = processRssBytes(pid);
      if (rss !== null && rss > daemonPeakRss) daemonPeakRss = rss;
    };
    // 4. Register the copy; attach is the daemon's own opening path.
    const registered = interpretCli(
      await run(
        process.execPath,
        [
          buildCliEntry(build.root),
          "--root",
          workspace,
          "--json",
          "daemon",
          "repo",
          "register",
          "--repo-id",
          receipt.source.repository,
          "--root",
          workspace,
        ],
        daemonCliOptions,
      ),
    );
    writeFileSync(
      path.join(tempRoot, "logs", "daemon-repo-register.txt"),
      registered.stdout + registered.stderr,
      "utf8",
    );
    if (!registered.receipt?.ok) {
      receipt.failures.push({ phase: "daemon-repo-register", raw: registered.stdout + registered.stderr });
      throw new Error("daemon repo register failed; see failures[0].raw");
    }
    const awaited = await awaitAttach(userRoot, daemonId, workspace, pid, args.attachTimeoutMs, sampleDaemonRss);
    const status = interpretCli(
      await run(
        process.execPath,
        [buildCliEntry(build.root), "--root", workspace, "--json", "daemon", "status"],
        daemonCliOptions,
      ),
    );
    writeFileSync(path.join(tempRoot, "logs", "daemon-status.txt"), status.stdout + status.stderr, "utf8");
    const repoStatus = (status.receipt?.repos ?? [])[0] ?? null;
    // This daemon id is exclusive to the run, so every repo_attach_* record in its lifecycle
    // belongs to this workspace; intermediate records (a hit attach budget that later
    // completed, a discarded attempt) are evidence too, not noise.
    const history = readLifecycle(daemonLifecyclePath(userRoot, daemonId)).filter((record) =>
      String(record.event ?? "").startsWith("repo_attach"),
    );
    receipt.attach = {
      outcome: awaited.outcome,
      record: awaited.record ?? null,
      history,
      daemonStatusRepo: repoStatus,
      daemonPeakRssBytes: daemonPeakRss,
      daemonRssMethod: processRssMethod(),
    };
    if (awaited.outcome !== "terminal-record" || awaited.record.event !== "repo_attach_completed")
      receipt.failures.push({
        phase: "attach",
        outcome: awaited.outcome,
        record: awaited.record ?? null,
        daemonStatusRepo: repoStatus,
      });
    if (args.mediumSubmit) {
      try {
        receipt.mediumSubmission = await createAndSubmitMediumEvidenceTask(build.root, workspace, env, {
          userRoot,
          daemonId,
        });
      } catch (error) {
        // A fresh forensic user root has no Keycloak session. Preserve the exact refusal while
        // still collecting direct reads and cold-rebuild evidence from the same attached copy.
        receipt.failures.push({
          phase: "medium-submission",
          message: String(error instanceof Error ? error.message : error),
        });
      }
    }
    // 5. Stop the daemon before the direct phase so the cold rebuild owns its SQLite locks.
    const stopped = interpretCli(
      await run(
        process.execPath,
        [buildCliEntry(build.root), "--root", workspace, "--json", "daemon", "stop"],
        daemonCliOptions,
      ),
    );
    daemonStopReceipt = stopped.receipt;
    if (await awaitDaemonDown(pid)) daemonHandle = null;
    // 6. Direct reads and full cold rebuild through the build's own production functions.
    const directEnv = receipt.copy?.replicaSchema
      ? { ...env, OLD_DATA_COPY_REPLICA_SCHEMA: receipt.copy.replicaSchema }
      : env;
    const direct = await withProgressHeartbeat("direct-evidence+cold-rebuild", () =>
      runDirectEvidence(build.root, workspace, tempRoot, directEnv, receipt.source.repository),
    );
    const byStep = new Map(direct.steps.map((step) => [step.step, step]));
    const observedLayout = byStep.get("layout")?.value ?? null;
    receipt.reads = {
      layout: observedLayout,
      storeHead: byStep.get("store-head")?.value ?? null,
      catchUp: byStep.get("attach-catch-up")?.value ?? null,
      taskIndex: byStep.get("task-index")?.value ?? null,
      taskDispatches: byStep.get("task-dispatches")?.value ?? null,
      events: byStep.get("event-read")?.value ?? null,
    };
    receipt.coldRebuild = byStep.get("cold-rebuild-receipt")?.value ?? null;
    const deferredColdBlobs = byStep.get("v4-deferred-cold-blobs")?.value ?? null;
    if (deferredColdBlobs !== null) receipt.deferredColdBlobs = deferredColdBlobs;
    receipt.archivedFactHistory = byStep.get("archived-fact-warm-cold")?.value ?? null;
    const beforeStep =
      receipt.copy.steps?.find((step) => /^cache\/task\.v[1-9][0-9]*\.sqlite$/u.test(step.item) && step.witness) ??
      receipt.copy.steps?.find((step) => step.item === "cache/task.sqlite" && step.witness) ??
      null;
    const before = beforeStep?.witness ?? null;
    const after = byStep.get("archived-fact-warm-read")?.value?.projectionIdentity ?? null;
    const smoothSeededFromLegacy =
      beforeStep?.item === "cache/task.sqlite" &&
      receipt.reads.catchUp !== null &&
      typeof receipt.reads.catchUp === "object" &&
      receipt.reads.catchUp.metrics?.reducedItems === 0 &&
      receipt.reads.storeHead !== null &&
      before?.watermark === receipt.reads.storeHead.revision;
    receipt.warmProjection = {
      before,
      after,
      preserved:
        !args.coldAttach &&
        before !== null &&
        after !== null &&
        (["dev", "ino", "birthtimeMs"].every((key) => before[key] === after[key]) || smoothSeededFromLegacy),
    };
    receipt.census = {
      ledger: byStep.get("persisted-census-ledger")?.value ?? null,
      projections: byStep.get("persisted-census-projections")?.value ?? null,
    };
    receipt.peakRss = {
      daemonBytes: daemonPeakRss,
      daemonMethod: processRssMethod(),
      rebuildBytes: direct.peakRssBytes,
      rebuildMethod: direct.peakRssBytes === null ? null : "/usr/bin/time maximum resident set size",
    };
    if (byStep.has("fatal")) receipt.failures.push({ phase: "direct-evidence", record: byStep.get("fatal").value });
    // The receipt must not be green about data the build never opened: if the build resolves a
    // different local root than the one the snapshot filled, the reads below came from an empty
    // directory and the run proves nothing.
    if (observedLayout !== null && observedLayout.localRootRelative !== receipt.copy.localRootRelative)
      receipt.failures.push({
        phase: "layout-mismatch",
        message: `build resolved localRoot ${observedLayout.localRootRelative}, snapshot filled ${receipt.copy.localRootRelative}`,
      });
    // The task's own invariant, measured on real data: a renamed local root must never make the
    // default `.harness` appear, not even as an empty directory created by the attach path. It is
    // only an invariant under a rename — the default layout owns `.harness` by definition.
    receipt.copy.defaultHarnessPresent = existsSync(path.join(workspace, ".harness"));
    if (receipt.copy.localRootRelative !== ".harness" && receipt.copy.defaultHarnessPresent)
      receipt.failures.push({ phase: "default-local-root", message: `${workspace}/.harness exists after attach` });
    if (args.tier === "golden") {
      const observedSchemas = new Set((receipt.census?.ledger?.eventSchemas ?? []).map((entry) => entry.schema));
      const missingSchemas = GOLDEN_REQUIRED_EVENT_SCHEMAS.filter((schema) => !observedSchemas.has(schema));
      if (missingSchemas.length > 0)
        receipt.failures.push({
          phase: "golden-coverage",
          message: `golden snapshot missed canonical event schema(s): ${missingSchemas.join(", ")}`,
        });
      if ((receipt.archivedFactHistory?.warmCount ?? 0) < 1)
        receipt.failures.push({
          phase: "golden-coverage",
          message: "golden snapshot must exercise at least one archived Fact for warm/cold parity",
        });
      if (!args.coldAttach && receipt.warmProjection?.preserved !== true)
        receipt.failures.push({
          phase: "golden-coverage",
          message: "golden warm projection was not preserved across daemon attach",
        });
    }
    const rebuild = receipt.coldRebuild;
    receipt.ok =
      receipt.failures.length === 0 &&
      receipt.attach?.outcome === "terminal-record" &&
      receipt.attach?.record?.event === "repo_attach_completed" &&
      receipt.archivedFactHistory?.equal === true &&
      rebuild !== null &&
      rebuild.watermark === rebuild.sourceRevision;
    receipt.copy.sourceRevision = receipt.reads.storeHead?.revision ?? rebuild?.sourceRevision ?? null;
  } catch (error) {
    receipt.failures.push({ phase: "orchestrator", message: String(error instanceof Error ? error.message : error) });
  } finally {
    await stopDaemonBestEffort();
    receipt.cleanup = {
      kept: args.keep,
      tempRoot,
      daemonStopped: daemonStopReceipt?.ok === true,
      staleOrphansRemoved: staleTempRoots.length,
    };
  }
  // Raw evidence files move to --out before the temp root goes away; the receipt itself is
  // printed last so even a cleanup failure is part of it.
  if (args.out) {
    mkdirSync(path.resolve(args.out), { recursive: true });
    for (const name of ["daemon-start.txt", "daemon-repo-register.txt", "daemon-status.txt", "direct-evidence.jsonl"]) {
      const from = path.join(tempRoot, "logs", name);
      if (existsSync(from)) copyFileSync(from, path.join(args.out, name));
    }
    const lifecycle = daemonLifecyclePath(userRoot, daemonId);
    if (existsSync(lifecycle)) copyFileSync(lifecycle, path.join(args.out, "daemon-lifecycle.jsonl"));
  }
  if (!args.keep) {
    try {
      await cleanupTempRoot(tempRoot, tempParent);
    } catch (error) {
      receipt.failures.push({ phase: "temp-cleanup", message: String(error instanceof Error ? error.message : error) });
      receipt.ok = false;
    }
  } else console.error(`kept temp root: ${tempRoot}`);
  const receiptText = JSON.stringify(receipt, null, 2);
  console.log(receiptText);
  if (args.out) writeFileSync(path.join(args.out, "old-data-copy-evidence-receipt.json"), `${receiptText}\n`, "utf8");
  if (timeout) clearTimeout(timeout);
  return receipt.ok ? 0 : 1;
}

/** The interrupt path owns the same cleanup contract as the normal exit, executed
 *  synchronously from the signal handler: kill tracked child groups first (they write into
 *  the temp root), stop the isolated daemon, delete the temporary build archive and
 *  temp root, exit non-zero without printing a receipt. A signal before the temp root exists
 *  finds the session empty and just exits. */
export function installInterruptHandlers(session) {
  let interrupted = false;
  const handler = (signal, reason = null) => {
    const abortReason = typeof reason === "string" && reason.length > 0 ? reason : null;
    const exitCode = abortReason ? 124 : signal === "SIGINT" ? 130 : 143;
    if (interrupted) process.exit(exitCode);
    interrupted = true;
    for (const child of liveChildren) killChildTree(child);
    const notes = [];
    const handle = session.daemonHandle;
    if (handle && processAlive(handle.pid)) {
      try {
        cliSync(
          handle.buildRoot,
          ["daemon", "stop", "--daemon-id", handle.daemonId],
          session.env,
          handle.workspace,
          handle,
        );
        if (awaitDaemonDownSync(handle.pid)) notes.push("daemon stopped");
        else notes.push(`daemon pid ${handle.pid} left to the owner-pid watchdog`);
      } catch {
        notes.push(`daemon pid ${handle.pid} left to the owner-pid watchdog`);
      }
    }
    if (session.tempRoot) {
      try {
        boundedRm(session.tempRoot);
        notes.push(`temp root removed: ${session.tempRoot}`);
      } catch (error) {
        notes.push(`temp root removal failed: ${String(error instanceof Error ? error.message : error)}`);
      }
    }
    console.error(`${abortReason ?? `interrupted by ${signal}`}: ${notes.join("; ")}`);
    process.exit(exitCode);
  };
  session.abort = handler;
  // Node passes (signal, signalCode) to signal listeners; wrap so the numeric signalCode
  // is never mistaken for a timeout reason.
  process.on("SIGINT", () => handler("SIGINT"));
  process.on("SIGTERM", () => handler("SIGTERM"));
}

// Node resolves the invoked entry through realpath (the isolated test snapshot reaches this
// file through symlinks), so both sides are compared after realpath or a symlinked invocation
// would silently skip main and exit 0.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const session = {};
  installInterruptHandlers(session);
  const result = await main(process.argv.slice(2), session);
  process.exitCode = result;
}
