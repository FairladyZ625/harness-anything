#!/usr/bin/env node
/**
 * Single-pass HA Ontology, Domain Invariant, Write-Path & Hygiene Verifier.
 *
 * Replaces 50+ redundant per-file scanning scripts and the 10,343-line JS authorization
 * symbolic interpreter with one shared file inventory, one UTF-8 text cache, and one
 * shared TypeScript Program (`ts.createProgram` + `TypeChecker`).
 */
import { availableParallelism } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

export interface CheckResult {
  readonly id: string;
  readonly ok: boolean;
  readonly violations: readonly string[];
  readonly summary: string;
}

export interface CheckSpec {
  readonly id: string;
  readonly modulePath: string;
  readonly exportName: string;
}

export const ONTOLOGY_CHECKS: readonly CheckSpec[] = [
  { id: "ontology-closure", modulePath: "./ontology/checks-ontology.ts", exportName: "runOntologyClosureCheck" },
  {
    id: "ontology-kind-authority",
    modulePath: "./ontology/checks-ontology.ts",
    exportName: "runOntologyKindAuthorityCheck",
  },
  {
    id: "ontology-event-read-truth",
    modulePath: "./ontology/checks-ontology.ts",
    exportName: "runOntologyEventReadTruthCheck",
  },
  {
    id: "ontology-explain-executable-actions",
    modulePath: "./ontology/checks-ontology.ts",
    exportName: "runOntologyExplainExecutableActionsCheck",
  },
  {
    id: "ontology-action-concurrency",
    modulePath: "./ontology/checks-ontology.ts",
    exportName: "runOntologyActionConcurrencyCheck",
  },
  { id: "check-ontology-facets", modulePath: "./ontology/checks-ontology.ts", exportName: "runOntologyFacetsCheck" },
  {
    id: "durable-action-capability",
    modulePath: "./ontology/checks-authorization.ts",
    exportName: "runDurableActionCapabilityCheck",
  },
  {
    id: "authorization-provider-boundary",
    modulePath: "./ontology/checks-authorization.ts",
    exportName: "runAuthorizationProviderBoundaryCheck",
  },
  {
    id: "check-domain-judgment-single-definition",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runDomainJudgmentSingleDefinitionCheck",
  },
  {
    id: "check-task-event-aggregate-entry",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runTaskEventAggregateEntryCheck",
  },
  {
    id: "check-write-coordinator-boundary",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runWriteCoordinatorBoundaryCheck",
  },
  {
    id: "check-bypass-write-boundary",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runBypassWriteBoundaryCheck",
  },
  {
    id: "check-write-road-registry",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runWriteRoadRegistryCheck",
  },
  { id: "check-writer-isolate", modulePath: "./ontology/checks-write-domain.ts", exportName: "runWriterIsolateCheck" },
  {
    id: "check-integrity-single-source",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runIntegritySingleSourceCheck",
  },
  {
    id: "check-status-vocabulary",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runStatusVocabularyCheck",
  },
  {
    id: "check-relation-canonical-direction",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runRelationCanonicalDirectionCheck",
  },
  {
    id: "check-relation-cycle-substrate",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runRelationCycleSubstrateCheck",
  },
  {
    id: "migration-boundary",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runMigrationBoundaryCheck",
  },
  {
    id: "fleet-transfer-boundary",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runFleetTransferBoundaryCheck",
  },
  {
    id: "check-c4-architecture",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runC4ArchitectureCheck",
  },
  {
    id: "check-import-boundaries",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runImportBoundariesCheck",
  },
  {
    id: "check-kernel-dead-exports",
    modulePath: "./ontology/checks-write-domain.ts",
    exportName: "runKernelDeadExportsCheck",
  },
  {
    id: "check-api-contract-registry",
    modulePath: "./ontology/checks-contracts.ts",
    exportName: "runApiContractRegistryCheck",
  },
  {
    id: "schema-closure",
    modulePath: "./ontology/checks-contracts.ts",
    exportName: "runDerivedContractsAndSchemaClosureCheck",
  },
  { id: "check-schema-contracts", modulePath: "./ontology/checks-contracts.ts", exportName: "runSchemaContractsCheck" },
  {
    id: "check-schema-field-coverage",
    modulePath: "./ontology/checks-contracts.ts",
    exportName: "runSchemaFieldCoverageCheck",
  },
  {
    id: "check-implementation-contracts",
    modulePath: "./ontology/checks-contracts.ts",
    exportName: "runImplementationContractsCheck",
  },
  {
    id: "check-entity-doc-contract",
    modulePath: "./ontology/checks-contracts.ts",
    exportName: "runEntityDocContractCheck",
  },
  { id: "check-cli-contracts", modulePath: "./ontology/checks-contracts.ts", exportName: "runCliContractsCheck" },
  { id: "entity-id-links", modulePath: "./ontology/checks-contracts.ts", exportName: "runEntityIdLinksCheck" },
  { id: "dependency-policy", modulePath: "./ontology/checks-contracts.ts", exportName: "runDependencyPolicyLockCheck" },
  { id: "check-file-complexity", modulePath: "./ontology/checks-hygiene.ts", exportName: "runFileComplexityCheck" },
  { id: "check-sync-subprocess", modulePath: "./ontology/checks-hygiene.ts", exportName: "runSyncSubprocessCheck" },
  {
    id: "check-windows-portability",
    modulePath: "./ontology/checks-hygiene.ts",
    exportName: "runWindowsPortabilityCheck",
  },
  {
    id: "check-fallback-boundaries",
    modulePath: "./ontology/checks-hygiene.ts",
    exportName: "runFallbackBoundariesCheck",
  },
  {
    id: "check-self-repo-path-literals",
    modulePath: "./ontology/checks-hygiene.ts",
    exportName: "runSelfRepoPathLiteralsCheck",
  },
  { id: "check-test-temp-cleanup", modulePath: "./ontology/checks-hygiene.ts", exportName: "runTestTempCleanupCheck" },
  { id: "scan-forbidden-symbols", modulePath: "./ontology/checks-hygiene.ts", exportName: "runForbiddenSymbolsCheck" },
  { id: "check-private-boundary", modulePath: "./ontology/checks-hygiene.ts", exportName: "runPrivateBoundaryCheck" },
  { id: "check-docs-release-map", modulePath: "./ontology/checks-hygiene.ts", exportName: "runDocsReleaseMapCheck" },
  { id: "check-test-and-gate-meta", modulePath: "./ontology/checks-hygiene.ts", exportName: "runTestAndGateMetaCheck" },
  { id: "eslint-syntax-parity", modulePath: "./ontology/checks-hygiene.ts", exportName: "runEslintSyntaxParityCheck" },
];

const ESTIMATED_WEIGHT_MS: Readonly<Record<string, number>> = {
  "check-domain-judgment-single-definition": 4600,
  "check-api-contract-registry": 2600,
  "check-writer-isolate": 2500,
  "check-kernel-dead-exports": 2000,
  "check-sync-subprocess": 700,
  "schema-closure": 1400,
  "check-import-boundaries": 1150,
  "check-write-road-registry": 1100,
  "check-write-coordinator-boundary": 1000,
  "check-integrity-single-source": 900,
  "ontology-closure": 900,
  "check-test-temp-cleanup": 800,
  "check-private-boundary": 750,
  "check-implementation-contracts": 750,
  "check-windows-portability": 720,
  "entity-id-links": 550,
  "check-c4-architecture": 550,
  "check-cli-contracts": 520,
  "check-test-and-gate-meta": 450,
  "eslint-syntax-parity": 450,
  "check-self-repo-path-literals": 420,
  "check-status-vocabulary": 420,
};

function partitionChecksLpt(specs: readonly CheckSpec[], workerCount: number): string[][] {
  const specSet = new Set(specs.map((s) => s.id));
  const buckets = Array.from({ length: workerCount }, () => ({ load: 0, ids: [] as string[] }));
  // Pin checks that share expensive lazy artifacts together (Program / Ontology scan)
  const pinnedGroups: string[][] = [
    ["check-kernel-dead-exports", "check-sync-subprocess"],
    ["ontology-closure", "check-ontology-facets"],
  ];
  const assigned = new Set<string>();
  for (const group of pinnedGroups) {
    const present = group.filter((id) => specSet.has(id));
    if (present.length === 0) continue;
    buckets.sort((a, b) => a.load - b.load);
    for (const id of present) {
      buckets[0].ids.push(id);
      buckets[0].load += ESTIMATED_WEIGHT_MS[id] ?? 150;
      assigned.add(id);
    }
  }
  const remaining = specs
    .filter((s) => !assigned.has(s.id))
    .sort((a, b) => (ESTIMATED_WEIGHT_MS[b.id] ?? 150) - (ESTIMATED_WEIGHT_MS[a.id] ?? 150));
  for (const spec of remaining) {
    buckets.sort((a, b) => a.load - b.load);
    buckets[0].ids.push(spec.id);
    buckets[0].load += ESTIMATED_WEIGHT_MS[spec.id] ?? 150;
  }
  return buckets.map((b) => b.ids).filter((ids) => ids.length > 0);
}

function runWorkerShard(
  rootDir: string,
  baseRef: string,
  checks: readonly string[],
): Promise<readonly (CheckResult & { readonly durationMs: number })[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { rootDir, baseRef, checks },
    });
    let payload: any = null;
    worker.on("message", (msg) => {
      payload = msg;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`verify-ontology worker exited with code ${code}`));
      else resolve(payload ?? []);
    });
  });
}

export interface VerifyOntologyReport {
  readonly ok: boolean;
  readonly rootDir: string;
  readonly durationMs: number;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly (CheckResult & { readonly durationMs: number })[];
}

export async function verifyOntology(
  options: {
    readonly rootDir?: string;
    readonly baseRef?: string;
    readonly checks?: readonly string[] | null;
    readonly workers?: number;
  } = {},
): Promise<VerifyOntologyReport> {
  const started = performance.now();
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const baseRef = options.baseRef ?? "origin/main";
  const selectedIds = options.checks ? new Set(options.checks) : null;
  if (selectedIds) {
    const known = new Set(ONTOLOGY_CHECKS.map((c) => c.id));
    for (const id of selectedIds) {
      if (!known.has(id)) throw new Error(`Unknown ontology check id: ${id}`);
    }
  }
  const activeChecks = selectedIds ? ONTOLOGY_CHECKS.filter((c) => selectedIds.has(c.id)) : ONTOLOGY_CHECKS;
  const requestedWorkers =
    options.workers ??
    (isMainThread && activeChecks.length >= 12 ? Math.min(6, Math.max(1, availableParallelism())) : 1);
  const workerCount = Math.min(Math.max(1, requestedWorkers), activeChecks.length);

  let results: (CheckResult & { readonly durationMs: number })[] = [];
  if (workerCount > 1 && isMainThread) {
    const shards = partitionChecksLpt(activeChecks, workerCount);
    const shardResults = await Promise.all(shards.map((ids) => runWorkerShard(rootDir, baseRef, ids)));
    const byId = new Map<string, CheckResult & { readonly durationMs: number }>();
    for (const rows of shardResults) {
      for (const row of rows) byId.set(row.id, row);
    }
    results = activeChecks.map((spec) => byId.get(spec.id)!).filter(Boolean);
  } else {
    const [{ withSharedScanContext }, { openOntologyVerifyContext, prewarmOntologySnapshots }] = await Promise.all([
      import("./gates/shared-scan-context.mjs"),
      import("./ontology/context.ts"),
    ]);
    const loadedModules = new Map<string, any>();
    await Promise.all(
      [...new Set(activeChecks.map((c) => c.modulePath))].map(async (rel) => {
        loadedModules.set(rel, await import(rel));
      }),
    );

    const previousCwd = process.cwd();
    if (rootDir !== previousCwd) process.chdir(rootDir);
    try {
      await withSharedScanContext(rootDir, async () => {
        await prewarmOntologySnapshots(rootDir);
        const ctx = openOntologyVerifyContext(rootDir, { baseRef });
        for (const spec of activeChecks) {
          const t0 = performance.now();
          let result: CheckResult;
          try {
            const evaluate = loadedModules.get(spec.modulePath)[spec.exportName];
            result = await evaluate(ctx);
          } catch (error: any) {
            result = {
              id: spec.id,
              ok: false,
              violations: [error instanceof Error ? error.message : String(error)],
              summary: "threw error",
            };
          }
          results.push({ ...result, durationMs: Math.round(performance.now() - t0) });
        }
      });
    } finally {
      if (process.cwd() !== previousCwd) process.chdir(previousCwd);
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  return {
    ok: failed === 0,
    rootDir,
    durationMs: Math.round(performance.now() - started),
    passed: results.length - failed,
    failed,
    results,
  };
}

function parseArgs(argv: string[]) {
  const options: {
    rootDir: string;
    baseRef: string;
    checks: string[] | null;
    workers?: number;
    json: boolean;
    list: boolean;
  } = {
    rootDir: process.cwd(),
    baseRef: "origin/main",
    checks: null,
    json: false,
    list: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error("--root requires a directory path");
      options.rootDir = path.resolve(val);
    } else if (arg === "--base") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error("--base requires a git ref");
      options.baseRef = val;
    } else if (arg === "--check") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error("--check requires comma-separated check ids");
      options.checks ??= [];
      options.checks.push(
        ...val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "--workers") {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 1) throw new Error("--workers requires a positive integer");
      options.workers = val;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--list") {
      options.list = true;
    } else {
      throw new Error(`Unknown verify-ontology option: ${arg}`);
    }
  }
  return options;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const options = parseArgs(argv);
  if (options.list) {
    for (const spec of ONTOLOGY_CHECKS) console.log(spec.id);
    return 0;
  }
  const report = await verifyOntology(options);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }
  for (const r of report.results) {
    if (r.ok) {
      console.log(`✓ ${r.id} (${r.durationMs}ms) — ${r.summary}`);
    } else {
      console.error(`✖ ${r.id} (${r.durationMs}ms) — ${r.violations.length} violation(s):`);
      for (const v of r.violations.slice(0, 50)) console.error(`  - ${v}`);
      if (r.violations.length > 50) console.error(`  ... and ${r.violations.length - 50} more`);
    }
  }
  console.log(
    `\nverify-ontology: ${report.passed}/${report.results.length} passed in ${(report.durationMs / 1000).toFixed(2)}s`,
  );
  return report.ok ? 0 : 1;
}

if (!isMainThread && workerData?.checks) {
  const { rootDir, baseRef, checks } = workerData as { rootDir: string; baseRef: string; checks: string[] };
  const report = await verifyOntology({ rootDir, baseRef, checks, workers: 1 });
  parentPort?.postMessage(report.results);
} else if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
