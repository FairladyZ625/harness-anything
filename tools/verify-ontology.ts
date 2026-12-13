#!/usr/bin/env node
/**
 * Single-pass HA Ontology, Domain Invariant, Write-Path & Hygiene Verifier.
 *
 * Replaces 50+ redundant per-file scanning scripts and the 10,343-line JS authorization
 * symbolic interpreter with one shared file inventory, one UTF-8 text cache, and one
 * shared TypeScript Program (`ts.createProgram` + `TypeChecker`).
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { withSharedScanContext } from "./gates/shared-scan-context.mjs";
import {
  runAuthorizationProviderBoundaryCheck,
  runDurableActionCapabilityCheck,
} from "./ontology/checks-authorization.ts";
import {
  runApiContractRegistryCheck,
  runCliContractsCheck,
  runDependencyPolicyLockCheck,
  runDerivedContractsAndSchemaClosureCheck,
  runEntityDocContractCheck,
  runEntityIdLinksCheck,
  runImplementationContractsCheck,
  runSchemaContractsCheck,
  runSchemaFieldCoverageCheck,
} from "./ontology/checks-contracts.ts";
import {
  runDocsReleaseMapCheck,
  runEslintSyntaxParityCheck,
  runFallbackBoundariesCheck,
  runFileComplexityCheck,
  runForbiddenSymbolsCheck,
  runPrivateBoundaryCheck,
  runSelfRepoPathLiteralsCheck,
  runSyncSubprocessCheck,
  runTestAndGateMetaCheck,
  runTestTempCleanupCheck,
  runWindowsPortabilityCheck,
} from "./ontology/checks-hygiene.ts";
import {
  type CheckResult,
  runOntologyActionConcurrencyCheck,
  runOntologyClosureCheck,
  runOntologyEventReadTruthCheck,
  runOntologyExplainExecutableActionsCheck,
  runOntologyFacetsCheck,
  runOntologyKindAuthorityCheck,
} from "./ontology/checks-ontology.ts";
import {
  runBypassWriteBoundaryCheck,
  runC4ArchitectureCheck,
  runDomainJudgmentSingleDefinitionCheck,
  runFleetTransferBoundaryCheck,
  runImportBoundariesCheck,
  runIntegritySingleSourceCheck,
  runKernelDeadExportsCheck,
  runMigrationBoundaryCheck,
  runRelationCanonicalDirectionCheck,
  runRelationCycleSubstrateCheck,
  runStatusVocabularyCheck,
  runTaskEventAggregateEntryCheck,
  runWriteCoordinatorBoundaryCheck,
  runWriteRoadRegistryCheck,
  runWriterIsolateCheck,
} from "./ontology/checks-write-domain.ts";
import { openOntologyVerifyContext, type OntologyVerifyContext } from "./ontology/context.ts";

export interface CheckSpec {
  readonly id: string;
  readonly evaluate: (ctx: OntologyVerifyContext) => Promise<CheckResult>;
}

export const ONTOLOGY_CHECKS: readonly CheckSpec[] = [
  { id: "ontology-closure", evaluate: runOntologyClosureCheck },
  { id: "ontology-kind-authority", evaluate: runOntologyKindAuthorityCheck },
  { id: "ontology-event-read-truth", evaluate: runOntologyEventReadTruthCheck },
  { id: "ontology-explain-executable-actions", evaluate: runOntologyExplainExecutableActionsCheck },
  { id: "ontology-action-concurrency", evaluate: runOntologyActionConcurrencyCheck },
  { id: "check-ontology-facets", evaluate: runOntologyFacetsCheck },
  { id: "durable-action-capability", evaluate: runDurableActionCapabilityCheck },
  { id: "authorization-provider-boundary", evaluate: runAuthorizationProviderBoundaryCheck },
  { id: "check-domain-judgment-single-definition", evaluate: runDomainJudgmentSingleDefinitionCheck },
  { id: "check-task-event-aggregate-entry", evaluate: runTaskEventAggregateEntryCheck },
  { id: "check-write-coordinator-boundary", evaluate: runWriteCoordinatorBoundaryCheck },
  { id: "check-bypass-write-boundary", evaluate: runBypassWriteBoundaryCheck },
  { id: "check-write-road-registry", evaluate: runWriteRoadRegistryCheck },
  { id: "check-writer-isolate", evaluate: runWriterIsolateCheck },
  { id: "check-integrity-single-source", evaluate: runIntegritySingleSourceCheck },
  { id: "check-status-vocabulary", evaluate: runStatusVocabularyCheck },
  { id: "check-relation-canonical-direction", evaluate: runRelationCanonicalDirectionCheck },
  { id: "check-relation-cycle-substrate", evaluate: runRelationCycleSubstrateCheck },
  { id: "migration-boundary", evaluate: runMigrationBoundaryCheck },
  { id: "fleet-transfer-boundary", evaluate: runFleetTransferBoundaryCheck },
  { id: "check-c4-architecture", evaluate: runC4ArchitectureCheck },
  { id: "check-import-boundaries", evaluate: runImportBoundariesCheck },
  { id: "check-kernel-dead-exports", evaluate: runKernelDeadExportsCheck },
  { id: "check-api-contract-registry", evaluate: runApiContractRegistryCheck },
  { id: "schema-closure", evaluate: runDerivedContractsAndSchemaClosureCheck },
  { id: "check-schema-contracts", evaluate: runSchemaContractsCheck },
  { id: "check-schema-field-coverage", evaluate: runSchemaFieldCoverageCheck },
  { id: "check-implementation-contracts", evaluate: runImplementationContractsCheck },
  { id: "check-entity-doc-contract", evaluate: runEntityDocContractCheck },
  { id: "check-cli-contracts", evaluate: runCliContractsCheck },
  { id: "entity-id-links", evaluate: runEntityIdLinksCheck },
  { id: "dependency-policy", evaluate: runDependencyPolicyLockCheck },
  { id: "check-file-complexity", evaluate: runFileComplexityCheck },
  { id: "check-sync-subprocess", evaluate: runSyncSubprocessCheck },
  { id: "check-windows-portability", evaluate: runWindowsPortabilityCheck },
  { id: "check-fallback-boundaries", evaluate: runFallbackBoundariesCheck },
  { id: "check-self-repo-path-literals", evaluate: runSelfRepoPathLiteralsCheck },
  { id: "check-test-temp-cleanup", evaluate: runTestTempCleanupCheck },
  { id: "scan-forbidden-symbols", evaluate: runForbiddenSymbolsCheck },
  { id: "check-private-boundary", evaluate: runPrivateBoundaryCheck },
  { id: "check-docs-release-map", evaluate: runDocsReleaseMapCheck },
  { id: "check-test-and-gate-meta", evaluate: runTestAndGateMetaCheck },
  { id: "eslint-syntax-parity", evaluate: runEslintSyntaxParityCheck },
];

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
  } = {},
): Promise<VerifyOntologyReport> {
  const started = performance.now();
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const selectedIds = options.checks ? new Set(options.checks) : null;
  if (selectedIds) {
    const known = new Set(ONTOLOGY_CHECKS.map((c) => c.id));
    for (const id of selectedIds) {
      if (!known.has(id)) throw new Error(`Unknown ontology check id: ${id}`);
    }
  }
  const activeChecks = selectedIds ? ONTOLOGY_CHECKS.filter((c) => selectedIds.has(c.id)) : ONTOLOGY_CHECKS;
  const ctx = openOntologyVerifyContext(rootDir, { baseRef: options.baseRef });

  const previousCwd = process.cwd();
  if (rootDir !== previousCwd) process.chdir(rootDir);
  const results: (CheckResult & { readonly durationMs: number })[] = [];
  try {
    await withSharedScanContext(rootDir, async () => {
      for (const spec of activeChecks) {
        const t0 = performance.now();
        let result: CheckResult;
        try {
          result = await spec.evaluate(ctx);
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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
