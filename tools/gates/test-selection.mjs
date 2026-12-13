import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { changedFiles, repoRoot } from "./git.mjs";
import { classifyPath, normalizeRepoPath } from "./module-policy.mjs";
import { buildImportGraph } from "../affected-tests.mjs";
import {
  discoverGuiVitestFiles,
  discoverTestFiles,
  parseTestTierMarker,
  readTestTierHeader,
} from "../test-tier-manifest.mjs";

const ALL_TIERS = Object.freeze(["fast", "contract", "integration"]);
const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const WORKSPACE_PACKAGE_SCOPE = "@harness-anything/";
const DEPENDENCY_SECTIONS = Object.freeze([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
]);
const SHARED_INFRASTRUCTURE_EXACT_PATHS = new Set([
  "package.json",
  "package-lock.json",
  "prettier.config.mjs",
  ".prettierignore",
  "tools/run-node-tests.mjs",
  "tools/node-test-runner-lib.mjs",
  "tools/test-tier-manifest.mjs",
  "tools/integration-test-shards.mjs",
  "tools/integration-test-weights.json",
  "tools/fast-contract-test-weights.json",
  "tools/tool-command-contract.mjs",
  "tools/test-quarantine.mjs",
  "tools/test-quarantine.json",
  "tools/run-manifest-gates.mjs",
  "tools/run-local-check.mjs",
  "tools/run-gui-tests.mjs",
  "tools/gui-test-runner-lib.mjs",
  "tools/run-gui-e2e-tests.mjs",
  "tools/gate-manifest.json",
  "tools/public-workspaces.mjs",
  "tools/verify-ontology.ts",
  "tools/gates/depcruise-check.mjs",
  "tools/gates/knip-ratchet.mjs",
  ".dependency-cruiser.cjs",
  "knip.json",
  ".oxlintrc.json",
  ".oxfmtrc.json",
]);

function parseJsonc(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    const next = text[index + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      if (index < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 1;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/gu, "$1"));
}

function packageIdFromTsconfigReference(baseDir, refPath) {
  if (typeof refPath !== "string" || refPath.length === 0) return null;
  const normalized = path.posix.normalize(path.posix.join(baseDir, refPath.replaceAll("\\", "/")));
  const match = /^packages\/([^/]+)(?:\/tsconfig[^/]*\.json)?$/u.exec(normalized);
  return match?.[1] ?? null;
}

function collectPackageTsconfigReferences(rootDir, packageId, depsSet, unknownRefs) {
  const packagePrefix = `packages/${packageId}/`;
  const initialConfig = `${packagePrefix}tsconfig.json`;
  if (!existsSync(path.join(rootDir, initialConfig))) return;
  const queue = [initialConfig];
  const visited = new Set();

  for (let index = 0; index < queue.length; index += 1) {
    const configPath = queue[index];
    if (visited.has(configPath)) continue;
    visited.add(configPath);
    const absolutePath = path.join(rootDir, configPath);
    if (!existsSync(absolutePath)) continue;
    const parsed = parseJsonc(readFileSync(absolutePath, "utf8"));
    const configDir = path.posix.dirname(configPath);
    for (const ref of parsed.references ?? []) {
      if (typeof ref?.path !== "string" || ref.path.length === 0) continue;
      const resolved = path.posix.normalize(path.posix.join(configDir, ref.path.replaceAll("\\", "/")));
      if (resolved.startsWith(packagePrefix) && resolved.endsWith(".json")) {
        queue.push(resolved);
        continue;
      }
      const targetPkg = packageIdFromTsconfigReference(configDir, ref.path);
      if (targetPkg !== null) {
        if (targetPkg !== packageId) depsSet.add(targetPkg);
      } else {
        unknownRefs.push(`${configPath} -> ${ref.path}`);
      }
    }
  }
}

/**
 * Build the workspace package dependency and reverse-dependency graph from
 * root `tsconfig.json` references, `packages/*\/package.json` manifests, and
 * per-package `tsconfig*.json` project references.
 */
export function buildPackageDependencyGraph(rootDir = DEFAULT_REPO_ROOT) {
  const packageIds = new Set();
  const rootTsconfigPath = path.join(rootDir, "tsconfig.json");
  let hasRootTsconfig = false;

  if (existsSync(rootTsconfigPath)) {
    hasRootTsconfig = true;
    const rootTsconfig = parseJsonc(readFileSync(rootTsconfigPath, "utf8"));
    for (const ref of rootTsconfig.references ?? []) {
      const pkgId = packageIdFromTsconfigReference(".", ref?.path);
      if (pkgId !== null) packageIds.add(pkgId);
    }
  }

  const packagesDir = path.join(rootDir, "packages");
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (existsSync(path.join(packagesDir, entry.name, "package.json"))) {
        packageIds.add(entry.name);
      }
    }
  }

  const packages = [...packageIds].sort();
  const packageNameById = new Map();
  const packageIdByName = new Map();
  const manifests = new Map();

  for (const id of packages) {
    const manifestPath = path.join(rootDir, "packages", id, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifests.set(id, manifest);
    if (typeof manifest.name === "string" && manifest.name.length > 0) {
      packageNameById.set(id, manifest.name);
      packageIdByName.set(manifest.name, id);
    }
  }

  const depsMap = new Map(packages.map((id) => [id, new Set()]));
  const reverseDepsMap = new Map(packages.map((id) => [id, new Set()]));
  const unknownDependencies = [];

  for (const id of packages) {
    const manifest = manifests.get(id);
    if (manifest !== undefined) {
      for (const section of DEPENDENCY_SECTIONS) {
        for (const depName of Object.keys(manifest[section] ?? {})) {
          const depId = packageIdByName.get(depName);
          if (depId !== undefined) {
            if (depId !== id) depsMap.get(id).add(depId);
          } else if (depName.startsWith(WORKSPACE_PACKAGE_SCOPE)) {
            unknownDependencies.push(`${id} (${section}): ${depName}`);
          }
        }
      }
    }
    collectPackageTsconfigReferences(rootDir, id, depsMap.get(id), unknownDependencies);
  }

  for (const [id, deps] of depsMap.entries()) {
    for (const depId of deps) {
      if (reverseDepsMap.has(depId)) {
        reverseDepsMap.get(depId).add(id);
      } else {
        unknownDependencies.push(`${id} -> ${depId}`);
      }
    }
  }

  return {
    packages,
    packageNames: Object.fromEntries(packages.map((id) => [id, packageNameById.get(id) ?? null])),
    dependencies: Object.fromEntries(packages.map((id) => [id, [...depsMap.get(id)].sort()])),
    reverseDependencies: Object.fromEntries(packages.map((id) => [id, [...reverseDepsMap.get(id)].sort()])),
    unknownDependencies: unknownDependencies.sort(),
    sources: { tsconfig: hasRootTsconfig, packageManifests: manifests.size },
  };
}

/**
 * Compute the transitive reverse-dependency closure for a set of seed package IDs.
 * Fails closed to all known packages if any seed package or dependency edge is unknown.
 */
export function computeAffectedPackages(seedPackages, graph) {
  const known = new Set(graph.packages);
  if ((graph.unknownDependencies?.length ?? 0) > 0) {
    return {
      packages: [...graph.packages],
      fullScope: true,
      reason: `unresolved workspace dependency edges: ${graph.unknownDependencies.join(", ")}`,
    };
  }
  const visited = new Set();
  const queue = [];
  for (const pkg of seedPackages) {
    if (!known.has(pkg)) {
      return {
        packages: [...graph.packages],
        fullScope: true,
        reason: `unknown workspace package: ${pkg}`,
      };
    }
    if (!visited.has(pkg)) {
      visited.add(pkg);
      queue.push(pkg);
    }
  }

  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    for (const dependent of graph.reverseDependencies[current] ?? []) {
      if (!known.has(dependent)) {
        return {
          packages: [...graph.packages],
          fullScope: true,
          reason: `unknown dependent package in graph: ${dependent}`,
        };
      }
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }

  return {
    packages: [...visited].sort(),
    fullScope: false,
    reason: null,
  };
}

function tierForTest(filePath, readTestTier) {
  if (readTestTier !== undefined) return readTestTier(filePath);
  if (!/\.(?:test|spec)\.(?:mjs|js|ts|tsx)$/u.test(filePath)) return null;
  if (/(?:^|\/)(?:integration|e2e)(?:\/|\.)|\.integration\.(?:test|spec)\./u.test(filePath)) return "integration";
  if (/(?:^|[.-])contract(?:[./-]|$)/u.test(filePath)) return "contract";
  return "fast";
}

function isGovernancePath(filePath) {
  return (
    filePath === "eslint.config.mjs" ||
    filePath.startsWith("tools/gates/") ||
    filePath === ".github/workflows/rewrite-ci.yml"
  );
}

function isSharedInfrastructurePath(filePath) {
  return SHARED_INFRASTRUCTURE_EXACT_PATHS.has(filePath) || /^tsconfig(?:\.[^/]+)?\.json$/u.test(filePath);
}

function packageIdForPath(filePath) {
  return /^packages\/([^/]+)\//u.exec(filePath)?.[1] ?? null;
}

function isPackageDocumentationPath(filePath) {
  return /^packages\/[^/]+\/(?:[^/]+\.md|docs\/.*)$/iu.test(filePath);
}

function isGuiVitestFilePath(filePath) {
  return /^packages\/gui\/test\/.*\.vitest\.tsx?$/u.test(filePath);
}

function directoryPrefixForFile(filePath) {
  const dir = path.posix.dirname(filePath);
  return dir === "." ? "" : `${dir}/`;
}

let cachedDefaultImportContext = null;

function buildWorkspaceImportContext(rootDir, extraKnownTargets = []) {
  const testFiles = discoverTestFiles(rootDir);
  const vitestFiles = discoverGuiVitestFiles(rootDir);
  const vitestSet = new Set(vitestFiles);
  const nodeTestFiles = testFiles.filter((file) => !vitestSet.has(file));
  const knownTargets = extraKnownTargets.filter((file) => !existsSync(path.join(rootDir, file)));
  const importGraph = buildImportGraph(rootDir, {
    extraFiles: [...nodeTestFiles, ...vitestFiles].filter((file) => existsSync(path.join(rootDir, file))),
    knownTargets,
    resolvableTargets: knownTargets,
  });
  return { importGraph, nodeTestFiles, vitestFiles };
}

function resolveWorkspaceImportContext(rootDir, extraKnownTargets = [], options = {}) {
  if (options.importGraph !== undefined) {
    const discoveredTests = options.testFiles ?? discoverTestFiles(rootDir);
    const vitestFiles = options.vitestFiles ?? discoverGuiVitestFiles(rootDir);
    const vitestSet = new Set(vitestFiles);
    return {
      importGraph: options.importGraph,
      nodeTestFiles: discoveredTests.filter((file) => !vitestSet.has(file)),
      vitestFiles,
    };
  }
  if (rootDir === DEFAULT_REPO_ROOT) {
    const canReuseCache =
      cachedDefaultImportContext !== null &&
      extraKnownTargets.every(
        (file) => cachedDefaultImportContext.importGraph.nodes.has(file) || existsSync(path.join(rootDir, file)),
      );
    if (canReuseCache) return cachedDefaultImportContext;
    const context = buildWorkspaceImportContext(rootDir, extraKnownTargets);
    if (extraKnownTargets.every((file) => existsSync(path.join(rootDir, file)))) {
      cachedDefaultImportContext = context;
    }
    return context;
  }
  return buildWorkspaceImportContext(rootDir, extraKnownTargets);
}

function findUnresolvedCrossPackageImports(unresolved = []) {
  const hits = [];
  for (const { importer, specifier } of unresolved) {
    if (importer.startsWith("tools/fixtures/")) continue;
    if (specifier.startsWith(WORKSPACE_PACKAGE_SCOPE)) {
      hits.push(`${importer} -> ${specifier}`);
      continue;
    }
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const importerPkg = packageIdForPath(importer);
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier));
      const targetPkg = packageIdForPath(resolved);
      if ((importerPkg !== null && targetPkg !== importerPkg) || (importerPkg === null && targetPkg !== null)) {
        hits.push(`${importer} -> ${specifier}`);
      }
    }
  }
  return hits;
}

function resolveCrossPackageClosure({
  rootDir,
  seedClosurePackages,
  directTestPackages,
  extraTestPrefixes,
  changedNonTestPaths,
  packageGraph,
  knownPackages,
  options,
}) {
  const affectedPkgSet = new Set(seedClosurePackages);
  const context = resolveWorkspaceImportContext(rootDir, changedNonTestPaths, options);
  const { importGraph, nodeTestFiles, vitestFiles } = context;
  const unresolvedCross = findUnresolvedCrossPackageImports(importGraph.unresolved);
  if (unresolvedCross.length > 0) {
    return {
      fullScope: true,
      reason: `unresolved cross-package import edges: ${unresolvedCross.slice(0, 5).join(", ")}`,
    };
  }
  const nodeTestSet = new Set(nodeTestFiles);
  const vitestSet = new Set(vitestFiles);
  const testSet = new Set([...nodeTestFiles, ...vitestFiles]);

  const visitedNodes = new Set();
  const queue = [];
  const enqueueNode = (node) => {
    if (!visitedNodes.has(node)) {
      visitedNodes.add(node);
      queue.push(node);
    }
  };
  const seedPackageProductionNodes = (pkgId) => {
    const pkgTestPrefix = `packages/${pkgId}/test/`;
    for (const node of importGraph.nodes) {
      if (packageIdForPath(node) === pkgId && !node.startsWith(pkgTestPrefix) && !testSet.has(node)) {
        enqueueNode(node);
      }
    }
  };

  for (const pkgId of affectedPkgSet) seedPackageProductionNodes(pkgId);
  for (const filePath of changedNonTestPaths) {
    const pkgId = packageIdForPath(filePath);
    if (pkgId !== null && affectedPkgSet.has(pkgId) && !testSet.has(filePath)) {
      enqueueNode(filePath);
    }
  }

  for (let index = 0; index < queue.length; index += 1) {
    const node = queue[index];
    for (const importer of importGraph.reverse.get(node) ?? []) {
      enqueueNode(importer);
      const srcMatch = /^packages\/([^/]+)\/src\//u.exec(importer);
      const importerPkg = srcMatch?.[1] ?? null;
      if (importerPkg !== null && knownPackages.has(importerPkg) && !affectedPkgSet.has(importerPkg)) {
        const expanded = computeAffectedPackages([importerPkg], packageGraph);
        if (expanded.fullScope) {
          return { fullScope: true, reason: expanded.reason };
        }
        for (const addedPkg of expanded.packages) {
          if (!affectedPkgSet.has(addedPkg)) {
            affectedPkgSet.add(addedPkg);
            seedPackageProductionNodes(addedPkg);
          }
        }
      }
    }
  }

  const affectedPackages = [...new Set([...affectedPkgSet, ...directTestPackages])].sort();
  const testPrefixes = [
    ...new Set([...affectedPackages.map((pkg) => `packages/${pkg}/`), ...extraTestPrefixes]),
  ].sort();
  const isCoveredByPrefix = (file) => testPrefixes.some((prefix) => file.startsWith(prefix));

  const extraTestFiles = [];
  const extraVitestFiles = [];
  for (const node of visitedNodes) {
    if (!testSet.has(node) || isCoveredByPrefix(node)) continue;
    if (vitestSet.has(node)) extraVitestFiles.push(node);
    else if (nodeTestSet.has(node)) extraTestFiles.push(node);
  }
  extraTestFiles.sort();
  extraVitestFiles.sort();

  const extraTestFilesByTier = { fast: [], contract: [], integration: [] };
  for (const file of extraTestFiles) {
    let tier = null;
    if (options.readTestTier !== undefined) {
      tier = options.readTestTier(file) ?? null;
    }
    if (tier === null) {
      const absolutePath = path.join(rootDir, file);
      if (existsSync(absolutePath)) {
        tier = readTestTierHeader(readFileSync(absolutePath, "utf8")) ?? null;
      }
    }
    if (tier === null) {
      tier = tierForTest(file, undefined);
    }
    if (tier === null || !ALL_TIERS.includes(tier)) {
      return { fullScope: true, reason: `cross-package test file lacks valid tier: ${file}` };
    }
    extraTestFilesByTier[tier].push(file);
  }

  return {
    fullScope: false,
    affectedPackages,
    testPrefixes,
    extraTestFiles,
    extraTestFilesByTier,
    extraVitestFiles,
  };
}

export function selectTests(changedPaths, options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_REPO_ROOT;
  const packageGraph = options.packageGraph ?? buildPackageDependencyGraph(rootDir);
  const knownPackages = new Set(packageGraph.packages);
  const required = new Set();
  const paths = [];
  const proof = [];
  const errors = [];
  const seedPackages = new Set();
  const directTestPackages = new Set();
  const extraTestPrefixes = new Set();
  const changedNonTestPaths = [];
  const fallbackReasons = [];
  let fullScope = false;
  let governanceMechanismChanged = false;
  let governanceFixtureChanged = false;

  const markFullScope = (reason) => {
    fullScope = true;
    if (reason && !fallbackReasons.includes(reason)) fallbackReasons.push(reason);
  };

  for (const rawPath of changedPaths) {
    const filePath = normalizeRepoPath(rawPath);
    if (filePath === null) {
      errors.push(`changed path is not normalized: ${rawPath}`);
      markFullScope(`unnormalized changed path: ${rawPath}`);
      continue;
    }
    const { module, kind } = classifyPath(filePath);
    if (
      (filePath.startsWith("tools/gates/") &&
        !filePath.startsWith("tools/gates/test/") &&
        !filePath.endsWith(".json")) ||
      filePath === "eslint.config.mjs" ||
      filePath === ".github/workflows/rewrite-ci.yml"
    )
      governanceMechanismChanged = true;
    if (filePath.startsWith("tools/gates/test/")) governanceFixtureChanged = true;

    const pkg = packageIdForPath(filePath);
    const tiers = [];
    if (kind === "test") {
      const tier = tierForTest(filePath, options.readTestTier);
      if (tier === null) {
        tiers.push(...ALL_TIERS);
        if (isGuiVitestFilePath(filePath) && knownPackages.has("gui")) {
          directTestPackages.add("gui");
        } else {
          markFullScope(`shared test helper, fixture, or unmapped test file: ${filePath}`);
        }
      } else {
        tiers.push(tier);
        if (pkg !== null) {
          if (knownPackages.has(pkg)) directTestPackages.add(pkg);
          else markFullScope(`test file in unknown workspace package: ${filePath}`);
        } else {
          const prefix = directoryPrefixForFile(filePath);
          if (prefix.length > 0) extraTestPrefixes.add(prefix);
          else markFullScope(`root-level test file: ${filePath}`);
        }
      }
    } else if (isSharedInfrastructurePath(filePath)) {
      tiers.push(...ALL_TIERS);
      markFullScope(`shared infrastructure or root config changed: ${filePath}`);
    } else if (isGovernancePath(filePath)) {
      tiers.push("fast", "contract");
      markFullScope(`governance path changed: ${filePath}`);
    } else if (kind === "production" && module !== "tooling") {
      tiers.push(...ALL_TIERS);
      if (pkg !== null && knownPackages.has(pkg)) {
        seedPackages.add(pkg);
        changedNonTestPaths.push(filePath);
      } else {
        markFullScope(`unmapped production path outside known workspace packages: ${filePath}`);
      }
    } else if (pkg !== null && !isPackageDocumentationPath(filePath)) {
      tiers.push(...ALL_TIERS);
      if (knownPackages.has(pkg)) {
        seedPackages.add(pkg);
        changedNonTestPaths.push(filePath);
      } else {
        markFullScope(`unmapped package file in unknown package: ${filePath}`);
      }
    } else {
      proof.push(`${filePath}: outside G25 (${module ?? "unclassified"}/${kind})`);
    }
    for (const tier of tiers) required.add(tier);
    paths.push({ path: filePath, module, kind, tiers: [...new Set(tiers)] });
  }

  if (governanceMechanismChanged && !governanceFixtureChanged)
    errors.push("governance mechanism changes require a tools/gates/test data fixture in the same change");
  if (required.size === 0 && proof.length !== changedPaths.length)
    errors.push("zero test selection lacks proof that every changed path is non-production");

  const closure =
    seedPackages.size > 0
      ? computeAffectedPackages([...seedPackages], packageGraph)
      : { packages: [], fullScope: false, reason: null };
  if (closure.fullScope) markFullScope(closure.reason);

  const directPackages = [...new Set([...seedPackages, ...directTestPackages])].sort();
  let affectedPackages = fullScope
    ? [...packageGraph.packages]
    : [...new Set([...closure.packages, ...directTestPackages])].sort();
  let testPrefixes = [];
  let extraTestFiles = [];
  let extraTestFilesByTier = { fast: [], contract: [], integration: [] };
  let extraVitestFiles = [];

  if (!fullScope && required.size > 0) {
    if (seedPackages.size > 0) {
      const crossClosure = resolveCrossPackageClosure({
        rootDir,
        seedClosurePackages: closure.packages,
        directTestPackages,
        extraTestPrefixes,
        changedNonTestPaths,
        packageGraph,
        knownPackages,
        options,
      });
      if (crossClosure.fullScope) {
        markFullScope(crossClosure.reason);
        affectedPackages = [...packageGraph.packages];
      } else {
        affectedPackages = crossClosure.affectedPackages;
        testPrefixes = crossClosure.testPrefixes;
        extraTestFiles = crossClosure.extraTestFiles;
        extraTestFilesByTier = crossClosure.extraTestFilesByTier;
        extraVitestFiles = crossClosure.extraVitestFiles;
      }
    } else {
      testPrefixes = [...new Set([...affectedPackages.map((pkg) => `packages/${pkg}/`), ...extraTestPrefixes])].sort();
    }
  }

  const scope = required.size === 0 ? "none" : fullScope ? "full" : "packages";

  return {
    ok: errors.length === 0,
    required: ALL_TIERS.filter((tier) => required.has(tier)),
    scope,
    fullScope: scope === "full",
    directPackages,
    affectedPackages,
    testPrefixes,
    extraTestFiles,
    extraTestFilesByTier,
    extraVitestFiles,
    fallbackReasons,
    paths,
    proof,
    errors,
    packageGraph: {
      packages: packageGraph.packages,
      reverseDependencies: packageGraph.reverseDependencies,
    },
  };
}

function parseArgs(argv) {
  const index = argv.indexOf("--base");
  if (index === -1 || argv[index + 1] === undefined || argv.length !== 2) {
    throw new Error("usage: node tools/gates/test-selection.mjs --base <sha>");
  }
  return argv[index + 1];
}

export function main(argv = process.argv.slice(2)) {
  const base = parseArgs(argv);
  const rootDir = repoRoot();
  const result = selectTests(changedFiles(rootDir, base), {
    rootDir,
    readTestTier(filePath) {
      const absolutePath = path.join(rootDir, filePath);
      if (!/\.(?:test|spec)\.(?:mjs|js|ts|tsx)$/u.test(filePath) || !existsSync(absolutePath)) return null;
      return parseTestTierMarker(readFileSync(absolutePath, "utf8"), filePath);
    },
  });
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
