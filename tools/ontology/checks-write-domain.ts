import path from "node:path";
import ts from "typescript";
import { checkDomainJudgmentSingleDefinition } from "../check-domain-judgment-single-definition.mjs";
import { runHaImportRulesFast } from "./import-rules-fast.ts";
import { checkRelationCanonicalDirection } from "./relation-canonical-helper.ts";
import {
  buildStateStoreIndex,
  collectStatusDeclarationSites,
  collectStatusVocabularyFindings,
} from "../check-status-vocabulary.mjs";
import {
  aggregateEventFamiliesFromSnapshot,
  checkAggregateEventConstructionSites,
  scanAggregateEventConstructionSites,
} from "../check-task-event-aggregate-entry.mjs";
import { findW3WriteAuthorityViolations } from "../check-write-coordinator-boundary.mjs";
import { findWriteRoadRegistryViolations } from "../check-write-road-registry.mjs";
import { checkWriterIsolate } from "../check-writer-isolate.mjs";
import { entryValues, loadGateAllowlist } from "../gate-allowlists/load-gate-allowlist.mjs";
import { checkBypassWriteBoundary } from "../check-bypass-write-boundary.mjs";
import { checkMigrationBoundary, formatMigrationBoundaryErrors } from "../gates/migration-boundary.mjs";
import { checkFleetTransferBoundary } from "../gates/fleet-transfer-boundary.mjs";
import { checkArchitecture } from "../check-c4-architecture.mjs";
import type { CheckResult } from "./checks-ontology.ts";
import { TEST_OR_FIXTURE_RE, type OntologyVerifyContext } from "./context.ts";

export async function runDomainJudgmentSingleDefinitionCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const kinds = ctx.getClosureSnapshot().kinds;
  const violations = checkDomainJudgmentSingleDefinition(ctx.rootDir, kinds);
  return {
    id: "check-domain-judgment-single-definition",
    ok: violations.length === 0,
    violations,
    summary: `${kinds.length} entity kinds checked`,
  };
}

export async function runTaskEventAggregateEntryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const families = aggregateEventFamiliesFromSnapshot(ctx.getStateAuthoritySnapshot());
  const sites = scanAggregateEventConstructionSites(ctx.rootDir, families);
  const violations = checkAggregateEventConstructionSites(sites, { families });
  return {
    id: "check-task-event-aggregate-entry",
    ok: violations.length === 0,
    violations,
    summary: `${sites.length} aggregate event construction sites`,
  };
}

export async function runWriteCoordinatorBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = findW3WriteAuthorityViolations(ctx.rootDir);
  return {
    id: "check-write-coordinator-boundary",
    ok: violations.length === 0,
    violations,
    summary: "RepoCell -> event store write authority",
  };
}

export async function runBypassWriteBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const result = checkBypassWriteBoundary(ctx.rootDir, {
    contracts: ctx.getStateAuthoritySnapshot().stateStores,
  });
  const violations = result.violations.map(
    (finding: any) =>
      `${finding.path ? `${finding.path}:${finding.line}:${finding.column}` : finding.key} [${finding.key}]: ${finding.message}`,
  );
  return {
    id: "check-bypass-write-boundary",
    ok: violations.length === 0,
    violations,
    summary: `${result.findings.length} persistent write/table/cache signals`,
  };
}

export async function runWriteRoadRegistryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = findWriteRoadRegistryViolations(ctx.rootDir);
  return {
    id: "check-write-road-registry",
    ok: violations.length === 0,
    violations,
    summary: "write-road-registry/v2 verified",
  };
}

export async function runWriterIsolateCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const result = checkWriterIsolate(ctx.rootDir);
  return {
    id: "check-writer-isolate",
    ok: result.ok,
    violations: result.violations,
    summary: `${result.samples.length} writer entry closures verified`,
  };
}

export async function runIntegritySingleSourceCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const markerTag = "@canonical-substrate";
  const markerLinePattern = /\/\/\s*@canonical-substrate\b([^\n]*)/gu;
  const identifierPattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
  const scannedFiles = ctx
    .listFiles(["packages"])
    .filter((file) => /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(file) && !file.endsWith(".d.ts"));
  if (scannedFiles.length === 0) {
    return {
      id: "check-integrity-single-source",
      ok: false,
      violations: ["required scan root packages has no source files"],
      summary: "0 files",
    };
  }
  const violations: string[] = [];
  const claims = new Map<string, Set<string>>();
  for (const rel of scannedFiles) {
    const text = ctx.readText(rel);
    for (const match of text.matchAll(markerLinePattern)) {
      const symbols: string[] = [];
      for (const token of match[1].split(/\s+/u)) {
        if (token === "") continue;
        if (!identifierPattern.test(token)) break;
        symbols.push(token);
      }
      if (symbols.length === 0) {
        violations.push(`${rel}: ${markerTag} marker declares no symbols`);
        continue;
      }
      for (const symbol of symbols) {
        if (!claims.has(symbol)) claims.set(symbol, new Set());
        claims.get(symbol)!.add(rel);
      }
    }
  }
  if (claims.size === 0) {
    violations.push(`no ${markerTag} declarations found under packages`);
  }

  const findDefinedSymbols = (rel: string, symbols: Set<string>): Set<string> => {
    const defined = new Set<string>();
    const sf = ctx.getSourceFile(rel);
    const isFn = (n: ts.Expression | undefined): boolean => {
      let cur = n;
      while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur))) {
        cur = cur.expression;
      }
      return Boolean(cur && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)));
    };
    const visit = (node: ts.Node): void => {
      let name: string | null = null;
      if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        name = node.name?.text ?? null;
      } else if (ts.isVariableDeclaration(node)) {
        name = ts.isIdentifier(node.name) ? node.name.text : null;
      } else if (
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)
      ) {
        name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
      } else if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
        name = isFn(node.initializer) ? node.name.text : null;
      } else if (
        ts.isPropertyDeclaration(node) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
        node.initializer
      ) {
        name = isFn(node.initializer) ? node.name.text : null;
      }
      if (name !== null && symbols.has(name)) defined.add(name);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return defined;
  };

  for (const [symbol, files] of claims) {
    if (files.size > 1) {
      violations.push(`${markerTag} claims for ${symbol} in multiple files: ${[...files].sort().join(", ")}`);
    }
    for (const claim of files) {
      if (!findDefinedSymbols(claim, new Set([symbol])).has(symbol)) {
        violations.push(`${claim}: ${markerTag} marker does not define ${symbol} in this file`);
      }
    }
  }
  const allSymbols = new Set(claims.keys());
  for (const rel of scannedFiles) {
    const text = ctx.readText(rel);
    const candidates = new Set([...allSymbols].filter((s) => text.includes(s)));
    if (candidates.size > 0) {
      for (const symbol of findDefinedSymbols(rel, candidates)) {
        if (claims.get(symbol)?.has(rel)) continue;
        violations.push(
          `${rel}: duplicate ${symbol} implementation; import from ${[...(claims.get(symbol) ?? [])].sort()[0]}`,
        );
      }
    }
    const hashAuthority = claims.get("stableStringify");
    if (!hashAuthority?.has(rel) && /createHash\(\s*["']sha256["']\s*\)\.update\(\s*stableStringify\(/u.test(text)) {
      violations.push(
        `${rel}: duplicate stable payload hash implementation; import from packages/kernel/src/integrity/stable-hash.ts`,
      );
    }
  }
  return {
    id: "check-integrity-single-source",
    ok: violations.length === 0,
    violations,
    summary: `${claims.size} canonical integrity symbols`,
  };
}

export async function runStatusVocabularyCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const register = await ctx.importRepoModule("packages/kernel/src/domain/status-vocabulary.ts");
  const { entityKindContracts } = await ctx.importRepoModule("packages/kernel/src/domain/entity-kind-registry.ts");
  const sourcesByFile = new Map<string, string>();
  for (const rel of ctx.listFiles(["packages"])) {
    if (
      !/\.(?:ts|tsx|mts)$/u.test(rel) ||
      /(?:^|\/)(?:test|tests|fixtures)\//u.test(rel) ||
      /\.(?:test|spec|vitest)\.[cm]?tsx?$/u.test(rel)
    ) {
      continue;
    }
    sourcesByFile.set(rel, ctx.readText(rel).replaceAll("\r\n", "\n"));
  }
  const sites = collectStatusDeclarationSites(sourcesByFile);
  const storeIndex = buildStateStoreIndex(entityKindContracts);
  const kernelModules = new Map<string, any>();
  const modulePaths = [
    ...new Set<string>(
      register.statusVocabularies
        .filter((v: any) => v.module.startsWith("packages/kernel/src/domain/") && !v.anchor.startsWith("#"))
        .map((v: any) => v.module),
    ),
  ];
  for (const file of modulePaths) {
    try {
      kernelModules.set(file, await ctx.importRepoModule(file));
    } catch {
      kernelModules.set(file, null);
    }
  }
  const violations = collectStatusVocabularyFindings({ register, sourcesByFile, sites, storeIndex, kernelModules });
  return {
    id: "check-status-vocabulary",
    ok: violations.length === 0,
    violations,
    summary: "status vocabulary single-source verified",
  };
}

export async function runRelationCanonicalDirectionCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = await checkRelationCanonicalDirection(ctx);
  return {
    id: "check-relation-canonical-direction",
    ok: violations.length === 0,
    violations,
    summary: "canonical relation direction verified",
  };
}

export async function runRelationCycleSubstrateCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const canonicalPath = "packages/kernel/src/domain/relation-cycle.ts";
  const canonicalFunction = "findRelationCycleWitnesses";
  const findings: string[] = [];
  if (!ctx.hasFile(canonicalPath)) {
    findings.push(`${canonicalPath}: missing canonical relation cycle substrate`);
  } else {
    const canonicalText = ctx.readText(canonicalPath);
    const count = [
      ...canonicalText.matchAll(
        new RegExp(`\\bexport\\s+function\\s+${canonicalFunction}\\s*\\([^)]*\\)[^{]*\\{`, "gu"),
      ),
    ].length;
    if (count !== 1) {
      findings.push(`${canonicalPath}: expected 1 exported ${canonicalFunction}, found ${count}`);
    }
  }
  for (const rel of ctx
    .listFiles(["packages", "tools"])
    .filter((f) => /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(f) && !TEST_OR_FIXTURE_RE.test(f) && f !== canonicalPath)) {
    const text = ctx.readText(rel);
    if (!/\b(?:RelationGraphEdgeRow|EntityRelationRecord|relationType|sourceRef|targetRef)\b/u.test(text)) continue;
    const looksLikeCycle =
      /\b(?:detect|find|assert)[A-Za-z0-9_]*Cycle[A-Za-z0-9_]*\s*\(/u.test(text) &&
      /\bvisiting\s*=\s*new\s+Set\b/u.test(text) &&
      /\bvisited\s*=\s*new\s+Set\b/u.test(text) &&
      /\b(?:stack|pathStack)\s*=\s*\[\]/u.test(text) &&
      /\bfunction\s+visit\s*\(/u.test(text);
    if (looksLikeCycle && !text.includes(canonicalFunction)) {
      findings.push(
        `${rel}: entity relation cycle detection must delegate to ${canonicalPath}#${canonicalFunction}, not implement a second DFS substrate`,
      );
    }
  }
  return {
    id: "check-relation-cycle-substrate",
    ok: findings.length === 0,
    violations: findings,
    summary: "single relation cycle substrate",
  };
}

export async function runMigrationBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const errors = checkMigrationBoundary(ctx.rootDir);
  const violations = formatMigrationBoundaryErrors(errors);
  return {
    id: "migration-boundary",
    ok: violations.length === 0,
    violations,
    summary: "no migration compatibility leaks",
  };
}

export async function runFleetTransferBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = checkFleetTransferBoundary(ctx.rootDir);
  return {
    id: "fleet-transfer-boundary",
    ok: violations.length === 0,
    violations,
    summary: "fleet transfer framing boundary verified",
  };
}

export async function runC4ArchitectureCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const result = await checkArchitecture(ctx.rootDir);
  // Note: Inside a linked worktree, `../../harness/context/architecture/model/model.c4` belongs
  // to the canonical private ledger outside this repository; filter external canonical-ledger
  // model drift while enforcing all code C4 boundaries & in-repo model checks.
  const violations = result.violations.filter(
    (v: string) => !v.startsWith("../../harness/context/architecture/model/model.c4:"),
  );
  return {
    id: "check-c4-architecture",
    ok: violations.length === 0,
    violations,
    summary: "C4 9-package & 4-plane architecture verified",
  };
}

export async function runImportBoundariesCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = runHaImportRulesFast(ctx);
  return {
    id: "check-import-boundaries",
    ok: violations.length === 0,
    violations,
    summary: "HA import, SQL, cache-driver & fleet-write boundaries verified",
  };
}

export async function runKernelDeadExportsCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const kernelEntry = "packages/kernel/src/index.ts";
  const allowlist = loadGateAllowlist("check-kernel-dead-exports", {
    allowlistRoot: path.join(ctx.rootDir, "tools/gate-allowlists"),
    requiredSections: ["zeroConsumptionExports"],
    report: false,
  });
  const allowedZeroExports = new Set<string>(entryValues(allowlist.zeroConsumptionExports));
  const { program, checker } = ctx.getProgram();
  const source = program.getSourceFile(path.resolve(ctx.rootDir, kernelEntry));
  if (!source) {
    return {
      id: "check-kernel-dead-exports",
      ok: false,
      violations: [`${kernelEntry} is not in the shared TypeScript program`],
      summary: "0 exports",
    };
  }
  const symbol = checker.getSymbolAtLocation(source);
  if (!symbol) {
    return {
      id: "check-kernel-dead-exports",
      ok: false,
      violations: [`${kernelEntry} has no module symbol`],
      summary: "0 exports",
    };
  }
  const exportedNames = checker
    .getExportsOfModule(symbol)
    .filter(
      (item) =>
        !item.declarations?.some((decl) =>
          decl.getSourceFile().fileName.replaceAll("\\", "/").includes("/packages/kernel/src/ports/"),
        ),
    )
    .map((item) => String(item.escapedName))
    .filter((name) => name !== "default" && !name.startsWith("__"))
    .sort((a, b) => a.localeCompare(b));

  const importPattern =
    /\b(?:import|export)\s+(?:type\s+)?(?:[^"']*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
  const consumerFiles = ctx
    .listFiles(["packages", "tools"])
    .filter(
      (rel) =>
        /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(rel) &&
        !TEST_OR_FIXTURE_RE.test(rel) &&
        !rel.startsWith("packages/kernel/src/"),
    );

  const consumedNames = new Set<string>();
  const matchesKernelImport = (rel: string, specifier: string): boolean => {
    if (specifier === "@harness-anything/kernel" || specifier.startsWith("@harness-anything/kernel/")) return true;
    if (specifier.includes("kernel/src/")) return true;
    if (!specifier.startsWith(".")) return false;
    const resolved = path
      .relative(ctx.rootDir, path.normalize(path.join(ctx.rootDir, path.dirname(rel), specifier)))
      .split(path.sep)
      .join("/");
    return (
      resolved === "packages/kernel/src/index.ts" ||
      resolved.startsWith("packages/kernel/src/") ||
      resolved === "packages/kernel/src/index" ||
      resolved.startsWith("packages/kernel/src/index.")
    );
  };

  for (const rel of consumerFiles) {
    const text = ctx.readText(rel);
    for (const match of text.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier || !matchesKernelImport(rel, specifier)) continue;
      const stmt = match[0];
      const named = /\{([\s\S]*?)\}/u.exec(stmt);
      if (named) {
        for (const raw of named[1].split(",")) {
          const part = raw.trim().replace(/^type\s+/u, "");
          if (!part) continue;
          const orig = part.split(/\s+as\s+/u)[0]?.trim();
          if (orig) consumedNames.add(orig);
        }
      }
      const ns = /^import\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\b/u.exec(stmt.trim())?.[1];
      if (ns) {
        const escaped = ns.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        for (const prop of text.matchAll(new RegExp(`(?<![\\w$])${escaped}\\.([A-Za-z_$][\\w$]*)`, "gu"))) {
          consumedNames.add(prop[1]);
        }
      }
    }
  }

  const zeroConsumption = exportedNames.filter((name) => !consumedNames.has(name));
  const violations: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const entry of allowlist.zeroConsumptionExports) {
    if (typeof entry.until !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(entry.until)) {
      violations.push(`allowlist entry ${entry.value} must have a valid YYYY-MM-DD until date`);
    } else if (entry.until < today) {
      violations.push(`allowlist entry ${entry.value} expired on ${entry.until}`);
    }
  }
  for (const name of zeroConsumption) {
    if (!allowedZeroExports.has(name)) {
      violations.push(`kernel export ${name} has zero non-test consumers and is not allowlisted`);
    }
  }
  for (const name of allowedZeroExports) {
    if (!zeroConsumption.includes(name)) {
      violations.push(`allowlist entry ${name} is stale because the export now has a consumer or no longer exists`);
    }
  }
  return {
    id: "check-kernel-dead-exports",
    ok: violations.length === 0,
    violations,
    summary: `${exportedNames.length} kernel exports, ${zeroConsumption.length} allowlisted zero-consumption`,
  };
}
