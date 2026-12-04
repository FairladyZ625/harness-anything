#!/usr/bin/env node
/**
 * Local pre-PR check runner (developer convenience, NOT a security boundary).
 *
 * Motivation: the full `npm run check` / `check:pr` aggregate saturates a laptop
 * (many spawned CLI subprocesses, full test-concurrency fan-out, several agents
 * running in parallel worktrees). Cloud CI (GitHub Actions branch protection)
 * enforces the real required checks; this runner only gives earlier local
 * feedback, so it may run a reduced default set without weakening merge safety.
 *
 * Design:
 *   - Machine-wide mutex lock (/tmp/harness-local-check.lock) so concurrent
 *     agents serialize instead of stacking load. Stale locks (dead pid) are
 *     reclaimed. `--no-wait` exits immediately instead of waiting.
 *   - Low QoS: on darwin, wrap each step in `taskpolicy -c utility`; otherwise
 *     fall back to `nice -n 10`; if neither is available, run bare.
 *   - Tiers: default "fast" (typecheck, lint,
 *     test:fast, test:contract, boundaries checkers, package-policy, and rebuild contract gates).
 *     Changed paths derive integration through G25; integration runs in isolation.
 *     `--full` additionally forces integration, test:gui, and test:gui:e2e. First
 *     failing step stops the run with a non-zero exit and a clear report of
 *     which step failed.
 *
 * This file is deliberately named `run-local-check.mjs` (not `check-*.mjs`): the
 * `check-*` prefix is the governed gate command surface reconciled by
 * tools/check-gate-surface.mjs against the gate manifest. A local convenience
 * runner must not sit on that surface.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { git } from "./gates/git.mjs";
import { selectTests } from "./gates/test-selection.mjs";
import { discoverTestTierManifest, parseTestTierMarker } from "./test-tier-manifest.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const LOCK_DIR = "/tmp/harness-local-check.lock";
const LOCK_PID_FILE = path.join(LOCK_DIR, "pid");

// Step list. Each step is [label, npmScriptName]. The quick-gates/package-policy
// portion is DERIVED from tools/gate-manifest.json (the same authority CI's
// run-manifest-gates.mjs consumes), so the local set cannot drift from CI for
// those jobs. Gates qualify when they run in a local-relevant PR job, are
// PR-required (the pr-advisory light gates stay on their own paths), expose an
// npm script, participate in check:pr, and are deterministic (no network/PR
// context needed).
const LOCAL_MANIFEST_JOBS = new Set(["quick-gates", "package-policy"]);

// The merged quick-gates job declares its exclude list in the workflow itself. Read it
// from there so this runner never grows a second hand-maintained copy. Anchored on the
// command, not on a step name: a step's prose label is free to change. Exactly one such
// command must exist — two would mean the job runs different gate sets on different
// lanes again, and this runner would have to pick one and be silently wrong on the other.
export function excludedMergedGateIds() {
  const workflow = readFileSync(path.join(repoRoot, ".github/workflows/rewrite-ci.yml"), "utf8");
  const commands = [...workflow.matchAll(/--workflow-job quick-gates(?:\s+--exclude\s+(\S+))?/gu)];
  if (commands.length !== 1) {
    throw new Error(
      `run-local-check: expected exactly one quick-gates gate command in rewrite-ci.yml, found ${commands.length}`,
    );
  }
  return new Set(commands[0][1] ? commands[0][1].split(",") : []);
}

function manifestDerivedSteps(coveredScripts = new Set()) {
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, "tools/gate-manifest.json"), "utf8"));
  const excluded = excludedMergedGateIds();
  return manifest.gates
    .filter((gate) => {
      const surfaces = gate.executionSurfaces ?? {};
      const jobs = surfaces.rewriteCi?.pullRequestJobs ?? [];
      const pkg = surfaces.packageJson ?? {};
      return (
        jobs.some((job) => LOCAL_MANIFEST_JOBS.has(job)) &&
        gate.tier === "pr-required" &&
        !excluded.has(gate.id) &&
        !coveredScripts.has(pkg.script) &&
        typeof pkg.script === "string" &&
        pkg.checkPr === true &&
        gate.deterministic === true
      );
    })
    .map((gate) => [
      `${gate.executionSurfaces.rewriteCi.pullRequestJobs.find((job) => LOCAL_MANIFEST_JOBS.has(job))}: ${gate.id}`,
      gate.executionSurfaces.packageJson.script,
    ]);
}

// Static fast steps; the quick-gates/package-policy gate set is derived from the
// gate manifest so the local set cannot drift from CI. Scripts already run by the
// fixed steps above (typecheck, lint) are not repeated by the derived set.
const BASE_FAST_STEPS = [
  ["typecheck", "typecheck"],
  ["lint", "lint"],
  ["test:fast", "test:fast"],
  ["test:contract", "test:contract"],
];
const FAST_STEPS = [
  ...BASE_FAST_STEPS,
  ...manifestDerivedSteps(new Set(BASE_FAST_STEPS.map(([, script]) => script))),
  ["contracts: derived-contracts", "check:local:derived-contracts"],
  ["contracts: schema-closure", "check:local:schema-closure"],
];

const FULL_EXTRA_STEPS = [
  ["test:integration", "test:integration"],
  ["test:gui", "test:gui"],
  ["test:gui:e2e", "test:gui:e2e"],
];

export function parseLocalCheckArgs(args) {
  const options = { full: false, wait: true, pollMs: 2000 };
  for (const arg of args) {
    if (arg === "--full") {
      options.full = true;
      continue;
    }
    if (arg === "--no-wait") {
      options.wait = false;
      continue;
    }
    if (arg === "--fast") {
      options.full = false;
      continue;
    }
    throw new Error(`unknown run-local-check option: ${arg}`);
  }
  return options;
}

export function localChangedPaths(root = repoRoot) {
  const base = git(root, ["merge-base", "origin/main", "HEAD"]).trim();
  return [
    ...new Set(
      [
        ...git(root, ["diff", "--name-only", "-z", base, "--"]).split("\0"),
        ...git(root, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
      ].filter(Boolean),
    ),
  ];
}

export function buildLocalCheckPlan(
  full,
  changedPaths = [],
  readSource = (file) => {
    const absolute = path.join(repoRoot, file);
    return existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
  },
) {
  if (full) return { steps: [...FAST_STEPS, ...FULL_EXTRA_STEPS], selection: null };
  const selection = selectTests(changedPaths, {
    readTestTier(file) {
      if (!/\.(?:test|spec)\.(?:mjs|js|ts|tsx)$/u.test(file)) return null;
      const source = readSource(file);
      return source === null ? null : parseTestTierMarker(source, file);
    },
  });
  if (!selection.ok) throw new Error(selection.errors.join("\n"));
  return {
    selection,
    steps: [
      ...FAST_STEPS,
      ...FULL_EXTRA_STEPS.filter(
        ([, script]) => script === "test:integration" && selection.required.includes("integration"),
      ),
    ],
  };
}

export function buildSteps(full, changedPaths = [], readSource) {
  return buildLocalCheckPlan(full, changedPaths, readSource).steps;
}

const NODE_TEST_SCRIPT_TIERS = new Map([
  ["test:fast", "fast"],
  ["test:contract", "contract"],
  ["test:integration", "integration"],
]);

export function resolveLocalStepCommand(scriptName, selection, testManifest = null) {
  const tier = NODE_TEST_SCRIPT_TIERS.get(scriptName);
  if (tier === undefined) {
    const argv = ["npm", "run", scriptName];
    return { skip: false, argv, commands: [argv] };
  }
  const totalPackages = selection?.packageGraph?.packages?.length ?? Number.POSITIVE_INFINITY;
  const isPackageScoped =
    selection !== null &&
    selection !== undefined &&
    selection.scope === "packages" &&
    selection.testPrefixes.length > 0 &&
    selection.affectedPackages.length < totalPackages;
  if (isPackageScoped) {
    const prefixes =
      testManifest === null
        ? selection.testPrefixes
        : selection.testPrefixes.filter((prefix) => (testManifest[tier] ?? []).some((file) => file.startsWith(prefix)));
    const extraFiles =
      testManifest === null
        ? (selection.extraTestFilesByTier?.[tier] ?? [])
        : (selection.extraTestFiles ?? []).filter(
            (file) => (testManifest[tier] ?? []).includes(file) && !prefixes.some((prefix) => file.startsWith(prefix)),
          );
    const commands = [];
    if (prefixes.length > 0) {
      commands.push([
        process.execPath,
        "tools/run-node-tests.mjs",
        "--tier",
        tier,
        ...prefixes.flatMap((prefix) => ["--prefix", prefix]),
      ]);
    }
    if (extraFiles.length > 0) {
      commands.push([
        process.execPath,
        "tools/run-node-tests.mjs",
        "--tier",
        tier,
        ...extraFiles.flatMap((file) => ["--file", file]),
      ]);
    }
    if (commands.length === 0) {
      return {
        skip: true,
        reason: `no ${tier} tests in affected packages (${selection.affectedPackages.join(", ") || "none"})`,
        commands: [],
      };
    }
    return {
      skip: false,
      argv: commands[0],
      commands,
    };
  }
  const argv =
    scriptName === "test:integration"
      ? [process.execPath, "tools/run-node-tests.mjs", "--tier", "integration"]
      : ["npm", "run", scriptName];
  return {
    skip: false,
    argv,
    commands: [argv],
  };
}

/**
 * Pick the low-QoS wrapper for a platform, given which binaries are available.
 * Returns the argv prefix to prepend before the real command (possibly empty).
 */
export function selectQosPrefix({ platform, hasTaskpolicy, hasNice }) {
  if (platform === "darwin" && hasTaskpolicy) {
    return ["taskpolicy", "-c", "utility"];
  }
  if (hasNice) {
    return ["nice", "-n", "10"];
  }
  return [];
}

function binaryExists(name) {
  // `command -v` is a POSIX shell builtin; invoke it as a single shell string so
  // no args are passed alongside `shell: true` (avoids Node DEP0190). `name` is
  // an internal literal, never user input.
  const result = spawnSync(`command -v ${name}`, { shell: "/bin/sh", stdio: "ignore" });
  return result.status === 0;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process. EPERM: exists but not ours (still alive).
    return error.code === "EPERM";
  }
}

/**
 * Acquire the machine-wide lock. Atomic mkdir; on contention, inspect the pid
 * and reclaim if stale. Honors `wait`/`pollMs`. Returns a release() function.
 */
async function acquireLock({ wait, pollMs }) {
  let announcedWait = false;
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      writeFileSync(LOCK_PID_FILE, String(process.pid), "utf8");
      return () => {
        try {
          rmSync(LOCK_DIR, { recursive: true, force: true });
        } catch {
          // best-effort release
        }
      };
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
    }

    const holderPid = readLockPid();
    if (holderPid !== null && !processAlive(holderPid)) {
      // Stale lock: previous holder died. Reclaim atomically-ish.
      try {
        rmSync(LOCK_DIR, { recursive: true, force: true });
      } catch {
        // another racer may have cleaned it; loop and retry
      }
      continue;
    }

    if (!wait) {
      const holder = holderPid === null ? "unknown pid" : `pid ${holderPid}`;
      throw new LockBusyError(`another local check is running (${holder}); --no-wait set, exiting.`);
    }

    if (!announcedWait) {
      const holder = holderPid === null ? "unknown pid" : `pid ${holderPid}`;
      console.log(`Another local check is running (${holder}). Waiting for the machine-wide lock...`);
      announcedWait = true;
    }
    await sleep(pollMs);
  }
}

function readLockPid() {
  try {
    const raw = readFileSync(LOCK_PID_FILE, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

class LockBusyError extends Error {}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runStep(label, stepArgv, qosPrefix) {
  const argv = [...qosPrefix, ...stepArgv];
  const [command, ...rest] = argv;
  console.log(`\n▶ ${label}  (${argv.join(" ")})`);
  const started = Date.now();
  const result = spawnSync(command, rest, {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
  const elapsedS = ((Date.now() - started) / 1000).toFixed(1);
  if (result.error) {
    console.error(`✖ ${label} failed to launch: ${result.error.message}`);
    return { ok: false, elapsedS };
  }
  if (result.status !== 0) {
    console.error(`✖ ${label} failed (exit ${result.status ?? "signal"}) after ${elapsedS}s`);
    return { ok: false, elapsedS };
  }
  console.log(`✓ ${label} (${elapsedS}s)`);
  return { ok: true, elapsedS };
}

async function main(argv) {
  let options;
  try {
    options = parseLocalCheckArgs(argv);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }

  const qosPrefix = selectQosPrefix({
    platform: process.platform,
    hasTaskpolicy: process.platform === "darwin" && binaryExists("taskpolicy"),
    hasNice: binaryExists("nice"),
  });

  const { steps, selection } = buildLocalCheckPlan(options.full, localChangedPaths());
  const testManifest = !options.full && selection?.scope === "packages" ? discoverTestTierManifest(repoRoot) : null;
  const integrationSelected = steps.some(([, script]) => script === "test:integration");
  const tierLabel = options.full ? "full" : integrationSelected ? "fast + integration" : "fast";

  let release;
  try {
    release = await acquireLock({ wait: options.wait, pollMs: options.pollMs });
  } catch (error) {
    if (error instanceof LockBusyError) {
      console.log(error.message);
      process.exitCode = 0;
      return;
    }
    throw error;
  }

  const cores = availableParallelism();
  const qosLabel = qosPrefix.length ? qosPrefix.join(" ") : "none";
  console.log(
    `Local check (${tierLabel} tier): ${steps.length} steps, ` +
      `QoS wrapper: ${qosLabel}, cores: ${cores}. ` +
      `Cloud CI enforces the required checks on pull requests.`,
  );
  if (!options.full && selection?.scope === "packages") {
    const extraCount = selection.extraTestFiles?.length ?? 0;
    console.log(
      `G25 package scope (${selection.affectedPackages.length}/${selection.packageGraph.packages.length}): ` +
        `${selection.affectedPackages.join(", ") || "none"}` +
        (extraCount > 0 ? ` (+${extraCount} cross-package/tool test files).` : "."),
    );
  }

  const totalStart = Date.now();
  try {
    for (const [label, scriptName] of steps) {
      const resolved = resolveLocalStepCommand(scriptName, options.full ? null : selection, testManifest);
      if (resolved.skip) {
        console.log(`\n↷ ${label} skipped (${resolved.reason})`);
        continue;
      }
      const commands = resolved.commands ?? [resolved.argv];
      for (const [index, cmdArgv] of commands.entries()) {
        const stepLabel =
          commands.length > 1 ? `${label} (${index === 0 ? "packages" : "cross-package imports"})` : label;
        const outcome = runStep(stepLabel, cmdArgv, qosPrefix);
        if (!outcome.ok) {
          console.error(`\nLocal check stopped at: ${stepLabel}. Fix it and re-run.`);
          process.exitCode = 1;
          return;
        }
      }
    }
  } finally {
    release();
  }

  const totalS = ((Date.now() - totalStart) / 1000).toFixed(1);
  console.log(`\nLocal check passed (${tierLabel} tier) in ${totalS}s.`);
  if (!options.full) {
    console.log(
      `Note: integration ${integrationSelected ? "ran in isolation" : "was not selected by changed paths"}; GUI tests did not run. Cloud CI runs integration on every ` +
        "pull request; the GUI job runs only when the pull request touches packages/gui or the root " +
        "package/tsconfig manifests. Run `npm run check:local -- --full` to cover both here.",
    );
  }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Local check crashed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
