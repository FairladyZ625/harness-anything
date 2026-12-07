#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runGateWithGuidance } from "./failure-guidance.mjs";
import { withSharedScanContext } from "./shared-scan-context.mjs";

const manifestPath = path.resolve(import.meta.dirname, "../gate-manifest.json");
const RESULT_LINE_PREFIX = "__SHARED_SCAN_RESULTS__:";

const SHELL_COMPOUND_PATTERN = /(?:&&|\|\||[;|`<>])/u;

function normalizeCommand(command) {
  return command.trim().replace(/\s+/gu, " ");
}

function gateSpec(load, scriptPath, { args = [], npmScript = null, guided = false } = {}) {
  const directCommand = normalizeCommand(["node", scriptPath, ...args].join(" "));
  const commands = npmScript ? [normalizeCommand(`npm run ${npmScript}`), directCommand] : [directCommand];
  return { load, args, commands, guided };
}

const SHARED_GATE_SPECS = new Map([
  [
    "check-domain-judgment-single-definition",
    gateSpec(
      () => import("../check-domain-judgment-single-definition.mjs"),
      "tools/check-domain-judgment-single-definition.mjs",
      { npmScript: "harness:check-domain-judgment-single-definition" },
    ),
  ],
  [
    "check-import-boundaries",
    gateSpec(() => import("../check-import-boundaries.mjs"), "tools/check-import-boundaries.mjs", {
      npmScript: "harness:check-import-boundaries",
    }),
  ],
  [
    "check-ontology-facets",
    gateSpec(() => import("../refresh-ontology-facets.mjs"), "tools/refresh-ontology-facets.mjs", {
      args: ["--check"],
      npmScript: "harness:check-ontology-facets",
    }),
  ],
  [
    "ontology-closure",
    gateSpec(() => import("./ontology-closure.mjs"), "tools/gates/ontology-closure.mjs", {
      args: ["--mode", "ratchet"],
      guided: true,
    }),
  ],
  [
    "check-task-event-aggregate-entry",
    gateSpec(() => import("../check-task-event-aggregate-entry.mjs"), "tools/check-task-event-aggregate-entry.mjs", {
      npmScript: "harness:check-task-event-aggregate-entry",
    }),
  ],
  [
    "check-c4-architecture",
    gateSpec(() => import("../check-c4-architecture.mjs"), "tools/check-c4-architecture.mjs", {
      npmScript: "harness:check-c4-architecture",
    }),
  ],
  [
    "check-fallback-boundaries",
    gateSpec(() => import("../check-fallback-boundaries.mjs"), "tools/check-fallback-boundaries.mjs", {
      npmScript: "harness:check-fallback-boundaries",
    }),
  ],
  [
    "check-self-repo-path-literals",
    gateSpec(() => import("../check-self-repo-path-literals.mjs"), "tools/check-self-repo-path-literals.mjs", {
      npmScript: "harness:check-self-repo-path-literals",
    }),
  ],
  [
    "check-api-contract-registry",
    gateSpec(() => import("../check-api-contract-registry.mjs"), "tools/check-api-contract-registry.mjs", {
      npmScript: "harness:check-api-contract-registry",
    }),
  ],
  [
    "fleet-transfer-boundary",
    gateSpec(() => import("./fleet-transfer-boundary.mjs"), "tools/gates/fleet-transfer-boundary.mjs", {
      args: ["--check"],
      guided: true,
    }),
  ],
  [
    "check-kernel-dead-exports",
    gateSpec(() => import("../check-kernel-dead-exports.mjs"), "tools/check-kernel-dead-exports.mjs", {
      npmScript: "harness:check-kernel-dead-exports",
    }),
  ],
  [
    "check-windows-portability",
    gateSpec(() => import("../check-windows-portability.mjs"), "tools/check-windows-portability.mjs", {
      npmScript: "harness:check-windows-portability",
    }),
  ],
  [
    "check-integrity-single-source",
    gateSpec(() => import("../check-integrity-single-source.mjs"), "tools/check-integrity-single-source.mjs", {
      npmScript: "harness:check-integrity-single-source",
    }),
  ],
  [
    "check-write-road-registry",
    gateSpec(() => import("../check-write-road-registry.mjs"), "tools/check-write-road-registry.mjs", {
      npmScript: "harness:check-write-road-registry",
    }),
  ],
  [
    "check-test-temp-cleanup",
    gateSpec(() => import("../check-test-temp-cleanup.mjs"), "tools/check-test-temp-cleanup.mjs", {
      npmScript: "harness:check-test-temp-cleanup",
    }),
  ],
  [
    "check-write-coordinator-boundary",
    gateSpec(() => import("../check-write-coordinator-boundary.mjs"), "tools/check-write-coordinator-boundary.mjs", {
      npmScript: "harness:check-write-coordinator-boundary",
    }),
  ],
  [
    "check-cli-structure",
    gateSpec(() => import("../check-cli-structure.mjs"), "tools/check-cli-structure.mjs", {
      npmScript: "harness:check-cli-structure",
    }),
  ],
  [
    "ontology-kind-authority",
    gateSpec(() => import("./ontology-kind-authority.mjs"), "tools/gates/ontology-kind-authority.mjs", {
      args: ["--mode", "ratchet"],
      guided: true,
    }),
  ],
  [
    "check-status-vocabulary",
    gateSpec(() => import("../check-status-vocabulary.mjs"), "tools/check-status-vocabulary.mjs", {
      npmScript: "harness:check-status-vocabulary",
    }),
  ],
  [
    "ontology-action-concurrency",
    gateSpec(() => import("./ontology-action-concurrency.mjs"), "tools/gates/ontology-action-concurrency.mjs", {
      args: ["--mode", "ratchet"],
      guided: true,
    }),
  ],
  [
    "ontology-explain-executable-actions",
    gateSpec(
      () => import("./ontology-explain-executable-actions.mjs"),
      "tools/gates/ontology-explain-executable-actions.mjs",
      { args: ["--mode", "ratchet"], guided: true },
    ),
  ],
  [
    "scan-forbidden-symbols",
    gateSpec(() => import("../scan-forbidden-symbols.mjs"), "tools/scan-forbidden-symbols.mjs", {
      npmScript: "harness:scan-forbidden-symbols",
    }),
  ],
  [
    "check-file-complexity",
    gateSpec(() => import("../check-file-complexity.mjs"), "tools/check-file-complexity.mjs", {
      npmScript: "harness:check-file-complexity",
    }),
  ],
  [
    "check-relation-canonical-direction",
    gateSpec(
      () => import("../check-relation-canonical-direction.mjs"),
      "tools/check-relation-canonical-direction.mjs",
      {
        npmScript: "harness:check-relation-canonical-direction",
      },
    ),
  ],
  [
    "ontology-event-read-truth",
    gateSpec(() => import("./ontology-event-read-truth.mjs"), "tools/gates/ontology-event-read-truth.mjs", {
      args: ["--mode", "ratchet"],
      guided: true,
    }),
  ],
  [
    "check-relation-cycle-substrate",
    gateSpec(() => import("../check-relation-cycle-substrate.mjs"), "tools/check-relation-cycle-substrate.mjs", {
      npmScript: "harness:check-relation-cycle-substrate",
    }),
  ],
  [
    "check-cli-error-codes",
    gateSpec(() => import("../check-cli-error-codes.mjs"), "tools/check-cli-error-codes.mjs", {
      npmScript: "harness:check-cli-error-codes",
    }),
  ],
  [
    "check-error-classification",
    gateSpec(() => import("../check-error-classification.mjs"), "tools/check-error-classification.mjs", {
      npmScript: "harness:check-error-classification",
    }),
  ],
  ["entity-id-links", gateSpec(() => import("./entity-id-links.mjs"), "tools/gates/entity-id-links.mjs")],
  [
    "derived-contracts",
    gateSpec(() => import("./derived-contracts.mjs"), "tools/gates/derived-contracts.mjs", { args: ["--check"] }),
  ],
  [
    "schema-closure",
    gateSpec(() => import("./schema-closure.mjs"), "tools/gates/schema-closure.mjs", { args: ["--check"] }),
  ],
]);

export const SHARED_SCAN_GATE_IDS = new Set(SHARED_GATE_SPECS.keys());
export const SHARED_SCAN_RESULT_PREFIX = RESULT_LINE_PREFIX;

export function sharedScanCapable(entry) {
  if (!entry || entry.input !== undefined) return false;
  const spec = SHARED_GATE_SPECS.get(entry.id);
  if (!spec) return false;
  if (typeof entry.command !== "string" || entry.command.trim().length === 0) return false;
  if (SHELL_COMPOUND_PATTERN.test(entry.command)) return false;
  return spec.commands.includes(normalizeCommand(entry.command));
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
