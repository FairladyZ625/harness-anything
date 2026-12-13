import path from "node:path";
import ts from "typescript";
import { entryValues, loadGateAllowlist } from "../gate-allowlists/load-gate-allowlist.mjs";
import { cacheDriverCatalog } from "./checks-write-boundary.ts";
import { TEST_OR_FIXTURE_RE, type OntologyVerifyContext } from "./context.ts";

const IMPORT_PATTERN =
  /\b(?:import|export)\s+(?:type\s+)?(?:[^"']*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
const OLD_RUNTIME_PATTERN = /scripts\/(?:kernel\/task|lib\/task-)|(?:^|\/)(?:states|policies)\.mts$|TaskBinding/;
const FLEET_WRITE_CLIENT_NAMES = new Set([
  "runFleetWriteClient",
  "runFleetUploadClient",
  "runFleetRuntimeEventClient",
  "runFleetRuntimeArchiveClient",
  "runFleetTaskCommandClient",
  "runFleetScheduleCommandClient",
]);
const FLEET_WRITE_PORT = "packages/daemon/src/daemon-host/fleet-edge-write.ts";
const REPO_FIXTURE_BOUNDARY_EXCEPTIONS = new Set([
  "packages/storage/test/store/daemon-registry.test.ts",
  "packages/daemon/test/repo-settings.fixture.ts",
  "packages/daemon/test/repo-bootstrap-configure-only.test.ts",
  "packages/daemon/test/json-rpc-task-settlement.integration.test.ts",
  "packages/daemon/test/json-rpc-repocell-lifecycle.integration.test.ts",
  "packages/daemon/test/replica-cut-store.integration.test.ts",
  "packages/daemon/test/fleet-center-lifecycle.integration.test.ts",
  "packages/daemon/test/fleet-edge-startup-read.integration.test.ts",
  "packages/daemon/test/fleet-transport-scale.integration.test.ts",
  "packages/daemon/test/fixtures/g1-write-cost-scaling.ts",
  "packages/daemon/test/daemon-host-recovery.test.ts",
  "packages/cli/test/daemon-autostart-cli.fixture.ts",
  "packages/cli/test/offline-storage.integration.test.ts",
  "packages/daemon/test/daemon-build-drain.integration.test.ts",
  "packages/daemon/test/runtime-execution-logout.integration.test.ts",
  "packages/daemon/test/schedule-fleet-agent-claim.integration.test.ts",
  "packages/daemon/test/worker-catalog-reads.integration.test.ts",
  "packages/daemon/test/fleet-write-wait-budget.integration.test.ts",
]);
const LEDGER_RUNTIME_SOURCE = /^packages\/(?:kernel|application|cli|daemon|gui-fde|gui|preset)\/src\//u;
const RAW_SQL_PATTERN =
  /\b(?:SELECT\s+[\s\S]{1,240}?\s+FROM|INSERT\s+INTO|UPDATE\s+[A-Za-z_][\w.]*\s+SET|DELETE\s+FROM|CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)|PRAGMA\s+[A-Za-z_])/u;
const BACKEND_BRANCH_PATTERN =
  /\b(?:backend|storageBackend|storage\.backend)\s*[!=]==?\s*["'](?:sqlite|postgres)["']|["'](?:sqlite|postgres)["']\s*[!=]==?\s*[^\n;]{0,48}?(?:backend|storageBackend)\b/u;
const DATABASE_DRIVER_PATTERN =
  /^(?:node:sqlite|better-sqlite3|sqlite3|pg|postgres|mysql2?|mongodb|@effect\/sql(?:\/|$)|@electric-sql\/|drizzle-orm(?:\/|$)|kysely(?:\/|$)|prisma(?:\/|$))/u;
const CROSS_PACKAGE_REL_SRC_RE = /^(?:\.\.\/)+(?:application|kernel|daemon|preset|cli)\/src\//u;

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:"'])\/\/.*$/gmu, "$1");
}

function repoFixtureImportMatch(text: string): boolean {
  for (const match of text.matchAll(IMPORT_PATTERN)) {
    const statement = match[0];
    const specifier = match[1] ?? match[2] ?? match[3];
    if (
      /\b(?:registerDaemonRepo|openRepoCell)\b/u.test(statement) &&
      /(?:@harness-anything\/kernel|(?:repo-cell|repo-cell-open))/u.test(specifier)
    ) {
      return true;
    }
  }
  return false;
}

function parseSpecifierListNames(specifierList: string, mode: "imported" | "exported"): Set<string> {
  const names = new Set<string>();
  for (const rawPart of specifierList.split(",")) {
    const part = rawPart.trim().replace(/^type\s+/u, "");
    if (!part) continue;
    const [left, right] = part
      .split(/\s+as\s+/u)
      .map((value) => value.trim())
      .filter(Boolean);
    const name = mode === "exported" ? (right ?? left) : left;
    if (name) names.add(name);
  }
  return names;
}

function extractLocalExportNames(text: string): Set<string> {
  const names = new Set<string>();
  const declRe =
    /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)/gu;
  for (const match of text.matchAll(declRe)) names.add(match[1]);
  for (const match of text.matchAll(/\bexport\s+\{([^}]*)\}(?:\s+from\b)?/gsu)) {
    for (const name of parseSpecifierListNames(match[1], "exported")) names.add(name);
  }
  return names;
}

function extractReexportedNames(statement: string, targetText: string): Set<string> {
  const trimmed = statement.trim();
  const nsMatch = /^export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\b/u.exec(trimmed);
  if (nsMatch) return new Set([nsMatch[1]]);
  if (/^export\s+(?:type\s+)?\*\s+from\b/u.test(trimmed)) return extractLocalExportNames(targetText);
  const namedMatch = /\bexport\s+(?:type\s+)?\{([^}]*)\}\s+from\b/su.exec(statement);
  return namedMatch ? parseSpecifierListNames(namedMatch[1], "exported") : new Set();
}

function packageSourceRootFromPath(rel: string): string | undefined {
  return /^(packages\/(?:authorization\/src\/[^/]+|[^/]+\/src))\//u.exec(rel)?.[1];
}

function wildcardMatch(value: string, pattern: string): string | null {
  const [prefix, suffix] = pattern.split("*");
  if (!suffix || !value.startsWith(prefix) || !value.endsWith(suffix)) return null;
  return value.slice(prefix.length, value.length - suffix.length);
}

function exportTarget(entry: any): string | null {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  for (const condition of ["default", "import", "node"]) {
    const target = exportTarget(entry[condition]);
    if (target !== null) return target;
  }
  return null;
}

function mapExportTarget(entry: any, mapper: (v: string) => string): any {
  if (typeof entry === "string") return mapper(entry);
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  return Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, mapExportTarget(v, mapper)]));
}

export function runHaImportRulesFast(ctx: OntologyVerifyContext): string[] {
  const violations: string[] = [];
  const allowlist = loadGateAllowlist("check-import-boundaries", {
    allowlistRoot: path.join(ctx.rootDir, "tools/gate-allowlists"),
    requiredSections: [
      "guiAdapterCompositionRoots",
      "cliAdapterCompositionRoots",
      "kernelStoreCompositionRoots",
      "cliAdapterKnownDebt",
    ],
    report: false,
  });
  const guiAdapterCompositionRoots = new Set(entryValues(allowlist.guiAdapterCompositionRoots));
  const cliAdapterCompositionRoots = new Set(entryValues(allowlist.cliAdapterCompositionRoots));
  const kernelStoreCompositionRoots = new Set(entryValues(allowlist.kernelStoreCompositionRoots));
  const cliAdapterKnownDebt = new Set(entryValues(allowlist.cliAdapterKnownDebt));

  const workspacePackagesByName = new Map<string, { name: string; rootRel: string; exports: any }>();
  for (const pkgFile of ctx.listFiles(["packages"]).filter((f) => path.posix.basename(f) === "package.json")) {
    const pkgJson = JSON.parse(ctx.readText(pkgFile));
    if (typeof pkgJson.name === "string" && pkgJson.name.length > 0) {
      workspacePackagesByName.set(pkgJson.name, {
        name: pkgJson.name,
        rootRel: path.posix.dirname(pkgFile),
        exports: pkgJson.exports,
      });
    }
  }

  function resolveWorkspacePackageImport(specifier: string): string | null {
    const segments = specifier.split("/");
    const segCount = specifier.startsWith("@") ? 2 : 1;
    const pkg = workspacePackagesByName.get(segments.slice(0, segCount).join("/"));
    if (!pkg) return null;
    const subpath = segments.slice(segCount).join("/");
    const exportKey = subpath ? `./${subpath}` : ".";
    const exportsObj = pkg.exports ?? {};
    let entry = exportsObj[exportKey];
    if (entry === undefined) {
      const pattern = Object.keys(exportsObj)
        .filter((key) => key.includes("*") && wildcardMatch(exportKey, key) !== null)
        .sort((left, right) => right.indexOf("*") - left.indexOf("*") || left.length - right.length)[0];
      if (pattern) {
        const captured = wildcardMatch(exportKey, pattern)!;
        entry = mapExportTarget(exportsObj[pattern], (t) => t.replaceAll("*", captured));
      }
    }
    const target = exportTarget(
      entry ?? (exportKey === "." && typeof exportsObj === "string" ? exportsObj : undefined),
    );
    return target?.startsWith("./") ? path.posix.normalize(path.posix.join(pkg.rootRel, target)) : null;
  }

  function resolveImport(rel: string, specifier: string): string {
    if (specifier.startsWith(".")) return path.posix.normalize(path.posix.join(path.posix.dirname(rel), specifier));
    return resolveWorkspacePackageImport(specifier) ?? specifier;
  }

  const packageSourceFiles = ctx
    .listFiles(["packages"])
    .filter((f) => /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(f) && !f.endsWith(".d.ts"));
  const toolSourceFiles = ctx
    .listFiles(["tools"])
    .filter((f) => /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(f) && !f.endsWith(".d.ts"));
  const knownFiles = new Set([...packageSourceFiles, ...toolSourceFiles]);
  const packageFileSet = new Set(packageSourceFiles);

  function resolveImportFile(rel: string, specifier: string): string | null {
    const baseRel = resolveImport(rel, specifier);
    if (baseRel === specifier && !specifier.startsWith(".")) return null;
    for (const candidate of [
      baseRel,
      `${baseRel}.ts`,
      `${baseRel}.tsx`,
      `${baseRel}.mts`,
      `${baseRel}.js`,
      `${baseRel}.jsx`,
      `${baseRel}.mjs`,
      `${baseRel}/index.ts`,
      `${baseRel}/index.tsx`,
      `${baseRel}/index.mts`,
      `${baseRel}/index.js`,
      `${baseRel}/index.jsx`,
      `${baseRel}/index.mjs`,
    ]) {
      if (knownFiles.has(candidate)) return candidate;
    }
    return null;
  }

  const packageSources = packageSourceFiles.map((rel) => ({ path: rel, text: ctx.readText(rel) }));

  // 1. Cache driver import boundary
  const cacheCandidates = packageSources.filter(
    (s) => s.text.includes("redis") || s.text.includes("CrossProcessCachePort"),
  );
  const hasCacheAdapterCandidate = cacheCandidates.some(({ path: rel }) => {
    if (!rel.startsWith("packages/storage/src/") || TEST_OR_FIXTURE_RE.test(rel)) return false;
    const sf = ctx.getSourceFile(rel);
    const importsDriver = sf.statements.some(
      (st) =>
        ts.isImportDeclaration(st) &&
        ts.isStringLiteral(st.moduleSpecifier) &&
        Object.hasOwn(cacheDriverCatalog, st.moduleSpecifier.text),
    );
    const implementsPort = sf.statements.some(
      (st) =>
        ts.isClassDeclaration(st) &&
        st.heritageClauses?.some(
          (c) =>
            c.token === ts.SyntaxKind.ImplementsKeyword &&
            c.types.some((t) => /(?:^|\.)CrossProcessCachePort$/u.test(t.expression.getText(sf))),
        ),
    );
    return importsDriver && implementsPort;
  });
  const registeredCacheAdapters = new Set<string>(
    hasCacheAdapterCandidate
      ? ctx
          .getStateAuthoritySnapshot()
          .stateStores.flatMap(({ stateStores }: any) =>
            (stateStores ?? [])
              .filter(({ medium }: any) => medium?.kind === "shared-cache")
              .map(({ medium }: any) => medium.adapter.split("#")[0]),
          )
      : [],
  );
  for (const { path: rel, text } of cacheCandidates) {
    if (TEST_OR_FIXTURE_RE.test(rel)) continue;
    const sf = ctx.getSourceFile(rel);
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const mod = st.moduleSpecifier.text;
      if (!Object.hasOwn(cacheDriverCatalog, mod)) continue;
      const adapter =
        /\/\*\s*@gate-identity\s+state-store\/[^\s*]+\s*\*\//u.test(text) &&
        /\bimplements\s+(?:[\w$.]+\.)?CrossProcessCachePort\b/u.test(text);
      if (!rel.startsWith("packages/storage/src/") || !registeredCacheAdapters.has(rel) || !adapter) {
        violations.push(
          `${rel}: cache driver ${mod} must be imported by a registered storage CrossProcessCachePort adapter`,
        );
      }
    }
  }

  // Track edges for barrel orphan-module detection
  const barrelTargets = new Map<string, Set<string>>();
  const incomingTargetFiles = new Set<string>();
  const indexConsumers = new Map<string, Array<Set<string> | "namespace">>();

  for (const { path: rel, text } of packageSources) {
    const isTestOrFixture = TEST_OR_FIXTURE_RE.test(rel);
    const pkgRoot = packageSourceRootFromPath(rel);
    const isPackageIndex = Boolean(pkgRoot && rel === `${pkgRoot}/index.ts`);

    if (
      isTestOrFixture &&
      !REPO_FIXTURE_BOUNDARY_EXCEPTIONS.has(rel) &&
      text.includes("registerDaemonRepo") &&
      repoFixtureImportMatch(text)
    ) {
      violations.push(
        `${rel}: tests must obtain registered/open repositories through packages/daemon/test/repo-settings.fixture.ts`,
      );
    }

    if (rel.startsWith("packages/kernel/src/domain/")) {
      if (/\bfrom\s+["'][^"']*(?:legacy|scripts\/kernel\/task)[^"']*["']/.test(text)) {
        violations.push(`${rel}: domain layer imports legacy runtime`);
      }
    }

    if (LEDGER_RUNTIME_SOURCE.test(rel) && !isTestOrFixture) {
      const code = stripComments(text);
      if (RAW_SQL_PATTERN.test(code)) {
        violations.push(`${rel}: raw SQL belongs to packages/storage, not ledger runtime code`);
      }
      if (BACKEND_BRANCH_PATTERN.test(code)) {
        violations.push(`${rel}: storage backend branch belongs to packages/storage, not ledger runtime code`);
      }
    }

    if (/packages\/(?!kernel\/src\/legacy-fixtures)/.test(rel) && OLD_RUNTIME_PATTERN.test(text)) {
      violations.push(`${rel}: production package references old runtime symbol or path`);
    }

    for (const match of text.matchAll(IMPORT_PATTERN)) {
      const statement = match[0];
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier) continue;
      const targetRel = resolveImportFile(rel, specifier);
      const resolved = resolveImport(rel, specifier);

      if (!isTestOrFixture && specifier.startsWith("..") && CROSS_PACKAGE_REL_SRC_RE.test(specifier)) {
        const ownPkg = /^packages\/([^/]+)\//u.exec(rel)?.[1];
        const targetPkg = /^packages\/([^/]+)\//u.exec(resolved)?.[1];
        if (targetPkg && ownPkg !== targetPkg) {
          violations.push(
            `${rel}: import sibling workspace via package name instead of relative src path (${specifier})`,
          );
        }
      }

      if (!rel.startsWith("packages/storage/src/") && !isTestOrFixture && DATABASE_DRIVER_PATTERN.test(specifier)) {
        violations.push(`${rel}: database driver ${specifier} belongs to packages/storage, not ${rel}`);
      }

      if (
        !isTestOrFixture &&
        !kernelStoreCompositionRoots.has(rel) &&
        !rel.startsWith("packages/storage/src/store/") &&
        /packages\/kernel\/src\/store\//.test(resolved)
      ) {
        violations.push(`${rel}: kernel store implementation must go through composition seam, not ${specifier}`);
      }

      if (
        rel.startsWith("packages/gui/") &&
        (/packages\/adapters\//.test(resolved) || /^@harness-anything\/adapter-/.test(specifier)) &&
        !guiAdapterCompositionRoots.has(rel)
      ) {
        violations.push(`${rel}: GUI imports external adapter implementation via ${specifier}`);
      }

      if (
        rel.startsWith("packages/cli/") &&
        (/packages\/adapters\//.test(resolved) || /^@harness-anything\/adapter-/.test(specifier)) &&
        !cliAdapterCompositionRoots.has(rel) &&
        !cliAdapterKnownDebt.has(rel)
      ) {
        violations.push(`${rel}: CLI imports external adapter implementation via ${specifier}`);
      }

      if (
        !isTestOrFixture &&
        rel !== FLEET_WRITE_PORT &&
        resolved === "packages/daemon/src/daemon-host/fleet/peer.ts"
      ) {
        if (
          /\*\s+as\s+/u.test(statement) ||
          [...FLEET_WRITE_CLIENT_NAMES].some((name) => new RegExp(`\\b${name}\\b`, "u").test(statement))
        ) {
          violations.push(`${rel}: Fleet write client imports must go through ${FLEET_WRITE_PORT}`);
        }
      }

      // Orphan barrel module tracking
      if (targetRel && !isTestOrFixture) {
        const trimmed = statement.trimStart();
        const isReexport = trimmed.startsWith("export");
        if (
          isPackageIndex &&
          isReexport &&
          packageSourceRootFromPath(targetRel) === pkgRoot &&
          !targetRel.endsWith("/index.ts") &&
          !TEST_OR_FIXTURE_RE.test(targetRel) &&
          packageFileSet.has(targetRel)
        ) {
          const names = barrelTargets.get(targetRel) ?? new Set<string>();
          for (const n of extractReexportedNames(statement, ctx.readText(targetRel))) names.add(n);
          barrelTargets.set(targetRel, names);
        } else if (targetRel !== rel && !(isReexport && targetRel === `${packageSourceRootFromPath(rel)}/index.ts`)) {
          incomingTargetFiles.add(targetRel);
          if (targetRel.endsWith("/index.ts") && trimmed.startsWith("import") && !/^import\s*\(/u.test(trimmed)) {
            const list = indexConsumers.get(targetRel) ?? [];
            if (/^import\s+(?:type\s+)?\*\s+as\s+/u.test(trimmed)) {
              list.push("namespace");
            } else {
              const named = /\bimport\s+(?:type\s+)?(?:[^"']*?,\s*)?\{([^}]*)\}\s+from\b/su.exec(statement);
              if (named) list.push(parseSpecifierListNames(named[1], "imported"));
            }
            indexConsumers.set(targetRel, list);
          }
        }
      }
    }

    if (!isTestOrFixture && rel === "packages/daemon/src/daemon-host/fleet/center-listener.ts") {
      const centerWriteBranchRequirements = new Map([
        ["fleet.doc.submit/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.task.command/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.schedule.command/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.runtime.event/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.runtime.archive/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.upload.begin/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.upload.chunk/v1", "return runFleetCenterWrite(frame, async () => {"],
        ["fleet.upload.finish/v1", "return runFleetCenterWrite(frame, async () => {"],
      ]);
      for (const [frame, requiredCall] of centerWriteBranchRequirements) {
        const branchStart = text.indexOf(`if (frame.schema === "${frame}")`);
        const nextBranchMatch = text.slice(branchStart + 1).match(/\n\s*if \(frame\.schema ===/u);
        const nextBranch = nextBranchMatch ? branchStart + 1 + nextBranchMatch.index! : -1;
        const branch = branchStart < 0 ? "" : text.slice(branchStart, nextBranch < 0 ? undefined : nextBranch);
        if (!branch || !branch.includes(requiredCall)) {
          violations.push(`${rel}: Fleet write frame ${frame} must use its center write entry ${requiredCall}`);
        }
        if (branch && /runFleetCenterWrite\((?!frame,)/u.test(branch)) {
          violations.push(`${rel}: Fleet write frame ${frame} must call the center write entry with its frame`);
        }
      }
    }
  }

  for (const { path: rel, text } of toolSourceFiles.map((f) => ({ path: f, text: ctx.readText(f) }))) {
    if (TEST_OR_FIXTURE_RE.test(rel)) continue;
    for (const match of text.matchAll(IMPORT_PATTERN)) {
      const statement = match[0];
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier) continue;
      const targetRel = resolveImportFile(rel, specifier);
      if (!targetRel) continue;
      incomingTargetFiles.add(targetRel);
      const trimmed = statement.trimStart();
      if (targetRel.endsWith("/index.ts") && trimmed.startsWith("import") && !/^import\s*\(/u.test(trimmed)) {
        const list = indexConsumers.get(targetRel) ?? [];
        if (/^import\s+(?:type\s+)?\*\s+as\s+/u.test(trimmed)) list.push("namespace");
        else {
          const named = /\bimport\s+(?:type\s+)?(?:[^"']*?,\s*)?\{([^}]*)\}\s+from\b/su.exec(statement);
          if (named) list.push(parseSpecifierListNames(named[1], "imported"));
        }
        indexConsumers.set(targetRel, list);
      }
    }
  }

  checkOrphanPackageModules(ctx, barrelTargets, incomingTargetFiles, indexConsumers, violations);
  return violations;
}

export function checkOrphanPackageModules(
  ctx: OntologyVerifyContext,
  barrelTargets: Map<string, Set<string>>,
  incomingTargetFiles: Set<string>,
  indexConsumers: Map<string, Array<Set<string> | "namespace">>,
  violations: string[],
): void {
  for (const [target, exportedNames] of barrelTargets) {
    if (/@slice-activation\b/u.test(ctx.readText(target))) continue;
    if (incomingTargetFiles.has(target)) continue;
    const packageIndex = `${packageSourceRootFromPath(target)}/index.ts`;
    const consumers = indexConsumers.get(packageIndex) ?? [];
    const consumedViaBarrel = consumers.some((entry) =>
      entry === "namespace" ? exportedNames.size > 0 : [...entry].some((name) => exportedNames.has(name)),
    );
    if (!consumedViaBarrel) {
      violations.push(
        `${target}: package source module is only re-exported from its package barrel; add @slice-activation with an owning slice or remove it from src`,
      );
    }
  }
}
