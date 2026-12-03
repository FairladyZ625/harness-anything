import { existsSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// Test fixtures that download and start a managed PostgreSQL runtime. The fast-contract and
// crlf-checkout CI lanes restore no managed-runtime cache (HARNESS_MANAGED_POSTGRES_CACHE_DIR), so a
// fast or contract test that reaches one of these cold-downloads PostgreSQL from GitHub on every
// run and fails on upstream HTTP 429. Only integration lanes mount the cache.
export const managedRuntimeFixtures = Object.freeze(["packages/storage/test/postgres/managed-postgres.fixture.ts"]);

const cachelessTiers = Object.freeze(["fast", "contract"]);

/**
 * Lists fast/contract tests whose relative import closure reaches a managed-runtime fixture.
 * Test fixtures are never exported by a workspace package, so only relative specifiers can reach
 * them; following relative imports is therefore complete for this sink set.
 */
export function findManagedRuntimeTierViolations({
  repoRoot,
  manifest,
  readSource,
  fixtures = managedRuntimeFixtures,
  fileExists = (file) => {
    const absolute = path.join(repoRoot, file);
    return existsSync(absolute) && statSync(absolute).isFile();
  },
}) {
  const sinks = new Set(fixtures);
  const importsByFile = new Map();
  const importsOf = (file) => {
    let imports = importsByFile.get(file);
    if (imports === undefined) {
      imports = relativeImports(file, readSource(file), fileExists);
      importsByFile.set(file, imports);
    }
    return imports;
  };
  const violations = [];
  for (const tier of cachelessTiers) {
    for (const test of manifest[tier] ?? []) {
      const chain = findChain(test, sinks, importsOf);
      if (chain !== null) violations.push({ file: test, tier, chain });
    }
  }
  return violations;
}

export function formatManagedRuntimeTierViolation({ file, tier, chain }) {
  return (
    `${tier} test reaches a managed PostgreSQL runtime fixture: ${chain.join(" -> ")}. ` +
    "fast-contract and crlf-checkout restore no managed runtime cache; rename the file to " +
    "*.integration.test.* and mark it `// harness-test-tier: integration`."
  );
}

function findChain(start, sinks, importsOf) {
  const parent = new Map([[start, null]]);
  const queue = [start];
  for (let index = 0; index < queue.length; index += 1) {
    const file = queue[index];
    if (sinks.has(file)) {
      const chain = [];
      for (let node = file; node !== null; node = parent.get(node)) chain.unshift(node);
      return chain;
    }
    for (const target of importsOf(file)) {
      if (parent.has(target)) continue;
      parent.set(target, file);
      queue.push(target);
    }
  }
  return null;
}

function relativeImports(importer, source, fileExists) {
  const targets = [];
  for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
    if (!fileName.startsWith("./") && !fileName.startsWith("../")) continue;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(importer), fileName));
    if (base.startsWith("..")) continue;
    const candidates = [base];
    if (base.endsWith(".js")) candidates.push(`${base.slice(0, -3)}.ts`);
    const target = candidates.find(fileExists);
    if (target !== undefined) targets.push(target);
  }
  return targets;
}
