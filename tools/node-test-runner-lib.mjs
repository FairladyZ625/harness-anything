import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { parseToolOptions, runNodeTestsCommand, toolOption, toolValue, toolValues } from "./tool-command-contract.mjs";

export function parseRunnerArgs(args) {
  const parsed = parseToolOptions(runNodeTestsCommand, args);
  if (parsed.help) return { help: true };
  const options = {
    tier: toolValue(parsed, "--tier") ?? toolOption(runNodeTestsCommand, "--tier").defaultValue,
    list: parsed.booleans.has("--list"),
    slowThresholdMs: Number(
      toolValue(parsed, "--slow-threshold-ms") ?? toolOption(runNodeTestsCommand, "--slow-threshold-ms").defaultValue,
    ),
    slowLimit: Number(
      toolValue(parsed, "--slow-limit") ?? toolOption(runNodeTestsCommand, "--slow-limit").defaultValue,
    ),
    concurrency: optionalNumber(toolValue(parsed, "--concurrency")),
    shard: toolValue(parsed, "--shard"),
    coverage: toolValue(parsed, "--coverage"),
    prefixes: toolValues(parsed, "--prefix").map(normalizeTestPrefix),
    files: toolValues(parsed, "--file").map(normalizeTestFile),
  };
  return options;
}

function parseTestPartition(partitionValue) {
  if (partitionValue === undefined || partitionValue === "") return null;
  const match = /^(\d+)\/(\d+)$/u.exec(String(partitionValue));
  if (!match) throw new Error(`HARNESS_TEST_PARTITION must be <index>/<count>, got ${partitionValue}`);
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count || count < 2)
    throw new Error(`HARNESS_TEST_PARTITION must use an index from 1 to count (got ${partitionValue})`);
  return { index, count };
}

/** Decide whether a zero-based discovered test ordinal belongs to a CI partition. */
export function testOrdinalInPartition(ordinal, partitionValue, partitionAssignments = undefined) {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0)
    throw new Error("test ordinal must be a non-negative safe integer");
  const partition = parseTestPartition(partitionValue);
  if (partition === null) return true;
  if (partitionAssignments !== undefined) {
    if (!Array.isArray(partitionAssignments) || ordinal >= partitionAssignments.length)
      throw new Error("partition assignments must cover this test ordinal");
    if (
      partitionAssignments.some(
        (assignment) => !Number.isSafeInteger(assignment) || assignment < 1 || assignment > partition.count,
      )
    )
      throw new Error("partition assignments must be integers within the partition count");
    return partitionAssignments[ordinal] === partition.index;
  }
  return ordinal % partition.count === partition.index - 1;
}

/** Select one deterministic CI partition from a tier's discovered files. */
export function partitionTestFiles(
  files,
  partitionValue,
  sharedFiles = [],
  { strategy = "ordinal", weightOverrides = {}, defaultWeightMs = 10_000 } = {},
) {
  const partition = parseTestPartition(partitionValue);
  if (partition === null) return [...files];
  const shared = new Set(sharedFiles);
  if (strategy === "ordinal") {
    return files.filter((file, fileIndex) => shared.has(file) || fileIndex % partition.count === partition.index - 1);
  }
  if (strategy !== "measured") throw new Error(`unknown test partition strategy: ${strategy}`);

  const partitions = Array.from({ length: partition.count }, (_, index) => ({ index, files: [], weightMs: 0 }));
  const weightedFiles = files
    .filter((file) => !shared.has(file))
    .map((file) => {
      const weightMs = weightOverrides[file] ?? defaultWeightMs;
      if (!Number.isFinite(weightMs) || weightMs <= 0) throw new Error(`invalid test file weight: ${file}`);
      return { file, weightMs };
    })
    .sort((left, right) => right.weightMs - left.weightMs || left.file.localeCompare(right.file));

  for (const entry of weightedFiles) {
    const lightest = [...partitions].sort(
      (left, right) => left.weightMs - right.weightMs || left.index - right.index,
    )[0];
    lightest.files.push(entry.file);
    lightest.weightMs += entry.weightMs;
  }

  // A shared file owns its scenario selection and needs to start even if other files fill the pool.
  return [...files.filter((file) => shared.has(file)), ...partitions[partition.index - 1].files];
}

export function coverageReporterArgs(coveragePath) {
  return coveragePath === undefined
    ? []
    : ["--experimental-test-coverage", "--test-reporter=lcov", `--test-reporter-destination=${coveragePath}`];
}

function optionalNumber(value) {
  return value === undefined ? undefined : Number(value);
}

function normalizeTestPrefix(value) {
  return value.endsWith("/") ? value : `${value}/`;
}

function normalizeTestFile(value) {
  return value;
}

export function selectTestFiles(testFiles, manifest, tier) {
  const validation = validateManifest(testFiles, manifest);
  if (validation.errors.length > 0) {
    return { files: [], errors: validation.errors };
  }

  if (tier === "all") {
    return { files: testFiles, errors: [] };
  }

  return { files: [...manifest[tier]].sort(), errors: [] };
}

export function filterTestFilesByPrefixes(files, prefixes) {
  if (prefixes.length === 0) return [...files];
  return files.filter((file) => prefixes.some((prefix) => file.startsWith(prefix)));
}

export function filterTestFilesByNames(files, names) {
  if (names.length === 0) return [...files];
  const selected = new Set(names);
  return files.filter((file) => selected.has(file));
}

export function excludeTestFilesByNames(files, excludedNames) {
  if (excludedNames.length === 0) return [...files];
  const excluded = new Set(excludedNames);
  return files.filter((file) => !excluded.has(file));
}

export function validateManifest(testFiles, manifest) {
  const actual = new Set(testFiles);
  const seen = new Map();
  const errors = [];

  for (const [tier, files] of Object.entries(manifest)) {
    for (const file of files) {
      if (!actual.has(file)) {
        errors.push(`test tier manifest references missing file: ${tier}: ${file}`);
      }
      const previous = seen.get(file);
      if (previous !== undefined) {
        errors.push(`test file appears in multiple tiers: ${file} (${previous}, ${tier})`);
      }
      seen.set(file, tier);
    }
  }

  for (const file of testFiles) {
    if (!seen.has(file)) {
      errors.push(`test file missing from tier manifest: ${file}`);
    }
  }

  return { errors };
}

/**
 * Resolve the effective `--test-concurrency` value.
 *
 * Precedence: explicit `--concurrency` flag wins; then `HARNESS_TEST_CONCURRENCY`
 * env; then, only in a non-CI environment, a fixed per-session budget of two.
 * In CI (`env.CI` set) with no explicit signal, we return
 * `undefined` so node --test keeps its own default (cores-1) — CI runners are
 * sized for it and we must not change CI test semantics.
 *
 * @param {object} params
 * @param {number|undefined} params.flagConcurrency parsed `--concurrency` value
 * @param {string|undefined} params.envConcurrency raw `HARNESS_TEST_CONCURRENCY`
 * @param {boolean} params.isCi whether this is a CI environment
 * @returns {number|undefined} concurrency to pass, or undefined for node default
 */
export function resolveTestConcurrency({ flagConcurrency, envConcurrency, isCi }) {
  if (flagConcurrency !== undefined && Number.isInteger(flagConcurrency) && flagConcurrency > 0) {
    return flagConcurrency;
  }

  if (envConcurrency !== undefined && envConcurrency !== "") {
    const parsed = Number.parseInt(envConcurrency, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }

  if (isCi) {
    return undefined;
  }

  return 2;
}

export function parseCompletedTestLine(line) {
  const normalized = stripAnsi(line).trim();
  const match = normalized.match(/^✔ (.+) \((\d+(?:\.\d+)?)ms\)$/u);
  if (match === null) return null;
  return { name: match[1], durationMs: Number(match[2]) };
}

export function stripAnsi(value) {
  return value.replace(/\u001B\[[0-9;]*m/gu, "");
}

export function collectSlowTests(output, thresholdMs) {
  return output
    .split(/\r?\n/u)
    .map(parseCompletedTestLine)
    .filter((entry) => entry !== null && entry.durationMs >= thresholdMs)
    .sort((left, right) => right.durationMs - left.durationMs);
}

export function formatSlowTestSummary(slowTests, thresholdMs, limit) {
  const visible = slowTests.slice(0, limit);
  if (visible.length === 0) {
    return `Slow test summary: no tests at or above ${thresholdMs}ms.`;
  }

  return [
    `Slow test summary: top ${visible.length} tests at or above ${thresholdMs}ms`,
    ...visible.map((test, index) => `${index + 1}. ${test.durationMs.toFixed(3)}ms ${test.name}`),
  ].join("\n");
}

// The CLI launches the daemon from packages/daemon/dist, never from packages/daemon/src, so a
// test that runs the CLI measures that build. Such a test has to name the CLI entry to run it,
// in its own text or in a test-support file it imports; production sources are not followed.
const cliEntryPattern = /cli\/(?:src\/index\.ts|dist\/cli\/src\/index\.js)/u;
const relativeImportPattern = /(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+\.(?:ts|mjs|js))["']/gu;

export function runsCliEntry(files, readSource) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return false;
    seen.add(file);
    const source = readSource(file);
    if (source === undefined) return false;
    if (cliEntryPattern.test(source)) return true;
    return [...source.matchAll(relativeImportPattern)]
      .map((match) => posix.normalize(posix.join(posix.dirname(file), match[1])))
      .filter((imported) => !/(?:^|\/)src\//u.test(imported))
      .some(visit);
  };
  return files.some(visit);
}

/**
 * Build once when the marker the build writes last is missing or older than any build input.
 * Two runs in one checkout share the output directory, so the build is serialized on a lock
 * file holding its owner's pid; a lock whose owner is gone is taken over.
 * Only a linked worktree is rebuilt. The main checkout's build is the one the resident daemon
 * runs from, and replacing it restarts that daemon on whatever the tree holds, committed or not.
 * @returns {"fresh"|"built"|"stale"}
 */
export function ensureFreshBuild({ checkoutRoot, markerPath, lockPath, listInputs, build }) {
  if (!buildIsStale(markerPath, listInputs())) return "fresh";
  if (!isLinkedWorktree(checkoutRoot)) return "stale";
  mkdirSync(dirname(lockPath), { recursive: true });
  while (!tryAcquireBuildLock(lockPath)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  try {
    // The run that held the lock may have built exactly what this one was about to.
    if (!buildIsStale(markerPath, listInputs())) return "fresh";
    build();
    return "built";
  } finally {
    rmSync(lockPath, { force: true });
  }
}

// Git gives a linked worktree a .git file pointing at the main checkout's directory.
function isLinkedWorktree(checkoutRoot) {
  return statSync(resolve(checkoutRoot, ".git"), { throwIfNoEntry: false })?.isFile() === true;
}

function buildIsStale(markerPath, inputs) {
  const builtAt = statSync(markerPath, { throwIfNoEntry: false })?.mtimeMs;
  // No input list means the lister itself failed; the build reports why.
  if (builtAt === undefined || inputs === undefined) return true;
  return inputs.some((input) => (statSync(input, { throwIfNoEntry: false })?.mtimeMs ?? 0) > builtAt);
}

function tryAcquireBuildLock(lockPath) {
  // Linking a file that already holds the pid makes the lock appear with its owner in one step.
  const claim = `${lockPath}.${process.pid}`;
  writeFileSync(claim, `${process.pid}\n`);
  try {
    linkSync(claim, lockPath);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  } finally {
    rmSync(claim, { force: true });
  }
  if (!buildLockOwnerAlive(lockPath)) rmSync(lockPath, { force: true });
  return false;
}

function buildLockOwnerAlive(lockPath) {
  let owner;
  try {
    owner = Number(readFileSync(lockPath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return true;
  }
  if (!Number.isSafeInteger(owner) || owner <= 0) return false;
  try {
    process.kill(owner, 0);
    return true;
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
    return false;
  }
}

/**
 * The environment every test child runs with: a private home directory plus the daemon route the
 * worker injected, removed.
 *
 * Dropping HARNESS_DAEMON_USER_ROOT alone is not isolation: every resolver that reads it falls back
 * to `<home>/.harness`, and every fixture that omits `--user-root` does too, so a test daemon lands in
 * the operator's real user root and keeps the checkout's dist entry it was launched from. Moving HOME
 * into the run's own temporary directory makes the fallback value private as well; the route is still
 * dropped because the worker's socket belongs to another daemon.
 */
export function testChildEnvironment({ parent, temporaryRoot, variableNames, forwardPartition = false }) {
  const environment = {
    ...parent,
    HARNESS_TEST_TEMP_ROOT: temporaryRoot,
    HOME: temporaryRoot,
    USERPROFILE: temporaryRoot,
  };
  for (const name of variableNames) delete environment[name];
  if (
    forwardPartition &&
    parent.HARNESS_TEST_PARTITION_TEST_CHILD !== "1" &&
    parent.HARNESS_TEST_PARTITION !== undefined
  ) {
    environment.HARNESS_TEST_PARTITION = parent.HARNESS_TEST_PARTITION;
    environment.HARNESS_TEST_PARTITION_SHARED_FILES = parent.HARNESS_TEST_PARTITION_SHARED_FILES ?? "";
    environment.HARNESS_TEST_PARTITION_TEST_CHILD = "1";
  } else {
    // The partition is owned by the current runner's tier selection. A test file may launch a
    // nested runner, whose complete tier must stay intact; its child processes do not inherit the
    // outer partition either.
    delete environment.HARNESS_TEST_PARTITION;
    delete environment.HARNESS_TEST_PARTITION_SHARED_FILES;
    delete environment.HARNESS_TEST_PARTITION_TEST_CHILD;
  }
  return environment;
}

/** Shared observation semantics for Node and Vitest; summaries count JSON-escaped UTF-8 bytes. */
export function boundedCiSummary(text) {
  let summary = "";
  for (const character of text) {
    const next = summary + character;
    if (new TextEncoder().encode(JSON.stringify(next).slice(1, -1)).length > 256) return { summary, truncated: true };
    summary = next;
  }
  return { summary, truncated: false };
}

/**
 * Parse a delimiter-separated list of changed repository paths (e.g. HARNESS_PR_CHANGED_FILES).
 * Returns null when unset or empty so callers can distinguish "no diff scope" from "empty diff".
 */
export function parseChangedFilesList(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (trimmed === "") return null;
  const files = new Set();
  for (const entry of trimmed.split(/[\r\n,\0]+/u)) {
    const normalized = entry.trim().replaceAll("\\", "/");
    if (normalized !== "") files.add(normalized);
  }
  return files.size > 0 ? files : null;
}

/**
 * Partition integration-budget overruns into blocking (file touched in PR) vs warning-only
 * (inherited weight drift in untouched files, or when no changed-files list is provided).
 */
export function partitionIntegrationWeightOverruns(overruns, changedFilesRaw) {
  const changedSet = parseChangedFilesList(changedFilesRaw);
  if (changedSet === null) {
    return { blocking: [], warnings: [...overruns] };
  }
  const blocking = [];
  const warnings = [];
  for (const overrun of overruns) {
    if (changedSet.has(overrun.file)) blocking.push(overrun);
    else warnings.push(overrun);
  }
  return { blocking, warnings };
}

export function formatIntegrationBudgetMessage(overrun) {
  return `[integration-budget] ${overrun.file} took ${overrun.durationMs}ms against a declared weight of ${overrun.declaredMs}ms. Record its measured duration in tools/integration-test-weights.json (the shard budget sums those weights), or make it cheaper.`;
}

// Windows runners execute SQLite/Git/ConPTY integration files slower than Ubuntu; raising
// marked per-file timeouts below this floor (unless HARNESS_TEST_FILE_TIMEOUT_MS was explicitly
// set by the caller) keeps healthy 160-210s Windows integration files from hitting premature
// stall reports or watchdogs.
export const WINDOWS_TEST_FILE_TIMEOUT_FLOOR_MS = 300_000;

/**
 * Plan per-file watchdog deadlines and stall-report delays without letting one short-marked file
 * shrink the stall-report threshold of unrelated files in the same shard.
 */
export function planTestFileTimeouts({
  files,
  testFileTimeouts,
  defaultTestTimeoutMs,
  explicitTestTimeoutEnv = false,
  unboundedAllowed = false,
  platform = process.platform,
}) {
  const applyWindowsFloor = platform === "win32" && !explicitTestTimeoutEnv;
  const selectedFileTimeouts = new Map();
  const finiteTestTimeouts = [];
  const defaultStallMs = Math.max(1_000, Math.floor(defaultTestTimeoutMs * 0.9));
  const stallReportFileMs = {};
  for (const file of files) {
    const marked = testFileTimeouts[file];
    let fileTestTimeoutMs =
      marked === undefined || (marked === "none" && !unboundedAllowed) ? defaultTestTimeoutMs : marked;
    if (applyWindowsFloor && fileTestTimeoutMs !== "none" && fileTestTimeoutMs < WINDOWS_TEST_FILE_TIMEOUT_FLOOR_MS) {
      fileTestTimeoutMs = WINDOWS_TEST_FILE_TIMEOUT_FLOOR_MS;
    }
    selectedFileTimeouts.set(file, fileTestTimeoutMs);
    if (fileTestTimeoutMs === "none") {
      stallReportFileMs[file] = 0;
    } else {
      finiteTestTimeouts.push(fileTestTimeoutMs);
      const fileStallMs = Math.max(1_000, Math.floor(fileTestTimeoutMs * 0.9));
      if (fileStallMs !== defaultStallMs) {
        stallReportFileMs[file] = fileStallMs;
      }
    }
  }
  const fileTimeoutMs = finiteTestTimeouts.length > 0 ? Math.min(...finiteTestTimeouts) : defaultTestTimeoutMs;
  const stallReportMs = finiteTestTimeouts.length === 0 ? undefined : defaultStallMs;
  return {
    selectedFileTimeouts,
    finiteTimeouts: finiteTestTimeouts,
    fileTimeoutMs,
    stallReportMs,
    stallReportFileMs,
  };
}
