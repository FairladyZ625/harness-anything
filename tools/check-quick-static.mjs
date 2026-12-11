#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ESLint } from "eslint";
import prettier from "prettier";
import { git } from "./gates/git.mjs";
import { runCommandAsync, runManifestGatePlanParallel } from "./run-manifest-gates.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const lintExtensions = new Set([".cjs", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const prettierExtensions = new Set([
  ...lintExtensions,
  ".css",
  ".html",
  ".json",
  ".md",
  ".mdx",
  ".scss",
  ".yaml",
  ".yml",
]);

export const quickStaticGates = [
  { name: "check-ontology-facets" },
  { name: "ontology-closure" },
  { name: "check-import-boundaries" },
  { name: "check-fallback-boundaries" },
  { name: "check-poll-spin-boundary" },
];

const gateManifest = JSON.parse(readFileSync(path.join(repoRoot, "tools/gate-manifest.json"), "utf8"));

function normalizePath(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

export function parseGitPathList(output) {
  return output.toString("utf8").split("\0").filter(Boolean).map(normalizePath);
}

export function selectChangedFiles(paths, { exists = existsSync } = {}) {
  const uniquePaths = [...new Set(paths.map(normalizePath))].sort();
  return {
    eslint: uniquePaths.filter((file) => lintExtensions.has(path.posix.extname(file)) && exists(file)),
    prettier: uniquePaths.filter((file) => prettierExtensions.has(path.posix.extname(file)) && exists(file)),
  };
}

export function collectChangedPaths(rootDir = repoRoot) {
  const base = git(rootDir, ["merge-base", "HEAD", "origin/main"]).trim();
  if (!base) throw new Error("Could not resolve the merge base with origin/main.");

  const branchPaths = parseGitPathList(git(rootDir, ["diff", "--no-renames", "--name-only", "-z", `${base}...HEAD`]));
  const worktreePaths = parseGitPathList(git(rootDir, ["diff", "--no-renames", "--name-only", "-z", "HEAD"]));
  const untrackedPaths = parseGitPathList(git(rootDir, ["ls-files", "--others", "--exclude-standard", "-z"]));
  return { base, paths: [...new Set([...branchPaths, ...worktreePaths, ...untrackedPaths])] };
}

export function buildQuickStaticGatePlan(base, changedPaths) {
  const gatesById = new Map(gateManifest.gates.map((gate) => [gate.id, gate]));
  return quickStaticGates.map(({ name }) => {
    const entry = gatesById.get(name);
    if (!entry) throw new Error(`Required quick-static gate ${name} is missing from tools/gate-manifest.json`);
    if (name === "ontology-closure") return { ...entry, command: `${entry.command} --base ${base}` };
    if (name === "check-poll-spin-boundary") {
      return { ...entry, command: `${entry.command} -- --changed`, input: `${changedPaths.join("\0")}\0` };
    }
    return entry;
  });
}

export async function runQuickStatic({
  rootDir = repoRoot,
  base,
  changedPaths,
  exists = existsSync,
  runGates = runManifestGatePlanParallel,
}) {
  const changed = selectChangedFiles(changedPaths, { exists: (file) => exists(path.join(rootDir, file)) });
  const failures = [];
  const gateResults = await runGates(buildQuickStaticGatePlan(base, changedPaths), {
    concurrency: quickStaticGates.length,
    execute: (entry) =>
      runCommandAsync(entry.id, entry.command, entry.failureHint, { cwd: rootDir, input: entry.input }),
  });
  failures.push(
    ...gateResults.results
      .filter((result) => !result.ok)
      .map((result) => ({
        name: result.id,
        status: Number(/\bexit (\d+)/u.exec(result.detail ?? "")?.[1] ?? 1),
      })),
  );

  if (changed.eslint.length > 0) {
    const eslint = new ESLint({ cwd: rootDir });
    const lintResults = await eslint.lintFiles(changed.eslint);
    const formatter = await eslint.loadFormatter("stylish");
    const report = formatter.format(lintResults);
    if (report) console.log(report.trimEnd());
    if (lintResults.some((result) => result.errorCount > 0 || result.fatalErrorCount > 0)) {
      failures.push({ name: "eslint", status: 1 });
    }
  }

  for (const file of changed.prettier) {
    const filePath = path.join(rootDir, file);
    const source = readFileSync(filePath, "utf8");
    const options = await prettier.resolveConfig(filePath);
    if (!(await prettier.check(source, { ...options, endOfLine: "auto", filepath: filePath }))) {
      console.error(`Prettier check failed: ${file}`);
      failures.push({ name: "prettier", status: 1 });
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(`FAILED ${failure.name} (exit ${failure.status})`);
    console.error("Quick static checks failed. Run the listed gate or formatter and apply its reported fix.");
    return 1;
  }

  const checkCount = quickStaticGates.length + Number(changed.eslint.length > 0) + Number(changed.prettier.length > 0);
  console.log(
    `Quick static checks passed (${checkCount} checks, ${changed.eslint.length} ESLint files, ${changed.prettier.length} Prettier files).`,
  );
  return 0;
}

export async function main() {
  try {
    const { base, paths } = collectChangedPaths(repoRoot);
    console.log(`Quick static changed paths: ${paths.length}`);
    return await runQuickStatic({ base, changedPaths: paths });
  } catch (error) {
    console.error(`Quick static checks could not start: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
