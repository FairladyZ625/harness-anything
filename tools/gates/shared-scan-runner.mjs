#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runGateWithGuidance } from "./failure-guidance.mjs";
import { withSharedScanContext } from "./shared-scan-context.mjs";

const manifestPath = path.resolve(import.meta.dirname, "../gate-manifest.json");
const RESULT_LINE_PREFIX = "__SHARED_SCAN_RESULTS__:";

const SHARED_GATE_SPECS = new Map([
  [
    "check-domain-judgment-single-definition",
    { load: () => import("../check-domain-judgment-single-definition.mjs"), args: [] },
  ],
  ["check-import-boundaries", { load: () => import("../check-import-boundaries.mjs"), args: [] }],
  ["check-ontology-facets", { load: () => import("../refresh-ontology-facets.mjs"), args: ["--check"] }],
  ["ontology-closure", { load: () => import("./ontology-closure.mjs"), args: ["--mode", "ratchet"], guided: true }],
  ["check-task-event-aggregate-entry", { load: () => import("../check-task-event-aggregate-entry.mjs"), args: [] }],
  ["check-c4-architecture", { load: () => import("../check-c4-architecture.mjs"), args: [] }],
  ["check-fallback-boundaries", { load: () => import("../check-fallback-boundaries.mjs"), args: [] }],
  ["check-self-repo-path-literals", { load: () => import("../check-self-repo-path-literals.mjs"), args: [] }],
  ["check-api-contract-registry", { load: () => import("../check-api-contract-registry.mjs"), args: [] }],
  ["fleet-transfer-boundary", { load: () => import("./fleet-transfer-boundary.mjs"), args: ["--check"], guided: true }],
  ["check-kernel-dead-exports", { load: () => import("../check-kernel-dead-exports.mjs"), args: [] }],
  ["check-windows-portability", { load: () => import("../check-windows-portability.mjs"), args: [] }],
  ["check-integrity-single-source", { load: () => import("../check-integrity-single-source.mjs"), args: [] }],
  ["check-write-road-registry", { load: () => import("../check-write-road-registry.mjs"), args: [] }],
  ["check-test-temp-cleanup", { load: () => import("../check-test-temp-cleanup.mjs"), args: [] }],
  ["check-write-coordinator-boundary", { load: () => import("../check-write-coordinator-boundary.mjs"), args: [] }],
  ["check-cli-structure", { load: () => import("../check-cli-structure.mjs"), args: [] }],
  [
    "ontology-kind-authority",
    { load: () => import("./ontology-kind-authority.mjs"), args: ["--mode", "ratchet"], guided: true },
  ],
  ["check-status-vocabulary", { load: () => import("../check-status-vocabulary.mjs"), args: [] }],
  [
    "ontology-action-concurrency",
    { load: () => import("./ontology-action-concurrency.mjs"), args: ["--mode", "ratchet"], guided: true },
  ],
  [
    "ontology-explain-executable-actions",
    { load: () => import("./ontology-explain-executable-actions.mjs"), args: ["--mode", "ratchet"], guided: true },
  ],
  ["scan-forbidden-symbols", { load: () => import("../scan-forbidden-symbols.mjs"), args: [] }],
  ["check-file-complexity", { load: () => import("../check-file-complexity.mjs"), args: [] }],
  ["check-relation-canonical-direction", { load: () => import("../check-relation-canonical-direction.mjs"), args: [] }],
  [
    "ontology-event-read-truth",
    { load: () => import("./ontology-event-read-truth.mjs"), args: ["--mode", "ratchet"], guided: true },
  ],
  ["check-relation-cycle-substrate", { load: () => import("../check-relation-cycle-substrate.mjs"), args: [] }],
  ["check-cli-error-codes", { load: () => import("../check-cli-error-codes.mjs"), args: [] }],
  ["check-error-classification", { load: () => import("../check-error-classification.mjs"), args: [] }],
  ["entity-id-links", { load: () => import("./entity-id-links.mjs"), args: [] }],
  ["derived-contracts", { load: () => import("./derived-contracts.mjs"), args: ["--check"] }],
  ["schema-closure", { load: () => import("./schema-closure.mjs"), args: ["--check"] }],
]);

export const SHARED_SCAN_GATE_IDS = new Set(SHARED_GATE_SPECS.keys());
export const SHARED_SCAN_RESULT_PREFIX = RESULT_LINE_PREFIX;

export function sharedScanCapable(entry) {
  return Boolean(entry && SHARED_SCAN_GATE_IDS.has(entry.id) && entry.input === undefined);
}

async function callSingleGate(entry, spec) {
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    const mod = await spec.load();
    const args = [...spec.args];
    const returned = spec.guided ? await runGateWithGuidance(entry.id, () => mod.main(args)) : await mod.main(args);
    if (typeof returned === "number") return returned;
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    process.exitCode = previousExitCode;
  }
}

/**
 * Evaluates one registered gate inside the currently active shared scan context.
 */
export async function evaluateSingleSharedScanGate(entry, { githubGroups = false } = {}) {
  const spec = SHARED_GATE_SPECS.get(entry.id);
  if (!spec) {
    throw new Error(`gate ${entry.id} is not registered in shared-scan-runner`);
  }
  const started = Date.now();
  if (githubGroups) console.log(`::group::${entry.id}`);
  console.log(`\n▶ ${entry.id}  (${entry.command ?? entry.id})`);
  const exitCode = await callSingleGate(entry, spec);
  const durationMs = Date.now() - started;
  const elapsedS = (durationMs / 1000).toFixed(1);
  const ok = exitCode === 0;
  if (ok) {
    console.log(`✓ ${entry.id} (${elapsedS}s)`);
  } else {
    console.error(`✖ ${entry.id} failed (exit ${exitCode}) after ${elapsedS}s`);
    if (entry.failureHint) console.error(`↳ Fix: ${entry.failureHint}`);
  }
  if (githubGroups) console.log("::endgroup::");
  return { id: entry.id, ok, durationMs };
}

/**
 * Evaluates a sequence of registered static gates inside one process and one
 * shared repository scan context (file tree, UTF-8 texts, TS ASTs, ontology scan).
 */
export async function evaluateSharedScanPlan(
  entries,
  { rootDir = process.cwd(), stopOnFailure = false, githubGroups = false } = {},
) {
  const results = [];
  const previousCwd = process.cwd();
  const resolvedRoot = path.resolve(rootDir);
  if (resolvedRoot !== previousCwd) process.chdir(resolvedRoot);

  try {
    return await withSharedScanContext(resolvedRoot, async (context) => {
      for (const entry of entries) {
        const result = await evaluateSingleSharedScanGate(entry, { githubGroups });
        results.push(result);
        if (!result.ok && stopOnFailure) break;
      }
      return {
        results,
        failedGateIds: results.filter((result) => !result.ok).map((result) => result.id),
        stats: context.stats(),
      };
    });
  } finally {
    if (process.cwd() !== previousCwd) process.chdir(previousCwd);
  }
}

function manifestFailureHints() {
  if (!existsSync(manifestPath)) return new Map();
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  return new Map((manifest.gates ?? []).map((gate) => [gate.id, gate.failureHint]));
}

function parseArgs(argv) {
  const options = {
    gates: [],
    rootDir: process.cwd(),
    githubGroups: false,
    stopOnFailure: false,
    emitResultLine: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--gates") {
      const value = argv[++index];
      if (!value) throw new Error("--gates requires a comma-separated gate list");
      options.gates.push(
        ...value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      );
    } else if (arg === "--root") {
      const value = argv[++index];
      if (!value) throw new Error("--root requires a directory path");
      options.rootDir = path.resolve(value);
    } else if (arg === "--github-groups") {
      options.githubGroups = true;
    } else if (arg === "--stop-on-failure") {
      options.stopOnFailure = true;
    } else if (arg === "--emit-result-line") {
      options.emitResultLine = true;
    } else {
      throw new Error(`unknown shared-scan-runner option: ${arg}`);
    }
  }
  if (options.gates.length === 0) {
    throw new Error("--gates is required");
  }
  return options;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const hints = manifestFailureHints();
  const entries = options.gates.map((id) => ({ id, command: id, failureHint: hints.get(id) }));
  const outcome = await evaluateSharedScanPlan(entries, {
    rootDir: options.rootDir,
    stopOnFailure: options.stopOnFailure,
    githubGroups: options.githubGroups,
  });
  if (options.emitResultLine) {
    console.log(`${RESULT_LINE_PREFIX}${JSON.stringify(outcome.results)}`);
  }
  return outcome.failedGateIds.length > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
