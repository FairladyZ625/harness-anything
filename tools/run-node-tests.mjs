#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { integrationWeightOverruns, selectIntegrationShardFiles } from "./integration-test-shards.mjs";
import {
  collectSlowTests,
  coverageReporterArgs,
  excludeTestFilesByNames,
  ensureFreshBuild,
  filterTestFilesByNames,
  filterTestFilesByPrefixes,
  formatIntegrationBudgetMessage,
  formatSlowTestSummary,
  parseRunnerArgs,
  partitionIntegrationWeightOverruns,
  partitionTestFiles,
  planTestFileTimeouts,
  resolveTestConcurrency,
  runsCliEntry,
  selectTestFiles,
  testChildEnvironment,
} from "./node-test-runner-lib.mjs";
import { discoverTestFileTimeouts, discoverTestTierManifest } from "./test-tier-manifest.mjs";
import { renderToolHelp, runNodeTestsCommand } from "./tool-command-contract.mjs";
import { readTestQuarantine } from "./test-quarantine.mjs";
import { createWallClockReceipt, renderWallClockReceipt } from "./wall-clock-receipt.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const inheritedTaskStart = Number(process.env.HA_TASK_STARTED_AT_EPOCH_MS),
  taskStartedAt = Number.isFinite(inheritedTaskStart) && inheritedTaskStart > 0 ? inheritedTaskStart : Date.now(),
  wallClock = createWallClockReceipt(undefined, undefined, taskStartedAt);
const DEFAULT_TEST_FILE_TIMEOUT_MS = 900_000;
const DEFAULT_STDIO_CLOSE_GRACE_MS = 2_000;
const PROCESS_TREE_KILL_GRACE_MS = 1_000;
const CONCURRENCY_DISABLED = 0;
const fastContractTestFileWeightsMs = Object.freeze(
  JSON.parse(readFileSync(new URL("./fast-contract-test-weights.json", import.meta.url), "utf8")),
);
// A worker runtime injects its daemon route and execution identity; tests must
// reach their own fixture daemons as the test actor, not as that worker.
const WORKER_ENVIRONMENT_VARIABLES = [
  "HARNESS_DAEMON_ENDPOINT",
  "HARNESS_DAEMON_USER_ROOT",
  "HARNESS_DAEMON_ID",
  "HARNESS_DAEMON_REPO_ID",
  "HARNESS_DAEMON_RELAY",
  "HARNESS_DAEMON_REMOTE_EDGE",
  "HARNESS_EXECUTION_CREDENTIAL",
  "HARNESS_EXECUTION_EXPIRES_AT",
  "HARNESS_TASK_BOUND",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
];

// Reuse type-strip/compile output across the test host and every CLI
// subprocess it spawns (integration tests cold-start `node src/index.ts` per
// assertion). Native Node compile cache — no build step. Children inherit the
// env, so the cache is shared. The cache lives in the OS temp dir, not the
// checkout: a task worktree is reclaimed when its task closes, and a process
// from an earlier run that outlives the reclaim would re-create directories
// under the dead path on its next lazy cache write.
process.env.NODE_COMPILE_CACHE ||= join(tmpdir(), "harness-node-compile");
process.env.HARNESS_ACTOR = "agent:harness-test";
process.env.HARNESS_GIT_AUTHOR_NAME ||= "Harness Test";
process.env.HARNESS_GIT_AUTHOR_EMAIL ||= "harness@example.test";

let options;
try {
  options = parseRunnerArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
if (options.help) {
  console.log(renderToolHelp(runNodeTestsCommand));
  process.exit(0);
}
process.env.HARNESS_TEST_TIER = options.tier;
if (options.shard !== undefined) process.env.HARNESS_TEST_SHARD = String(options.shard);

const testTierManifest = discoverTestTierManifest(repoRoot);
const testFileTimeouts = discoverTestFileTimeouts(repoRoot);
process.env.HARNESS_TEST_TIER_MANIFEST = JSON.stringify(testTierManifest);
const testFiles = Object.values(testTierManifest).flat().sort();
const selection = selectTestFiles(testFiles, testTierManifest, options.tier);

if (selection.errors.length > 0) {
  for (const error of selection.errors) {
    console.error(error);
  }
  process.exit(1);
}

if (options.shard !== undefined) {
  selection.files = selectIntegrationShardFiles(options.shard, selection.files);
}
const beforePrefixes = selection.files.length;
selection.files = filterTestFilesByPrefixes(selection.files, options.prefixes);
const beforeFiles = selection.files.length;
selection.files = filterTestFilesByNames(selection.files, options.files);
const excludedFiles = (process.env.HARNESS_TEST_EXCLUDED_FILES ?? "")
  .split(",")
  .map((file) => file.trim())
  .filter(Boolean);
selection.files = excludeTestFilesByNames(selection.files, excludedFiles);

try {
  const runnerPartition =
    process.env.HARNESS_TEST_PARTITION_TEST_CHILD === "1" ? undefined : process.env.HARNESS_TEST_PARTITION;
  const sharedFiles = (
    process.env.HARNESS_TEST_PARTITION_TEST_CHILD === "1" ? "" : (process.env.HARNESS_TEST_PARTITION_SHARED_FILES ?? "")
  )
    .split(",")
    .map((file) => file.trim())
    .filter(Boolean);
  const beforePartition = selection.files.length;
  const partitionStrategy =
    process.env.HARNESS_TEST_PARTITION_TEST_CHILD === "1"
      ? "ordinal"
      : (process.env.HARNESS_TEST_PARTITION_STRATEGY ?? "ordinal");
  selection.files = partitionTestFiles(selection.files, runnerPartition, sharedFiles, {
    strategy: partitionStrategy,
    weightOverrides: fastContractTestFileWeightsMs,
  });
  if (runnerPartition !== undefined)
    console.error(
      `[node-test-partition] ${runnerPartition}: ${selection.files.length}/${beforePartition} files` +
        `; strategy=${partitionStrategy}` +
        (sharedFiles.length > 0 ? `; shared=${sharedFiles.join(",")}` : ""),
    );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

// A prefix that selects nothing is a typo, not an empty tier. Exiting 0 here
// would report "ran clean" for a run that executed no assertions at all.
if (options.prefixes.length > 0 && selection.files.length === 0) {
  console.error(
    `No test file in tier ${options.tier} starts with any of: ${options.prefixes.join(", ")} (${beforePrefixes} files were available before filtering).`,
  );
  process.exit(1);
}

if (options.files.length > 0 && selection.files.length === 0) {
  console.error(
    `No selected test file belongs to tier ${options.tier}: ${options.files.join(", ")} (${beforeFiles} files were available before exact-file filtering).`,
  );
  process.exit(1);
}

if (selection.files.length === 0) {
  console.log(`No node test files found for tier ${options.tier}.`);
  process.exit(0);
}

if (options.list) {
  await new Promise((resolveWrite) => {
    process.stdout.write(`${selection.files.join("\n")}\n`, resolveWrite);
  });
  process.exit(0);
}

// A test that runs the CLI measures the daemon build the CLI launches. Bring that build up to
// its sources here, once, before any test file process exists; the main checkout is refused instead. Real CLI flows belong to the
// integration tier; the other tiers name the CLI entry only as a path string in gate tests.
const integrationFiles = new Set(testTierManifest.integration);
if (
  runsCliEntry(
    selection.files.filter((file) => integrationFiles.has(file)),
    (file) => (existsSync(resolve(repoRoot, file)) ? readFileSync(resolve(repoRoot, file), "utf8") : undefined),
  )
)
  ensureFreshDaemonBuild();

// Cap process fan-out so full runs don't exhaust memory on developer laptops.
// --concurrency wins; else HARNESS_TEST_CONCURRENCY; else, off CI, a
// fixed per-session budget; in CI, node's own default.
const concurrency = resolveTestConcurrency({
  flagConcurrency: options.concurrency,
  envConcurrency: process.env.HARNESS_TEST_CONCURRENCY,
  isCi: Boolean(process.env.CI),
});
const concurrencyArgs =
  concurrency && Number.isInteger(concurrency) && concurrency > CONCURRENCY_DISABLED
    ? [`--test-concurrency=${concurrency}`]
    : [];
const defaultFileTimeoutMs = positiveIntegerOrDefault(
  process.env.HARNESS_TEST_FILE_TIMEOUT_MS,
  DEFAULT_TEST_FILE_TIMEOUT_MS,
);
const stdioCloseGraceMs = positiveIntegerOrDefault(
  process.env.HARNESS_TEST_STDIO_CLOSE_GRACE_MS,
  DEFAULT_STDIO_CLOSE_GRACE_MS,
);
const explicitTestTimeoutEnv = positiveIntegerOrDefault(process.env.HARNESS_TEST_FILE_TIMEOUT_MS, 0) > 0;
// An unbounded marker only counts in a dispatched stress run; every GitHub CI job keeps the default
// watchdog for it (repository owner ruling of 2026-09-11: the exemption never enters per-PR CI).
const unboundedAllowed = !process.env.CI;
const { selectedFileTimeouts, finiteTimeouts, fileTimeoutMs, stallReportMs, stallReportFileMs } = planTestFileTimeouts({
  files: selection.files,
  testFileTimeouts,
  defaultTestTimeoutMs: defaultFileTimeoutMs,
  explicitTestTimeoutEnv,
  unboundedAllowed,
});
const activityRoot = mkdtempSync(join(tmpdir(), "ha-node-test-watchdog-"));
const testTemporaryRoot = mkdtempSync(join(tmpdir(), "ha-node-test-"));
const activityPath = join(activityRoot, "activity.jsonl");
const reporterUrl = pathToFileURL(resolve(import.meta.dirname, "node-test-file-activity-reporter.mjs")).href;
// One file that never exits makes the watchdog kill the whole run before the spec reporter
// writes its failing-tests recap. Stream each failure as it happens so the assertion text
// survives the kill, which is the only moment the details are needed.
const failureReporterUrl = pathToFileURL(resolve(import.meta.dirname, "node-test-failure-reporter.mjs")).href;
const quarantinePattern =
  process.env.HARNESS_TEST_QUARANTINE === "skip"
    ? exactNamePattern(readTestQuarantine(repoRoot).map((entry) => entry.test))
    : null;
// Arm the stall report inside each test child before the watchdog kills it from outside. The
// watchdog can say which test never returned; only the child itself can say which handle it is
// still holding, and a remote runner offers no second chance to ask.
const stallReportUrl = pathToFileURL(resolve(import.meta.dirname, "node-test-stall-report.mjs")).href;
const daemonOwnerUrl = pathToFileURL(resolve(import.meta.dirname, "node-test-daemon-owner.mjs")).href;
const coveragePath = options.coverage === undefined ? undefined : resolve(options.coverage);
if (coveragePath !== undefined) mkdirSync(dirname(coveragePath), { recursive: true });

const childEnvironment = testChildEnvironment({
  parent: process.env,
  temporaryRoot: testTemporaryRoot,
  variableNames: WORKER_ENVIRONMENT_VARIABLES,
  forwardPartition: true,
});
if (Object.keys(stallReportFileMs).length > 0) {
  childEnvironment.HARNESS_TEST_STALL_REPORT_FILE_MS = JSON.stringify(stallReportFileMs);
} else {
  delete childEnvironment.HARNESS_TEST_STALL_REPORT_FILE_MS;
}
const child = spawn(
  process.execPath,
  [
    "--test",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    `--test-reporter=${failureReporterUrl}`,
    "--test-reporter-destination=stdout",
    ...coverageReporterArgs(coveragePath),
    `--test-reporter=${reporterUrl}`,
    `--test-reporter-destination=${activityPath}`,
    `--import=${stallReportUrl}`,
    `--import=${daemonOwnerUrl}`,
    ...(quarantinePattern ? [`--test-skip-pattern=${quarantinePattern}`] : []),
    ...concurrencyArgs,
    ...selection.files,
  ],
  {
    cwd: repoRoot,
    env: {
      ...childEnvironment,
      ...(stallReportMs === undefined
        ? { HARNESS_TEST_STALL_REPORT_MS: "0" }
        : { HARNESS_TEST_STALL_REPORT_MS: String(stallReportMs) }),
    },
    detached: process.platform !== "win32",
    stdio: ["inherit", "pipe", "pipe"],
    windowsHide: true,
  },
);

let output = "";
let activityOffset = 0;
let activityTail = "";
const lastTestByFile = new Map();
const openTestsByFile = new Map();
// Cumulative per-file failure counts: unlike the activity maps it survives an activity-file
// reset, because an outcome that already happened cannot be un-counted by a later restart.
const failuresByFile = new Map();
let timedOutFiles = [];
let termination = Promise.resolve();
let onWatchdogTermination = () => {};
const activeFiles = new Map();
const startedFiles = new Set();
const completedFiles = new Set();
const fileDurationsMs = new Map();
const removeSignalForwarding = installSignalForwarding(child);
const watchdog =
  finiteTimeouts.length === 0
    ? null
    : setInterval(
        () => {
          refreshActivity();
          if (timedOutFiles.length > 0) return;
          const now = Date.now();
          const overdue = [...activeFiles]
            .filter(([, activity]) => activity.timeoutMs !== "none" && now - activity.startedAt >= activity.timeoutMs)
            .map(([file]) => file);
          if (overdue.length === 0) return;
          timedOutFiles = overdue;
          console.error(
            `[node-test-watchdog] test file exceeded timeout: ${overdue.map(stalledFileReport).join(", ")}`,
          );
          termination = terminateProcessTree(child);
          onWatchdogTermination();
        },
        Math.min(1_000, Math.max(25, Math.floor(fileTimeoutMs / 4))),
      );

child.stdout.on("data", (chunk) => {
  const text = chunk.toString();
  output += text;
  process.stdout.write(text);
});
child.stderr.on("data", (chunk) => {
  const text = chunk.toString();
  output += text;
  process.stderr.write(text);
});

const exitCode = await new Promise((resolveRun) => {
  let settled = false;
  let stdioCloseTimer = null;
  let stdioCloseFallbackArmed = false;
  let childExited = false;
  let childExitCode = null;
  let childExitSignal = null;
  const finish = (code) => {
    if (settled) return;
    settled = true;
    if (watchdog !== null) clearInterval(watchdog);
    if (stdioCloseTimer !== null) {
      clearTimeout(stdioCloseTimer);
      stdioCloseTimer = null;
    }
    removeSignalForwarding();
    void termination.then(() => {
      refreshActivity();
      rmSync(activityRoot, { recursive: true, force: true });
      rmSync(testTemporaryRoot, { recursive: true, force: true });
      resolveRun(code);
    });
  };
  const armStdioCloseFallback = () => {
    if (settled || stdioCloseFallbackArmed) return;
    stdioCloseFallbackArmed = true;
    void termination.then(() => {
      if (settled) return;
      stdioCloseTimer = setTimeout(() => {
        stdioCloseTimer = null;
        if (settled) return;
        const openStreams = [
          child.stdout && !child.stdout.destroyed && !child.stdout.readableEnded ? "stdout" : null,
          child.stderr && !child.stderr.destroyed && !child.stderr.readableEnded ? "stderr" : null,
        ].filter(Boolean);
        if (childExitSignal !== null && timedOutFiles.length === 0) {
          console.error(`node --test terminated by signal ${childExitSignal}`);
        }
        const exitDetail = childExited
          ? childExitSignal !== null
            ? `exited with signal ${childExitSignal}`
            : `exited with code ${childExitCode ?? "unknown"}`
          : "did not close after watchdog termination";
        console.error(
          `[node-test-runner] child process ${child.pid ?? "unknown"} ${exitDetail}, but stdio ` +
            `${openStreams.length > 0 ? openStreams.join("/") : "pipes"} remained open after ${stdioCloseGraceMs}ms ` +
            "(likely held by a detached descendant); destroying child stdio pipes to prevent runner hang.",
        );
        finish(timedOutFiles.length > 0 || childExitSignal !== null ? 1 : (childExitCode ?? 1));
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }, stdioCloseGraceMs);
      stdioCloseTimer.unref();
    });
  };
  onWatchdogTermination = armStdioCloseFallback;
  child.once("error", (error) => {
    console.error(error.message);
    finish(1);
  });
  child.once("exit", (code, signal) => {
    childExited = true;
    childExitCode = code;
    childExitSignal = signal;
    if (watchdog !== null) clearInterval(watchdog);
    // Descendants can keep the host's pipes open, so close cannot initiate cleanup.
    if (process.platform !== "win32" && timedOutFiles.length === 0) termination = terminateProcessTree(child);
    armStdioCloseFallback();
  });
  child.once("close", (code, signal) => {
    if (settled) return;
    if (signal !== null && timedOutFiles.length === 0) console.error(`node --test terminated by signal ${signal}`);
    finish(timedOutFiles.length > 0 || signal !== null ? 1 : (code ?? 1));
  });
});
const slowTests = collectSlowTests(output, options.slowThresholdMs);
console.log(formatSlowTestSummary(slowTests, options.slowThresholdMs, options.slowLimit));
// One line per finished file: tools/integration-test-weights.json is refreshed from these lines in
// CI logs, and the shard budget is only as true as those weights.
const durationLines = [...fileDurationsMs]
  .sort(([left], [right]) => left.localeCompare(right))
  .map(([file, durationMs]) => `[node-test-duration] ${durationMs} ${file}`);
for (const line of durationLines) console.log(line);
const durationLogPath = process.env.HARNESS_INTEGRATION_DURATION_LOG?.trim();
if (durationLogPath) {
  mkdirSync(dirname(durationLogPath), { recursive: true });
  writeFileSync(durationLogPath, durationLines.map((line) => `${line}\n`).join(""), "utf8");
}
// Weights are measured on GitHub's ubuntu runner, so only that runner can hold a file to its weight.
// Inherited weight drift in untouched files (or when no PR changed-files list is provided) emits a
// GitHub Actions warning without failing unrelated PRs.
const weightOverruns =
  options.shard !== undefined && process.env.GITHUB_ACTIONS === "true"
    ? integrationWeightOverruns(fileDurationsMs)
    : [];
const { blocking: blockingWeightOverruns, warnings: warningWeightOverruns } = partitionIntegrationWeightOverruns(
  weightOverruns,
  process.env.HARNESS_PR_CHANGED_FILES,
);
for (const overrun of warningWeightOverruns) console.warn(`::warning::${formatIntegrationBudgetMessage(overrun)}`);
for (const overrun of blockingWeightOverruns) console.error(formatIntegrationBudgetMessage(overrun));
// The spec reporter names no file for a passing top-level test, so the isolated dispatcher
// cannot attribute its forwarded output per file without these lines.
for (const file of [...startedFiles].sort()) console.log(`[node-test-file] ${fileOutcome(file)} ${file}`);
// A forced exit here discards forwarded output still queued in userspace when stdout is a slow
// pipe (CI log shipping): the inline ✖ lines survive because they were written earlier, while
// the failing-tests recap — the assertion details a red lane exists to show — is written last
// and is exactly what gets lost. Exit naturally so pending writes drain first.
console.log(renderWallClockReceipt(wallClock, taskStartedAt));
process.exitCode = blockingWeightOverruns.length > 0 && exitCode === 0 ? 1 : exitCode;

function fileOutcome(file) {
  if ((failuresByFile.get(file) ?? 0) > 0) return "fail";
  if (timedOutFiles.includes(file)) return "timeout";
  if (completedFiles.has(file)) return "pass";
  return "incomplete";
}

function ensureFreshDaemonBuild() {
  // tsc prints real paths for the workspace packages it follows, so the listing runs from the
  // real root and every input compares against it.
  const root = realpathSync(repoRoot),
    daemonRoot = join(root, "packages/daemon"),
    startedAt = Date.now();
  let failure = null;
  const outcome = ensureFreshBuild({
    checkoutRoot: root,
    markerPath: join(daemonRoot, "dist/build-id.txt"),
    lockPath: join(root, "node_modules/.cache/harness-daemon-build.lock"),
    listInputs: () => daemonBuildInputs(root, daemonRoot),
    build: () => {
      console.log("[daemon-build] packages/daemon/dist is missing or older than its sources; building it once.");
      const build = spawnSync("npm", ["run", "build", "--workspace", "@harness-anything/daemon"], {
        cwd: root,
        encoding: "utf8",
        shell: process.platform === "win32",
      });
      if (build.status !== 0) failure = `${build.stdout ?? ""}${build.stderr ?? ""}${build.error?.message ?? ""}`;
    },
  });
  if (failure !== null) {
    console.error(failure);
    console.error("[daemon-build] the daemon build failed; no test was run.");
    process.exit(1);
  }
  if (outcome === "stale") {
    console.error(
      [
        "[daemon-build] packages/daemon/dist is missing or older than its sources; no test was run.",
        "This is the repository's main checkout: its build is the one the resident daemon runs from, so the test runner does not rebuild it here.",
        "Run these tests from a task worktree, or rebuild it yourself: npm run build --workspace @harness-anything/daemon",
      ].join("\n"),
    );
    process.exit(1);
  }
  if (outcome === "built") console.log(`[daemon-build] built in ${Date.now() - startedAt}ms.`);
}

// The inputs are the build's own: every repository file the compiler reads for the daemon
// program, plus what packages/daemon's build script and copy-assets step consume.
function daemonBuildInputs(root, daemonRoot) {
  const listed = spawnSync(
    process.execPath,
    [join(root, "node_modules/typescript/bin/tsc"), "-p", join(daemonRoot, "tsconfig.build.json"), "--listFilesOnly"],
    { cwd: root, encoding: "utf8" },
  );
  if (listed.status !== 0) return undefined;
  const assets = join(root, "packages/preset/assets");
  return [
    ...listed.stdout
      .split(/\r?\n/u)
      .filter(Boolean)
      .filter((file) => {
        const inRepository = relative(root, file);
        return !inRepository.startsWith("..") && !inRepository.split(sep).includes("node_modules");
      }),
    ...readdirSync(assets, { recursive: true }).map((entry) => join(assets, entry)),
    join(daemonRoot, "tsconfig.build.json"),
    join(daemonRoot, "scripts/copy-assets.mjs"),
    join(daemonRoot, "package.json"),
    join(root, "package-lock.json"),
  ];
}

function exactNamePattern(names) {
  if (names.length === 0) return null;
  return `^(?:${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})$`;
}

function positiveIntegerOrDefault(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Subtest events carry an absolute path while file-level events carry the repo-relative name the
// watchdog keys on. Without this the two never join and the report silently loses the test name.
function repoRelativeTestFile(file) {
  const root = `${repoRoot.replaceAll("\\", "/")}/`;
  return file.startsWith(root) ? file.slice(root.length) : file;
}

// Naming the file is not enough to route a fix: a stalled file has several tests and the spec
// reporter prints none of them. Name the test that started and never returned.
function stalledFileReport(file) {
  const last = lastTestByFile.get(file);
  if (last === undefined) return file;
  const open = openTestsByFile.get(file) ?? 0;
  return open > 0
    ? `${file} (hung inside: ${last})`
    : `${file} (every test finished, last was ${last}; the process did not exit -- look for an open handle, not a slow test)`;
}

function refreshActivity() {
  if (!existsSync(activityPath)) return;
  const source = readFileSync(activityPath, "utf8");
  if (source.length < activityOffset) {
    activityOffset = 0;
    activityTail = "";
    activeFiles.clear();
  }
  const lines = `${activityTail}${source.slice(activityOffset)}`.split(/\r?\n/u);
  activityOffset = source.length;
  activityTail = lines.pop() ?? "";
  for (const line of lines) {
    if (!line) continue;
    const event = JSON.parse(line);
    if (event.state === "started" && typeof event.file === "string" && Number.isFinite(event.at)) {
      const file = repoRelativeTestFile(event.file);
      startedFiles.add(file);
      activeFiles.set(file, { startedAt: event.at, timeoutMs: selectedFileTimeouts.get(file) ?? defaultFileTimeoutMs });
    }
    if (event.state === "progress" && typeof event.file === "string" && typeof event.name === "string") {
      const owner = repoRelativeTestFile(event.file);
      lastTestByFile.set(owner, event.name);
      openTestsByFile.set(owner, (openTestsByFile.get(owner) ?? 0) + 1);
    }
    if (event.state === "test-finished" && typeof event.file === "string") {
      const owner = repoRelativeTestFile(event.file);
      openTestsByFile.set(owner, (openTestsByFile.get(owner) ?? 0) - 1);
      if (event.failed === true) failuresByFile.set(owner, (failuresByFile.get(owner) ?? 0) + 1);
    }
    if (event.state === "finished" && typeof event.file === "string") {
      const owner = repoRelativeTestFile(event.file);
      // A failed file envelope means the file itself died (load error, uncaught exception);
      // it counts as the file failing even though no subtest ever reported.
      if (event.failed === true) failuresByFile.set(owner, Math.max(failuresByFile.get(owner) ?? 0, 1));
      // A killed descendant may report its signal before the host processes the same
      // group signal. That envelope is termination evidence, not completed execution.
      if (timedOutFiles.length === 0 || !["SIGTERM", "SIGKILL"].includes(event.signal)) completedFiles.add(owner);
      const startedAt = activeFiles.get(owner)?.startedAt;
      if (startedAt !== undefined && Number.isFinite(event.at)) fileDurationsMs.set(owner, event.at - startedAt);
      activeFiles.delete(owner);
      lastTestByFile.delete(owner);
      openTestsByFile.delete(owner);
    }
  }
}

async function terminateProcessTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolveKiller) => {
      killer.once("close", resolveKiller);
      killer.once("error", resolveKiller);
    });
    if (child.exitCode === null) child.kill("SIGKILL");
    return;
  }
  if (!signalProcessGroup(child.pid, "SIGTERM")) return;
  await new Promise((resolveDelay) => setTimeout(resolveDelay, PROCESS_TREE_KILL_GRACE_MS));
  signalProcessGroup(child.pid, "SIGKILL");
}

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
    return false;
  }
}

function installSignalForwarding(child) {
  const handlers = new Map();
  const remove = () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const handler = async () => {
      remove();
      if (process.platform === "win32") await terminateProcessTree(child);
      else if (child.pid !== undefined) signalProcessGroup(child.pid, signal);
      process.kill(process.pid, signal);
    };
    handlers.set(signal, handler);
    process.once(signal, handler);
  }
  return remove;
}
