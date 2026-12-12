#!/usr/bin/env node
/**
 * Executes gate commands from tools/gate-manifest.json.
 *
 * This runner keeps aggregate check chains, CI job gate steps, and changed-path
 * local checks derived from the manifest so adding a gate changes the manifest
 * entry, not every consumer surface. Workflow jobs and changed-path checks run
 * every selected command before reporting failure; package aggregates retain
 * their explicit `&&` short-circuit semantics.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readTestQuarantine } from "./test-quarantine.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const manifestPath = path.join(repoRoot, "tools/gate-manifest.json");

export function parseManifestGateArgs(args) {
  const options = {
    packageSurface: null,
    workflowJob: null,
    shard: null,
    exclude: new Set(),
    changed: null,
    changedPaths: null,
    changedBase: "origin/main",
    authorizationChangedPaths: null,
    eventName: null,
    githubGroups: false,
    parallel: 1,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--package-surface") {
      options.packageSurface = requireValue(args, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--workflow-job") {
      options.workflowJob = requireValue(args, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--shard") {
      options.shard = parsePositiveInteger(requireValue(args, index, arg), arg);
      index += 1;
      continue;
    }
    if (arg === "--exclude") {
      for (const id of requireValue(args, index, arg).split(",")) {
        const trimmed = id.trim();
        if (trimmed) {
          options.exclude.add(trimmed);
        }
      }
      index += 1;
      continue;
    }
    if (arg === "--changed") {
      options.changed = requireValue(args, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--changed-base") {
      options.changedBase = requireValue(args, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--github-groups") {
      options.githubGroups = true;
      continue;
    }
    if (arg === "--parallel") {
      options.parallel = parsePositiveInteger(requireValue(args, index, arg), arg);
      index += 1;
      continue;
    }
    throw new Error(`unknown run-manifest-gates option: ${arg}`);
  }

  const selectorCount =
    Number(Boolean(options.packageSurface)) +
    Number(Boolean(options.workflowJob)) +
    Number(options.changed !== null && !options.packageSurface && !options.workflowJob);
  if (selectorCount !== 1) {
    throw new Error("exactly one of --package-surface, --workflow-job, or standalone --changed is required");
  }

  if (options.packageSurface !== null && !["check", "checkPr"].includes(options.packageSurface)) {
    throw new Error("--package-surface must be check or checkPr");
  }

  return options;
}

export function selectManifestGateIds(manifest, options) {
  let gates;
  if (options.packageSurface) {
    const ids = manifest.surfaces?.packageJson?.[options.packageSurface];
    if (!Array.isArray(ids)) {
      throw new Error(`manifest has no packageJson surface ${options.packageSurface}`);
    }
    const gatesById = new Map(manifest.gates.map((gate) => [gate.id, gate]));
    gates = ids.map((id) => gatesById.get(id) ?? { id });
  } else if (options.workflowJob) {
    const eventJobKey =
      options.eventName === "pull_request" ? "pullRequestJobs" : options.eventName ? "nonPullRequestJobs" : null;
    gates = manifest.gates
      .filter((gate) => !gate.aggregate)
      .filter((gate) =>
        eventJobKey
          ? [
              ...(gate.executionSurfaces?.rewriteCi?.[eventJobKey] ?? []),
              ...(gate.executionSurfaces?.prBody?.[eventJobKey] ?? []),
            ].includes(options.workflowJob)
          : [
              ...(gate.executionSurfaces?.rewriteCi?.pullRequestJobs ?? []),
              ...(gate.executionSurfaces?.rewriteCi?.nonPullRequestJobs ?? []),
              ...(gate.executionSurfaces?.prBody?.pullRequestJobs ?? []),
              ...(gate.executionSurfaces?.prBody?.nonPullRequestJobs ?? []),
            ].includes(options.workflowJob),
      );
  } else {
    gates = manifest.gates
      .filter((gate) => !gate.aggregate && gate.deterministic === true)
      .filter((gate) => gate.executionSurfaces?.classes?.includes("local"))
      .filter((gate) => gate.executionSurfaces?.classes?.includes("pr"));
    return selectChangedLocalGates(gates, options.changedPaths)
      .map((gate) => gate.id)
      .filter((id) => !(options.exclude ?? new Set()).has(id));
  }

  const exclude = options.exclude ?? new Set();
  return selectGatesForChangedPaths(gates, options.changedPaths)
    .map((gate) => gate.id)
    .filter((id) => !exclude.has(id));
}

function selectChangedLocalGates(gates, changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return [];
  const scopedGates = gates.filter((gate) => gate.localPathGlobs !== undefined);
  for (const gate of scopedGates) validateLocalPathGlobs(gate);
  return scopedGates.filter((gate) =>
    changedPaths.some((changedPath) => {
      const normalizedPath = changedPath.replaceAll("\\", "/");
      return gate.localPathGlobs.some((glob) => pathMatchesGlob(normalizedPath, glob));
    }),
  );
}

export function selectGatesForChangedPaths(gates, changedPaths) {
  if (!Array.isArray(changedPaths)) return gates;
  if (changedPaths.length === 0) return [];

  const scopedGates = gates.filter((gate) => gate.localPathGlobs !== undefined);
  for (const gate of scopedGates) validateLocalPathGlobs(gate);
  if (scopedGates.length === 0) return gates;

  const selectedIds = new Set();
  for (const changedPath of changedPaths) {
    const normalizedPath = changedPath.replaceAll("\\", "/");
    const matches = scopedGates.filter((gate) =>
      gate.localPathGlobs.some((glob) => pathMatchesGlob(normalizedPath, glob)),
    );
    if (matches.length === 0) return gates;
    for (const gate of matches) selectedIds.add(gate.id);
  }
  return gates.filter((gate) => selectedIds.has(gate.id));
}

function validateLocalPathGlobs(gate) {
  if (
    !Array.isArray(gate.localPathGlobs) ||
    gate.localPathGlobs.length === 0 ||
    gate.localPathGlobs.some((glob) => typeof glob !== "string" || glob.length === 0 || glob.startsWith("/"))
  ) {
    throw new Error(`manifest gate ${gate.id} localPathGlobs must be a non-empty array of relative globs`);
  }
}

function pathMatchesGlob(filePath, glob) {
  let expression = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      if (glob[index + 2] === "/") {
        expression += "(?:.*/)?";
        index += 2;
      } else {
        expression += ".*";
        index += 1;
      }
    } else if (char === "*") expression += "[^/]*";
    else if (char === "?") expression += "[^/]";
    else expression += char.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&");
  }
  return new RegExp(`${expression}$`, "u").test(filePath);
}

export function buildManifestGatePlan(manifest, options) {
  const gateIds = selectManifestGateIds(manifest, options);
  // A workflow job that runs zero gates still exits 0: it reads as green while proving nothing. The
  // guard is scoped to --workflow-job because standalone --changed legitimately selects nothing when
  // the working tree has no changes; a CI job has no such legitimate empty state.
  if (options.workflowJob && gateIds.length === 0) {
    throw new Error(explainEmptyWorkflowJobSelection(manifest, options));
  }
  const gatesById = new Map(manifest.gates.map((gate) => [gate.id, gate]));
  const gates = gateIds.map((id) => {
    const gate = gatesById.get(id);
    if (!gate) {
      throw new Error(`manifest surface references unknown gate id ${id}`);
    }
    if (!gate.command || typeof gate.command !== "string") {
      throw new Error(`manifest gate ${id} has no executable command`);
    }
    // Keep the workflow's complete gate selection. Only the authorization proof receives
    // the PR diff; its existing conservative closure decides when a full audit is needed.
    return supportsAuthorizationScope(options) &&
      gate.id === "ontology-durable-action-authorization" &&
      Array.isArray(options.authorizationChangedPaths)
      ? {
          ...gate,
          command: `${gate.command} --changed-files-stdin`,
          input: JSON.stringify(options.authorizationChangedPaths),
        }
      : gate;
  });

  return collapseCompositeCoveredCommands(dedupeCommands(applyShardOption(gates, options.shard)));
}

/**
 * Names the job, the event surface the runner read, and the concrete reason the selection was empty.
 * A bare "no gates selected" would force the next reader to re-derive the selector, which is the
 * defect this guard exists to remove.
 */
function explainEmptyWorkflowJobSelection(manifest, options) {
  const job = options.workflowJob;
  const eventName = options.eventName ?? null;
  const selectedJobKey = eventName === "pull_request" ? "pullRequestJobs" : eventName ? "nonPullRequestJobs" : null;
  const declarations = jobDeclarations(manifest, job);
  const selected =
    selectedJobKey === null ? declarations : declarations.filter((entry) => entry.jobKey === selectedJobKey);
  const selectedIds = uniqueIds(selected);
  const header = `workflow job "${job}" selected 0 gates for event "${eventName ?? "unknown"}"`;
  const consequence = "A job that runs no gates proves nothing.";

  if (Array.isArray(options.changedPaths) && options.changedPaths.length === 0) {
    return `${header}. --changed ${options.changed ?? "<base>"} reported 0 changed paths, so changed-path narrowing removed every gate. Re-run with a base that differs, or drop --changed so the job runs its declared gates. ${consequence}`;
  }
  if (declarations.length === 0) {
    return `${header}: no gate declares it in executionSurfaces.rewriteCi or executionSurfaces.prBody (pullRequestJobs/nonPullRequestJobs). Add the job to the gate declarations for the events its \`if:\` allows, or remove the manifest-runner step from the job. ${consequence}`;
  }
  if (selected.length === 0) {
    const otherJobKey = selectedJobKey === "pullRequestJobs" ? "nonPullRequestJobs" : "pullRequestJobs";
    const otherIds = uniqueIds(declarations.filter((entry) => entry.jobKey === otherJobKey));
    return `${header}: event "${eventName}" selects ${selectedJobKey}, but the job is declared only in ${otherJobKey} (${otherIds.length} gate(s): ${summarizeIds(otherIds)}). A declaration on the surface for another event is invisible to this run. Add the job to ${selectedJobKey} for the gates that must run, or change the job's \`if:\` to the events whose surface declares it. ${consequence}`;
  }
  if (selected.every((entry) => entry.gate.aggregate)) {
    return `${header}: all ${selectedIds.length} declaration(s) are aggregate gates (${summarizeIds(selectedIds)}), and job selection excludes aggregate gates. Declare the concrete gates on ${selectedJobKey}. ${consequence}`;
  }
  const exclude = options.exclude ?? new Set();
  if (selected.every((entry) => entry.gate.aggregate || exclude.has(entry.gate.id))) {
    return `${header}: every concrete gate it selects is removed by --exclude (${summarizeIds(selectedIds)}). Excluding every gate leaves the job green over nothing; narrow the exclusion. ${consequence}`;
  }
  return `${header}. Add at least one gate to the selected surface for this job. ${consequence}`;
}

function jobDeclarations(manifest, job) {
  const declarations = [];
  for (const gate of manifest.gates) {
    for (const surfaceName of ["rewriteCi", "prBody"]) {
      const surface = gate.executionSurfaces?.[surfaceName];
      if (!surface) continue;
      for (const jobKey of ["pullRequestJobs", "nonPullRequestJobs"]) {
        if ((surface[jobKey] ?? []).includes(job)) declarations.push({ gate, jobKey });
      }
    }
  }
  return declarations;
}

function uniqueIds(declarations) {
  return [...new Set(declarations.map((entry) => entry.gate.id))];
}

function summarizeIds(ids) {
  return ids.length <= 5 ? ids.join(", ") : `${ids.slice(0, 5).join(", ")}, +${ids.length - 5} more`;
}

function dedupeCommands(gates) {
  const seen = new Set();
  const commands = [];
  for (const gate of gates) {
    if (seen.has(gate.command)) {
      continue;
    }
    seen.add(gate.command);
    commands.push({ id: gate.id, command: gate.command, ...(gate.input === undefined ? {} : { input: gate.input }) });
  }
  return commands;
}

function applyShardOption(gates, shard) {
  if (shard === null || shard === undefined) {
    return gates.map((gate) => ({ ...gate }));
  }

  return gates.map((gate) => {
    if (gate.shardable !== true) {
      throw new Error(`manifest gate ${gate.id} is not shardable but --shard was provided`);
    }
    return { ...gate, command: `${gate.command} -- --shard ${shard}` };
  });
}

function collapseCompositeCoveredCommands(commands) {
  const commandSet = new Set(commands.map((entry) => entry.command));
  const coveredParts = new Set();

  for (const entry of commands) {
    const parts = splitShellAndList(entry.command);
    if (parts.length <= 1 || !parts.every((part) => commandSet.has(part))) {
      continue;
    }
    for (const part of parts) {
      coveredParts.add(part);
    }
  }

  return commands.filter((entry) => !coveredParts.has(entry.command));
}

export function splitShellAndList(command) {
  return command
    .split(/\s+&&\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function requireValue(args, index, flag) {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parsePositiveInteger(value, flag) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function readManifest() {
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

function readChangedPaths(revision) {
  const changed = [
    readGitOutput(["diff", "--name-only", "-z", revision, "--"]),
    readGitOutput(["diff", "--name-only", "-z", "--"]),
    readGitOutput(["diff", "--cached", "--name-only", "-z", "--"]),
  ].join("");
  const untracked = readGitOutput(["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...new Set(`${changed}${untracked}`.split("\0").filter(Boolean))].sort();
}

function supportsAuthorizationScope(options) {
  return Boolean(options.workflowJob) && ["pull_request", "merge_group"].includes(options.eventName);
}

function readAuthorizationChangedPaths(manifest, options) {
  if (
    !supportsAuthorizationScope(options) ||
    !selectManifestGateIds(manifest, options).includes("ontology-durable-action-authorization")
  )
    return null;
  const revision = options.changedBase;
  const base = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (base.error) throw base.error;
  if (base.status === 1) {
    console.warn(`Authorization comparison base ${revision} is unavailable; running the full proof.`);
    return null;
  }
  if (base.status !== 0) throw new Error(`git rev-parse ${revision} failed: ${base.stderr.trim()}`);
  // Three-dot compares the merge base, even when canonical main has advanced independently.
  // Disable rename folding so deleted paths also reach the gate's full-scope safeguard.
  return readGitOutput(["diff", "--no-renames", "--name-only", "-z", `${base.stdout.trim()}...HEAD`, "--"])
    .split("\0")
    .filter(Boolean);
}

/**
 * A manifest command is written for the POSIX lanes, where the shell expands `$NAME` inside its own
 * quoting rules. Windows `shell: true` goes through cmd.exe, which expands `%NAME%` and leaves
 * `$NAME` literal, so `--base "$PR_BASE_SHA"` reached the gate as the text `$PR_BASE_SHA` and the
 * gate failed on a value the caller had already set -- the local pr-body preflight could not pass
 * on Windows at all. Expand the POSIX form on Windows only. A name the environment does not carry is
 * left untouched, so shell- or tool-owned syntax such as `$1` or `$@` keeps its meaning, and POSIX
 * lanes stay untouched because there the shell already applies its own quoting.
 */
export function commandForPlatformShell(command, { platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32") return command;
  return command.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu, (match, braced, bare) => {
    const value = env[braced ?? bare];
    return value === undefined ? match : value;
  });
}

export function runCommand(label, command, failureHint = null, { cwd = repoRoot, input } = {}) {
  console.log(`\n▶ ${label}  (${command})`);
  const started = Date.now();
  command = commandForPlatformShell(command);
  const result = spawnSync(command, {
    cwd,
    env: process.env,
    // The runner has to start before it can report anything, so a hardcoded POSIX shell made
    // every Windows lane fail at "spawnSync /bin/sh ENOENT" with no gate output at all.
    shell: true,
    input,
    stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
  });
  const elapsedS = ((Date.now() - started) / 1000).toFixed(1);
  if (result.error) {
    console.error(`✖ ${label} failed to launch: ${result.error.message}`);
    if (failureHint) console.error(`↳ Fix: ${failureHint}`);
    return { ok: false, durationMs: Date.now() - started };
  }
  if (result.status !== 0) {
    console.error(`✖ ${label} failed (exit ${result.status ?? "signal"}) after ${elapsedS}s`);
    if (failureHint) console.error(`↳ Fix: ${failureHint}`);
    return { ok: false, durationMs: Date.now() - started };
  }
  console.log(`✓ ${label} (${elapsedS}s)`);
  return { ok: true, durationMs: Date.now() - started };
}

// A parallel gate must not interleave its stdout with another gate's, or a failure's log reads as
// if it came from the wrong command. Buffer each gate and flush it as one GitHub group when it
// finishes. The cap keeps four chatty gates from growing the runner process without bound.
const MAX_GATE_OUTPUT_CHARS = 16 * 1024 * 1024;

export function runCommandAsync(
  label,
  command,
  failureHint = null,
  { cwd = repoRoot, githubGroups = false, input, quiet = false } = {},
) {
  return new Promise((resolve) => {
    const started = Date.now();
    command = commandForPlatformShell(command);
    let stdout = "";
    let stderr = "";
    let settled = false;

    const append = (current, chunk) =>
      current.length >= MAX_GATE_OUTPUT_CHARS
        ? current
        : current + chunk.toString().slice(0, MAX_GATE_OUTPUT_CHARS - current.length);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (!quiet) {
        if (githubGroups) console.log(`::group::${label}`);
        console.log(`\n▶ ${label}  (${command})`);
        if (stdout.length > 0) console.log(stdout.replace(/\n$/u, ""));
        if (stderr.length > 0) console.error(stderr.replace(/\n$/u, ""));
        if (githubGroups) console.log("::endgroup::");
        const elapsedS = ((Date.now() - started) / 1000).toFixed(1);
        if (result.ok) {
          console.log(`✓ ${label} (${elapsedS}s)`);
        } else {
          console.error(`✖ ${label} failed (${result.detail}) after ${elapsedS}s`);
          if (failureHint) console.error(`↳ Fix: ${failureHint}`);
        }
      }
      resolve(
        quiet
          ? { ...result, stdout, stderr, durationMs: Date.now() - started }
          : { ...result, durationMs: Date.now() - started },
      );
    };

    let child;
    try {
      child = spawn(command, {
        cwd,
        env: process.env,
        shell: true,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ ok: false, detail: `failed to launch: ${error.message}` });
      return;
    }

    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.once("error", (error) => {
      finish({ ok: false, detail: `failed to launch: ${error.message}` });
    });
    child.once("close", (code, signal) => {
      if (signal !== null) finish({ ok: false, detail: `signal ${signal}` });
      else if (code !== 0) finish({ ok: false, detail: `exit ${code ?? "unknown"}` });
      else finish({ ok: true });
    });
    if (input !== undefined) {
      child.stdin.on("error", (error) => finish({ ok: false, detail: `stdin failed: ${error.message}` }));
      child.stdin.end(input);
    }
  });
}

const runManifestGate = (entry) => runCommand(entry.id, entry.command, entry.failureHint, { input: entry.input });
const runManifestGateAsync = (entry, githubGroups = false) =>
  runCommandAsync(entry.id, entry.command, entry.failureHint, { githubGroups, input: entry.input });

/**
 * Run every gate in the plan and decide the aggregate verdict only at the end.
 *
 * A workflow job must not stop at the first red gate: the local PR-body entry and the single CI
 * job exist so one run reports every failing check. Package aggregates keep their historical
 * short-circuit through `stopOnFailure`.
 *
 * @param {any[]} plan
 * @param {{ execute?: typeof runManifestGate, stopOnFailure?: boolean, githubGroups?: boolean }} [options]
 */
export function runManifestGatePlan(plan, { execute, stopOnFailure = false, githubGroups = false } = {}) {
  const run = execute ?? runManifestGate;
  const results = [];
  for (const entry of plan) {
    if (githubGroups) console.log(`::group::${entry.id}`);
    let result;
    try {
      result = run(entry);
    } finally {
      if (githubGroups) console.log("::endgroup::");
    }
    results.push({ id: entry.id, ...result });
    if (!result.ok && stopOnFailure) break;
  }
  return {
    results,
    failedGateIds: results.filter((result) => !result.ok).map((result) => result.id),
  };
}

async function loadSharedScanRunner() {
  const contextPath = path.join(import.meta.dirname, "gates/shared-scan-context.mjs");
  const runnerPath = path.join(import.meta.dirname, "gates/shared-scan-runner.mjs");
  if (!existsSync(contextPath) || !existsSync(runnerPath)) return null;
  const [contextModule, runnerModule] = await Promise.all([
    import(pathToFileURL(contextPath).href),
    import(pathToFileURL(runnerPath).href),
  ]);
  return {
    contextPath,
    runnerPath,
    withSharedScanContext: contextModule.withSharedScanContext,
    sharedScanCapable: runnerModule.sharedScanCapable,
    evaluateSingleSharedScanGate: runnerModule.evaluateSingleSharedScanGate,
    resultPrefix: runnerModule.SHARED_SCAN_RESULT_PREFIX,
  };
}

/**
 * Run a workflow job's gates with a bounded worker pool, then report every failure.
 *
 * The authorization proof starts after the pool drains so its own workers get the runner's CPU
 * budget even when an incremental request falls back to full scope. Results stay in plan order
 * so a caller's failure list is stable across concurrency.
 * Independent gates only: callers keep gates that write the same tree (typecheck) out of the pool.
 *
 * @param {any[]} plan
 * @param {{ execute?: typeof runManifestGateAsync, concurrency?: number, githubGroups?: boolean }} [options]
 */
export async function runManifestGatePlanParallel(plan, { execute, concurrency = 1, githubGroups = false } = {}) {
  const sharedScan = execute || plan.length <= 1 ? null : await loadSharedScanRunner();
  const ordinaryIndices = [];
  const authorizationIndices = [];
  for (const [index, entry] of plan.entries()) {
    const indices = entry.id === "ontology-durable-action-authorization" ? authorizationIndices : ordinaryIndices;
    indices.push(index);
  }
  const sharedIndices = sharedScan ? ordinaryIndices.filter((index) => sharedScan.sharedScanCapable(plan[index])) : [];
  const batchShared = sharedIndices.length > 1;
  const sharedLeadIndex = batchShared ? sharedIndices[0] : -1;
  const sharedTailIndices = batchShared ? sharedIndices.slice(1) : [];
  const sharedSet = batchShared ? new Set(sharedIndices) : null;
  const ordinaryCandidates = batchShared
    ? ordinaryIndices.filter((index) => !sharedSet.has(index) || index === sharedLeadIndex)
    : ordinaryIndices;
  const results = new Array(plan.length);

  async function runSharedScanBatch() {
    const sharedIds = sharedIndices.map((index) => plan[index].id);
    const groupFlag = githubGroups ? "--github-groups " : "";
    const command = `node tools/gates/shared-scan-runner.mjs --gates ${sharedIds.join(",")} ${groupFlag}--emit-result-line`;
    const batchResult = await runCommandAsync("shared-scan-batch", command, null, { quiet: true });
    const lines = batchResult.stdout.split(/\r?\n/u);
    let parsedResults = null;
    const outputLines = [];
    for (const line of lines) {
      if (line.startsWith(sharedScan.resultPrefix)) {
        try {
          parsedResults = JSON.parse(line.slice(sharedScan.resultPrefix.length));
        } catch {
          parsedResults = null;
        }
      } else {
        outputLines.push(line);
      }
    }
    const cleanStdout = outputLines.join("\n").replace(/\n$/u, "");
    if (cleanStdout.length > 0) console.log(cleanStdout);
    if (batchResult.stderr.length > 0) console.error(batchResult.stderr.replace(/\n$/u, ""));
    const byId = new Map(Array.isArray(parsedResults) ? parsedResults.map((item) => [item.id, item]) : []);
    for (const index of sharedTailIndices) {
      const entry = plan[index];
      const recorded = byId.get(entry.id);
      results[index] = recorded
        ? { id: entry.id, ok: Boolean(recorded.ok), durationMs: recorded.durationMs ?? 0 }
        : { id: entry.id, ok: false, durationMs: 0 };
    }
    const leadEntry = plan[sharedLeadIndex];
    const leadRecorded = byId.get(leadEntry.id);
    return leadRecorded
      ? { ok: Boolean(leadRecorded.ok), durationMs: leadRecorded.durationMs ?? 0 }
      : { ok: Boolean(batchResult.ok), durationMs: batchResult.durationMs };
  }

  const run = execute ?? ((entry) => runManifestGateAsync(entry, githubGroups));
  let order;
  const workerCount = Math.min(Math.max(1, concurrency), ordinaryCandidates.length);
  let nextIndex = 0;

  async function worker(endIndex) {
    while (nextIndex < endIndex) {
      const index = order[nextIndex++];
      const entry = plan[index];
      try {
        if (!execute && batchShared && index === sharedLeadIndex) {
          results[index] = { id: entry.id, ...(await runSharedScanBatch()) };
        } else {
          results[index] = { id: entry.id, ...(await run(entry)) };
        }
      } catch (error) {
        console.error(`✖ ${entry.id} failed to run: ${error instanceof Error ? error.message : String(error)}`);
        results[index] = { id: entry.id, ok: false, durationMs: 0 };
      }
    }
  }

  const estimatedDurationMs = (index) => {
    if (index === sharedLeadIndex) return Number.POSITIVE_INFINITY;
    const estimate = plan[index].estimatedDurationMs;
    return Number.isFinite(estimate) && estimate >= 0 ? estimate : (observedGateDurationMs.get(plan[index].id) ?? 0);
  };
  const scheduledOrdinaryIndices = [...ordinaryCandidates].sort(
    (left, right) => estimatedDurationMs(right) - estimatedDurationMs(left) || left - right,
  );
  order = [...scheduledOrdinaryIndices, ...authorizationIndices];

  await Promise.all(Array.from({ length: workerCount }, () => worker(scheduledOrdinaryIndices.length)));
  await worker(order.length);
  const completed = results.filter(Boolean);
  return {
    results: completed,
    failedGateIds: completed.filter((result) => !result.ok).map((result) => result.id),
  };
}

// Quick-gate durations measured in green rewrite-ci run 48984538248.
const observedGateDurationMs = new Map([
  ["check-format", 127_800],
  ["lint", 134_100],
  ["check-supply-chain", 61_500],
  ["cost-budget", 55_400],
  ["check-sync-subprocess", 41_400],
]);

async function runSequentialPlanWithSharedScan(plan, sharedScan, { stopOnFailure = false, githubGroups = false } = {}) {
  const results = [];
  const previousCwd = process.cwd();
  if (repoRoot !== previousCwd) process.chdir(repoRoot);
  try {
    await sharedScan.withSharedScanContext(repoRoot, async () => {
      for (const entry of plan) {
        let result;
        if (sharedScan.sharedScanCapable(entry)) {
          result = await sharedScan.evaluateSingleSharedScanGate(entry, { githubGroups });
        } else {
          if (githubGroups) console.log(`::group::${entry.id}`);
          try {
            result = { id: entry.id, ...runManifestGate(entry) };
          } finally {
            if (githubGroups) console.log("::endgroup::");
          }
        }
        results.push(result);
        if (!result.ok && stopOnFailure) break;
      }
    });
  } finally {
    if (process.cwd() !== previousCwd) process.chdir(previousCwd);
  }
  return {
    results,
    failedGateIds: results.filter((result) => !result.ok).map((result) => result.id),
  };
}

async function main(argv) {
  const options = parseManifestGateArgs(argv);
  const manifest = readManifest();
  options.eventName = process.env.GITHUB_EVENT_NAME ?? null;
  if (options.changed !== null) options.changedPaths = readChangedPaths(options.changed);
  options.authorizationChangedPaths = readAuthorizationChangedPaths(manifest, options);
  readTestQuarantine(repoRoot);
  if (shouldSkipTestQuarantine(options.workflowJob, process.env)) process.env.HARNESS_TEST_QUARANTINE = "skip";
  if (options.shard !== null) process.env.HARNESS_TEST_SHARD = String(options.shard);
  if (options.workflowJob === "integration-shard") process.env.HARNESS_TEST_TIER = "integration";
  else if (options.workflowJob === "gui-build") process.env.HARNESS_TEST_TIER = "gui";
  else if (options.workflowJob) process.env.HARNESS_TEST_TIER ||= "contract";
  const plan = buildManifestGatePlan(manifest, options);
  const hints = new Map(manifest.gates.map((gate) => [gate.id, gate.failureHint]));
  const planWithHints = plan.map((entry) =>
    hints.get(entry.id) ? { ...entry, failureHint: hints.get(entry.id) } : entry,
  );
  const selector = options.packageSurface
    ? `package:${options.packageSurface}`
    : options.workflowJob
      ? `workflow:${options.workflowJob}`
      : `changed:${options.changed}`;
  if (options.changed !== null) {
    console.log(`Changed path selection (${options.changed}): ${options.changedPaths.length} path(s).`);
  }
  if (options.authorizationChangedPaths !== null) {
    console.log(
      `Authorization PR scope (${options.changedBase}...HEAD): ${options.authorizationChangedPaths.length} path(s).`,
    );
  }
  console.log(`Manifest gate runner (${selector}): ${plan.length} command(s).`);
  const useParallelPool = options.parallel > 1 && !options.packageSurface;
  if (useParallelPool) console.log(`Gate concurrency: ${options.parallel}.`);
  const sequentialSharedScan = !useParallelPool && planWithHints.length > 1 ? await loadSharedScanRunner() : null;
  const useSequentialSharedScan =
    Boolean(sequentialSharedScan) &&
    planWithHints.filter((entry) => sequentialSharedScan.sharedScanCapable(entry)).length > 1;
  const { failedGateIds } = useParallelPool
    ? await runManifestGatePlanParallel(planWithHints, {
        concurrency: options.parallel,
        githubGroups: options.githubGroups,
      })
    : useSequentialSharedScan
      ? await runSequentialPlanWithSharedScan(planWithHints, sequentialSharedScan, {
          stopOnFailure: Boolean(options.packageSurface),
          githubGroups: options.githubGroups,
        })
      : runManifestGatePlan(planWithHints, {
          stopOnFailure: Boolean(options.packageSurface),
          githubGroups: options.githubGroups,
        });
  if (failedGateIds.length > 0) {
    console.error(`\nManifest gate runner failed (${selector}): ${failedGateIds.join(", ")}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nManifest gate runner passed (${selector}).`);
}

function readGitOutput(args) {
  const result = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

const l0WorkflowJobs = new Set([
  "pr-body-lint",
  "typecheck",
  "fast-contract",
  "integration-shard",
  "boundaries",
  "package-policy",
  "supply-chain",
  "gui-build",
]);

export function shouldSkipTestQuarantine(workflowJob, env) {
  return Boolean(workflowJob && l0WorkflowJobs.has(workflowJob) && env.GITHUB_EVENT_NAME === "pull_request");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Manifest gate runner failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  });
}
