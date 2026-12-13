import path from "node:path";
import ts from "typescript";
import { analyzeModuleClosure } from "../analyze-module-closure.mjs";
import { checkDomainJudgmentSingleDefinition } from "../check-domain-judgment-single-definition.mjs";
import { checkAggregateEventSitesWithContext } from "./checks-aggregate-entry.ts";
import { checkFleetTransferBoundaryWithContext } from "./checks-fleet-transfer.ts";
import { checkBypassWriteBoundaryWithContext } from "./checks-write-boundary.ts";
import {
  findW3WriteAuthorityViolationsWithContext,
  findWriteRoadRegistryViolationsWithContext,
} from "./checks-write-coordinator.ts";
import { runHaImportRulesFast } from "./import-rules-fast.ts";
import { checkRelationCanonicalDirection } from "./relation-canonical-helper.ts";
import {
  buildStateStoreIndex,
  collectStatusDeclarationSites,
  collectStatusVocabularyFindings,
} from "../check-status-vocabulary.mjs";
import { entryValues, loadGateAllowlist } from "../gate-allowlists/load-gate-allowlist.mjs";
import { checkC4ArchitectureWithContext } from "./checks-c4.ts";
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
  const result = checkAggregateEventSitesWithContext(ctx);
  return {
    id: "check-task-event-aggregate-entry",
    ok: result.violations.length === 0,
    violations: result.violations,
    summary: `${result.siteCount} aggregate event construction sites`,
  };
}

export async function runWriteCoordinatorBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = findW3WriteAuthorityViolationsWithContext(ctx);
  return {
    id: "check-write-coordinator-boundary",
    ok: violations.length === 0,
    violations,
    summary: "RepoCell -> event store write authority",
  };
}

export async function runBypassWriteBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const result = checkBypassWriteBoundaryWithContext(ctx);
  return {
    id: "check-bypass-write-boundary",
    ok: result.violations.length === 0,
    violations: result.violations,
    summary: `${result.signalCount} persistent write/table/cache signals`,
  };
}

export async function runWriteRoadRegistryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = findWriteRoadRegistryViolationsWithContext(ctx, "tools/write-road-registry.json", {
    skipW3WriteAuthority: true,
  });
  return {
    id: "check-write-road-registry",
    ok: violations.length === 0,
    violations,
    summary: "write-road-registry/v2 verified",
  };
}

const WRITER_ENTRIES = [
  { mode: "sqlite", entry: "packages/daemon/src/writer-cell/repo-writer-worker.ts" },
  { mode: "pg", entry: "packages/daemon/src/writer-cell/repo-writer-worker-pg.ts" },
  { mode: "cloud", entry: "packages/daemon/src/writer-cell/cloud-writer-shard.ts" },
  { mode: "pg", entry: "packages/daemon/src/writer-cell/cloud-writer-pg-repository.ts" },
] as const;
const WRITER_FORBIDDEN_PACKAGES = /(?:^|\/)node_modules\/(?:node-pty|ws|undici|fast-check|pure-rand)(?:\/|$)/u;
const WRITER_FORBIDDEN_WORKSPACE =
  /(?:^|\/)packages\/(?:cli|gui|authorization\/src\/keycloak)\/|packages\/application\/src\/queries\/|local-version-control-system|packages\/daemon\/src\/(?:runtime-engine|fleet-sync|daemon-host)\//u;
const WRITER_FORBIDDEN_BUILTIN = new Set([
  "node:child_process",
  "node:http",
  "node:https",
  "node:http2",
  "node:net",
  "node:tls",
  "node:dgram",
  "node:dns",
]);
const WRITER_PG_TRANSPORT_BUILTIN = new Set(["node:net", "node:tls", "node:dns"]);

function withoutPgTransport(analysis: any): Set<string> {
  const edges = new Map<string, string[]>();
  for (const edge of analysis.edges) {
    if (edge.from === "packages/storage/src/postgres/transaction.ts" && edge.specifier === "pg") continue;
    const next = edges.get(edge.from) ?? [];
    next.push(edge.to);
    edges.set(edge.from, next);
  }
  const reachable = new Set<string>([analysis.entry]);
  const queue = [analysis.entry];
  for (let i = 0; i < queue.length; i++) {
    for (const next of edges.get(queue[i]) ?? []) {
      if (!reachable.has(next)) {
        reachable.add(next);
        queue.push(next);
      }
    }
  }
  return reachable;
}

export async function runWriterIsolateCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations: string[] = [];
  for (const { mode, entry } of WRITER_ENTRIES) {
    const analysis = analyzeModuleClosure({ root: ctx.rootDir, entry });
    const usesPgAdapter = mode === "pg";
    const unprivileged = usesPgAdapter ? withoutPgTransport(analysis) : null;
    const daemonModules = analysis.modules.filter((m: any) => m.path.startsWith("packages/daemon/")).length;
    if (daemonModules > 60) violations.push(`${entry}: daemon closure ${daemonModules} exceeds 60`);
    for (const mod of analysis.modules) {
      const target = mod.path;
      if (WRITER_FORBIDDEN_PACKAGES.test(target) || WRITER_FORBIDDEN_WORKSPACE.test(target)) {
        violations.push(`${entry}: forbidden module ${target}`);
      }
      if (
        mode === "sqlite" &&
        /(?:node_modules\/(?:pg(?:-[^/]+)?|@electric-sql\/pglite)\/|packages\/storage\/src\/(?:pg|postgres)\/)/u.test(
          target,
        )
      ) {
        violations.push(`${entry}: SQLite writer loads an external database driver: ${target}`);
      }
      if (
        target.startsWith("packages/daemon/") &&
        /\b(?:syncCapability|asyncCapability)\s*\(|harness-repo-writer-capability-call/u.test(ctx.readText(target))
      ) {
        violations.push(`${entry}: forbidden host capability bridge in ${target}`);
      }
    }
    for (const { to, from, specifier } of analysis.edges) {
      if (specifier === "effect" || specifier === "@harness-anything/kernel") {
        violations.push(`${entry}: runtime root barrel ${specifier} in ${from}`);
      }
      if (
        WRITER_FORBIDDEN_BUILTIN.has(to) &&
        (!usesPgAdapter || !WRITER_PG_TRANSPORT_BUILTIN.has(to) || unprivileged!.has(to))
      ) {
        violations.push(`${entry}: forbidden process/network capability ${to}`);
      }
    }
    for (const item of analysis.unresolvedImports) {
      if (
        usesPgAdapter &&
        item.specifier === "pg-native" &&
        item.path.endsWith("node_modules/pg/lib/native/client.js")
      ) {
        continue;
      }
      violations.push(`${entry}: unresolved import ${item.specifier} in ${item.path}`);
    }
  }
  const deduped = [...new Set(violations)];
  return {
    id: "check-writer-isolate",
    ok: deduped.length === 0,
    violations: deduped,
    summary: `${WRITER_ENTRIES.length} writer entry closures verified`,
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
    if (!text.includes(markerTag)) continue;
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
  const alt = [...allSymbols].join("|");
  const declRe = new RegExp(
    `(?:\\bfunction\\s*\\*?\\s*|\\b(?:const|let|var|class)\\s+)(?:${alt})\\b|^\\s*(?:async\\s+|static\\s+|private\\s+|public\\s+|protected\\s+|get\\s+|set\\s+)*(?:${alt})\\s*\\(|\\b(?:${alt})\\s*:`,
    "mu",
  );
  for (const rel of scannedFiles) {
    const text = ctx.readText(rel);
    if (declRe.test(text)) {
      const candidates = new Set([...allSymbols].filter((s) => text.includes(s)));
      if (candidates.size > 0) {
        for (const symbol of findDefinedSymbols(rel, candidates)) {
          if (claims.get(symbol)?.has(rel)) continue;
          violations.push(
            `${rel}: duplicate ${symbol} implementation; import from ${[...(claims.get(symbol) ?? [])].sort()[0]}`,
          );
        }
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

const MIGRATION_SOURCE_PREFIXES = ["packages/storage/src/", "packages/kernel/src/", "packages/application/src/"];
const MIGRATION_ROOT_PREFIX = "packages/storage/src/migration/";
const MIGRATION_COMPATIBILITY_SYMBOLS = new Set([
  "decodeLegacyEventBytes",
  "readLegacyMigrationSource",
  "readStoppedLegacyGeneration",
  "normalizeLegacyRelationMigrationEvent",
  "normalizeLegacyRelationRecord",
  "legacyRelationManualReason",
  "legacyGenerationSnapshotPath",
  "createImmutableLegacyGenerationSnapshot",
  "createImmutableLegacyGenerationSnapshotFromStoppedRepository",
  "planLegacyGenerationSnapshotConversion",
  "planLegacyGenerationConversion",
  "convertLegacyGeneration",
  "migrateLegacyWriterEpochDatabase",
  "assertLegacyWriterEpochRepoMigrated",
]);
const MIGRATION_IMPORT_ALLOWLIST = new Map<string, Set<string>>([
  [
    "packages/storage/src/index.ts",
    new Set([
      "readLegacyMigrationSource",
      "legacyRelationManualReason",
      "normalizeLegacyRelationMigrationEvent",
      "migrateLegacyWriterEpochDatabase",
    ]),
  ],
  [
    "packages/storage/src/projection/index.ts",
    new Set(["readLegacyMigrationSource", "legacyRelationManualReason", "normalizeLegacyRelationMigrationEvent"]),
  ],
  [
    "packages/storage/src/projection/cold-rebuild-source.ts",
    new Set(["legacyRelationManualReason", "normalizeLegacyRelationMigrationEvent", "normalizeLegacyRelationRecord"]),
  ],
]);
const MIGRATION_IMPLEMENTATION_ALLOWLIST = new Map<string, Set<string>>([
  ["packages/storage/src/projection/cold-rebuild-source.ts", new Set(["readLegacyMigrationSource"])],
  [
    "packages/storage/src/writer-epoch.ts",
    new Set(["migrateLegacyWriterEpochDatabase", "assertLegacyWriterEpochRepoMigrated"]),
  ],
]);
const MIGRATION_RETIRED_IMPORTS = new Set([
  "./legacy-generation-conversion.ts",
  "./legacy-generation-source.ts",
  "./event-shape-migration.ts",
  "./cold-rebuild-source.ts",
  "./relation-migration-normalization.ts",
  "./relation-migration-edges.ts",
]);

export async function runMigrationBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations: string[] = [];
  const files = ctx
    .listFiles(["packages/storage/src", "packages/kernel/src", "packages/application/src"])
    .filter(
      (f) =>
        /\.tsx?$/u.test(f) &&
        MIGRATION_SOURCE_PREFIXES.some((p) => f.startsWith(p)) &&
        !f.startsWith(MIGRATION_ROOT_PREFIX),
    );
  for (const file of files) {
    const source = ctx.readText(file);
    if (!/Legacy|legacy|migration/u.test(source)) continue;
    const allowedBindings = MIGRATION_IMPORT_ALLOWLIST.get(file) ?? new Set<string>();
    const allowedImplementations = MIGRATION_IMPLEMENTATION_ALLOWLIST.get(file) ?? new Set<string>();
    const lineAt = (index: number) => source.slice(0, index).split("\n").length;
    for (const match of source.matchAll(/\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gu)) {
      const name = match[1];
      if (MIGRATION_COMPATIBILITY_SYMBOLS.has(name) && !allowedImplementations.has(name)) {
        violations.push(
          `${file}:${lineAt(match.index)}: compatibility implementation ${name} belongs in the migration boundary`,
        );
      }
    }
    for (const match of source.matchAll(/\b(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\b/gu)) {
      const name = match[1];
      if (MIGRATION_COMPATIBILITY_SYMBOLS.has(name) && !allowedImplementations.has(name)) {
        violations.push(
          `${file}:${lineAt(match.index)}: compatibility implementation ${name} belongs in the migration boundary`,
        );
      }
    }
    for (const match of source.matchAll(/\b(?:import|export)\s+([^;]*?)\s+from\s+["']([^"']+)["']/gu)) {
      const [, bindingText, modulePath] = match;
      const named = /\{([^}]*)\}/u.exec(bindingText)?.[1];
      const names = new Set(
        (named ? named.split(",") : [])
          .map(
            (n) =>
              n
                .trim()
                .replace(/^type\s+/u, "")
                .split(/\s+as\s+/u)[0],
          )
          .filter((n) => MIGRATION_COMPATIBILITY_SYMBOLS.has(n)),
      );
      const isRetired = MIGRATION_RETIRED_IMPORTS.has(modulePath);
      const migrationImport = modulePath.includes("/migration/") || modulePath.startsWith("./migration/");
      if ((isRetired || migrationImport) && !bindingText.includes("{")) {
        violations.push(
          `${file}:${lineAt(match.index)}: implementation import ${modulePath} bypasses the migration boundary`,
        );
      }
      for (const name of names) {
        if (!allowedBindings.has(name)) {
          violations.push(
            `${file}:${lineAt(match.index)}: compatibility import ${name} is not registered for this boundary entrypoint`,
          );
        }
      }
    }
  }
  return {
    id: "migration-boundary",
    ok: violations.length === 0,
    violations,
    summary: "no migration compatibility leaks",
  };
}

export async function runFleetTransferBoundaryCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = checkFleetTransferBoundaryWithContext(ctx);
  return {
    id: "fleet-transfer-boundary",
    ok: violations.length === 0,
    violations,
    summary: "fleet transfer framing boundary verified",
  };
}

export async function runC4ArchitectureCheck(ctx: OntologyVerifyContext): Promise<CheckResult> {
  const violations = checkC4ArchitectureWithContext(ctx);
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
  const isKernelImport = (rel: string, specifier: string): boolean => {
    const resolved = specifier.startsWith(".")
      ? path
          .relative(ctx.rootDir, path.normalize(path.join(ctx.rootDir, path.dirname(rel), specifier)))
          .split(path.sep)
          .join("/")
      : "";
    return (
      specifier === "@harness-anything/kernel" ||
      specifier.startsWith("@harness-anything/kernel/") ||
      specifier.includes("kernel/src/") ||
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
      if (!specifier || !isKernelImport(rel, specifier)) continue;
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
