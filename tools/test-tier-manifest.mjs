import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const testFilePattern = /\.(test|spec)\.(?:mjs|js|ts)$/u;
const NON_POSITIVE_TIMEOUT_BOUNDARY_MS = 0;
// Other runners own their own discovery roots: `npm run test:gui` collects *.vitest.ts(x) under
// packages/gui/test (recursively) and `npm run test:e2e` runs packages/gui/e2e/*.e2e.mjs
// (top level only). A test-shaped file matching those names inside those roots is discovered
// there; anywhere else the same name is silently skipped like any other misnamed test file.
const guiVitestRoot = "packages/gui/test";
const guiVitestFilePattern = /\.vitest\.tsx?$/u;

export function isGuiVitestFile(file) {
  return file.startsWith(`${guiVitestRoot}/`) && guiVitestFilePattern.test(file);
}

const alternateTestDiscovery = [
  isGuiVitestFile,
  (file) => path.posix.dirname(file) === "packages/gui/e2e" && /\.e2e\.mjs$/u.test(file),
];
const scannableFilePattern = /\.(?:cjs|cts|js|jsx|mjs|mts|ts|tsx)$/u;
// A file "is a test" when it registers cases at statement level, regardless of how it is named;
// helpers that only import after/mock/TestContext from node:test or vitest are not tests.
const testRegistrationPattern = /^\s*(?:test|describe|it)(?:\.\w+)*\s*\(/mu;
// app-node_modules and dist-electron are GUI build outputs: gitignored, and full of vendored or
// bundled test-shaped files on any machine that has built the GUI. Walking them fails discovery
// with markers nobody in this repository wrote.
const ignoredDirectoryNames = new Set([
  "node_modules",
  "app-node_modules",
  "dist-electron",
  "dist",
  "out",
  "coverage",
  ".git",
]);
// Must match `tools/gui-test-runner-lib.mjs` (`collectGuiVitestFiles`) 1:1 so nested Vitest suites
// such as `packages/gui/test/out/*.vitest.tsx` discovered by the GUI runner are never omitted by
// `discoverGuiVitestFiles`, while Node test discovery keeps its full `ignoredDirectoryNames` set.
export const guiVitestIgnoredDirectoryNames = new Set(["node_modules", "dist", "coverage"]);
const markerPattern = /^\s*\/\/\s*harness-test-tier:\s*(\S+)\s*$/u;
const timeoutMarkerPattern = /^\s*\/\/\s*harness-test-file-timeout:\s*(\S+)\s*$/u;

export const testTierNames = Object.freeze(["fast", "contract", "integration"]);

export function readTestTierHeader(source) {
  return markerPattern.exec(source.split(/\r?\n/u, 1)[0])?.[1];
}

export function parseTestTierMarker(source, file = "test file") {
  const lines = source.split(/\r?\n/u);
  const markerLines = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /^\s*\/\/\s*harness-test-tier:/u.test(line));

  if (markerLines.length === 0) {
    throw new Error(`test tier marker missing: ${file}`);
  }
  if (markerLines.length > 1) {
    throw new Error(`multiple test tier markers: ${file}`);
  }
  if (markerLines[0].index !== 0) {
    throw new Error(`test tier marker must be the first line: ${file}`);
  }

  const tier = readTestTierHeader(source);
  if (tier === undefined || !testTierNames.includes(tier)) {
    throw new Error(
      `invalid test tier marker: ${file}: ${markerLines[0].line.trim()}; expected ${testTierNames.join(", ")}`,
    );
  }
  return tier;
}

export function parseTestFileTimeoutMarker(source, file = "test file") {
  const lines = source.split(/\r?\n/u);
  const markerLines = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /^\s*\/\/\s*harness-test-file-timeout:/u.test(line));
  if (markerLines.length === 0) return undefined;
  if (markerLines.length > 1) throw new Error(`multiple test file timeout markers: ${file}`);
  const marker = markerLines[0];
  if (marker.index > 1) throw new Error(`test file timeout marker must be in the file header: ${file}`);
  const value = marker.line.match(timeoutMarkerPattern)?.[1];
  if (value === "none") {
    const normalized = file.replaceAll("\\", "/");
    if (!normalized.startsWith("tools/stress/")) {
      throw new Error(`unbounded test file timeout is only allowed under tools/stress/: ${file}`);
    }
    return "none";
  }
  const timeoutMs = Number(value);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= NON_POSITIVE_TIMEOUT_BOUNDARY_MS) {
    throw new Error(`invalid test file timeout marker: ${file}; expected none or a positive integer`);
  }
  return timeoutMs;
}

export function deriveTestTierManifest(testFiles, readSource) {
  if (typeof readSource !== "function") throw new Error("deriveTestTierManifest requires a source reader");
  const manifest = Object.fromEntries(testTierNames.map((tier) => [tier, []]));
  for (const file of [...testFiles].sort()) {
    manifest[parseTestTierMarker(readSource(file), file)].push(file);
  }
  return manifest;
}

export function discoverTestFiles(repoRoot, roots = ["packages", "tools"]) {
  const files = [];
  const misnamed = [];
  for (const root of roots) {
    walk(path.join(repoRoot, root), repoRoot, files, misnamed);
  }
  if (misnamed.length > 0) {
    throw new Error(
      "test file name does not match the .test/.spec pattern " +
        `(file registers tests but is never discovered): ${misnamed.sort().join(", ")}`,
    );
  }
  return files.sort();
}

export function discoverGuiVitestFiles(repoRoot, root = guiVitestRoot) {
  const files = [];
  walkScannableFiles(
    path.join(repoRoot, root),
    repoRoot,
    (relativePath, name) => {
      const matched = root === guiVitestRoot ? isGuiVitestFile(relativePath) : guiVitestFilePattern.test(name);
      if (matched) files.push(relativePath);
    },
    guiVitestIgnoredDirectoryNames,
  );
  return files.sort();
}

export function discoverTestTierManifest(repoRoot, options = {}) {
  return deriveTestTierManifest(
    discoverTestFiles(repoRoot, options.roots),
    options.readSource ?? ((file) => readFileSync(path.join(repoRoot, file), "utf8")),
  );
}

export function discoverTestFileTimeouts(repoRoot, options = {}) {
  const files = discoverTestFiles(repoRoot, options.roots);
  const readSource = options.readSource ?? ((file) => readFileSync(path.join(repoRoot, file), "utf8"));
  return Object.fromEntries(files.map((file) => [file, parseTestFileTimeoutMarker(readSource(file), file)]));
}

export function findTestSourceTextGrepViolations({ files, readSource }) {
  const sourceReadPattern =
    /\b(?:readFileSync|readFile)\s*\([^)]*(?:\.\.\/src\/|packages\/[^/]+\/src\/)[^)"']*\.(?:ts|tsx)/u;
  const transpileUsagePattern = /ts\.transpileModule\s*\(\s*readFileSync\s*\(/u;
  const violations = [];
  for (const file of files) {
    if (!file.startsWith("packages/")) continue;
    const source = readSource(file);
    for (const line of source.split(/\r?\n/u)) {
      if (sourceReadPattern.test(line) && !transpileUsagePattern.test(line)) {
        violations.push({ file, line: line.trim() });
        break;
      }
    }
  }
  return violations;
}

async function main() {
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const manifest = discoverTestTierManifest(repositoryRoot);
  const guiFiles = discoverGuiVitestFiles(repositoryRoot);
  const allPackageTests = [...testTierNames.flatMap((tier) => manifest[tier]), ...guiFiles];
  const sourceGrepViolations = findTestSourceTextGrepViolations({
    files: allPackageTests,
    readSource: (file) => readFileSync(path.join(repositoryRoot, file), "utf8"),
  });
  if (sourceGrepViolations.length > 0) {
    throw new Error(
      `package tests must not read src/*.ts(x) source text for whitebox assertions: ${sourceGrepViolations.map((v) => `${v.file} (${v.line})`).join("; ")}`,
    );
  }
  // Loaded lazily: the boundary parses imports with TypeScript, which library consumers of this
  // module (runners, lint rules) must not pay for.
  const { findManagedRuntimeTierViolations, formatManagedRuntimeTierViolation } =
    await import("./managed-runtime-tier-boundary.mjs");
  const violations = findManagedRuntimeTierViolations({
    repoRoot: repositoryRoot,
    manifest,
    readSource: (file) => readFileSync(path.join(repositoryRoot, file), "utf8"),
  });
  if (violations.length > 0) throw new Error(violations.map(formatManagedRuntimeTierViolation).join("\n"));
  const count = testTierNames.reduce((total, tier) => total + manifest[tier].length, 0);
  console.log(`Test tier manifest passed (${count} test files).`);
}

function walk(directory, repoRoot, files, misnamed) {
  walkScannableFiles(directory, repoRoot, (relativePath, name, entryPath) => {
    if (testFilePattern.test(name)) {
      files.push(relativePath);
    } else if (
      !alternateTestDiscovery.some((discoveredElsewhere) => discoveredElsewhere(relativePath)) &&
      testRegistrationPattern.test(readFileSync(entryPath, "utf8"))
    ) {
      misnamed.push(relativePath);
    }
  });
}

function walkScannableFiles(directory, repoRoot, onFile, ignored = ignoredDirectoryNames) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    if (entry.name.startsWith(".") || ignored.has(entry.name)) continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walkScannableFiles(entryPath, repoRoot, onFile, ignored);
      continue;
    }
    if (!entry.isFile() || !scannableFilePattern.test(entry.name)) continue;
    const relativePath = path.relative(repoRoot, entryPath).split(path.sep).join("/");
    onFile(relativePath, entry.name, entryPath);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Test tier manifest failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
