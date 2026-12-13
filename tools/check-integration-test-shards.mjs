#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readPerFileDiskCache, writePerFileDiskCache } from "./ontology/scan-cache.ts";
import {
  integrationShardCount,
  integrationShardSummaries,
  integrationTestFileWeightsMs,
  validateIntegrationTestShards,
} from "./integration-test-shards.mjs";
import { discoverTestFiles, discoverTestTierManifest, parseTestTierMarker } from "./test-tier-manifest.mjs";
import { validateManifest } from "./node-test-runner-lib.mjs";

const defaultRepoRoot = path.resolve(import.meta.dirname, "..");
const workflowPath = path.join(defaultRepoRoot, ".github/workflows/rewrite-ci.yml");
const gateManifestPath = path.join(defaultRepoRoot, "tools/gate-manifest.json");
const deletionAllowlistRelativePath = "tools/gate-allowlists/check-integration-test-shards.json";

export function checkIntegrationTestShards({
  repoRoot = defaultRepoRoot,
  weightOverrides = integrationTestFileWeightsMs,
  previousTestCount,
  baselineRef,
  workflowText = readFileSync(workflowPath, "utf8"),
  gateManifestText = readFileSync(gateManifestPath, "utf8"),
  deletionAllowlistText,
  testFiles: suppliedTestFiles,
  testTierManifest: suppliedTestTierManifest,
} = {}) {
  const testFiles = suppliedTestFiles ?? discoverTestFiles(repoRoot);
  const testTierManifest = suppliedTestTierManifest ?? discoverTestTierManifest(repoRoot);
  const integrationFiles = testTierManifest.integration;
  const manifestValidation = validateManifest(testFiles, testTierManifest);
  const allowlist = parseDeletionAllowlist(
    deletionAllowlistText ?? readDeletionAllowlist(repoRoot),
    deletionAllowlistRelativePath,
  );
  const shardValidation = validateIntegrationTestShards(integrationFiles, weightOverrides, {
    overBudgetFiles: allowlist.overBudgetFiles,
  });
  const workflowValidation = validateIntegrationShardWorkflowMatrix(workflowText, integrationShardCount);
  const gateValidation = validateIntegrationShardRequiredContexts(gateManifestText, integrationShardCount);
  const baseline =
    previousTestCount === undefined
      ? previousIntegrationTestState(repoRoot, baselineRef)
      : { count: previousTestCount, files: null, ref: null };
  const resolvedPreviousCount = baseline.count;
  const delta = resolvedPreviousCount === null ? null : integrationFiles.length - resolvedPreviousCount;
  const deletionValidation = validateIntentionalTestDeletions({
    repoRoot,
    testFiles,
    integrationFiles,
    baseline,
    delta,
    currentText: deletionAllowlistText,
  });
  const ratchetErrors =
    resolvedPreviousCount === null
      ? ["unable to resolve previous integration test count from Git baseline"]
      : deletionValidation.errors;
  const errors = [
    ...manifestValidation.errors,
    ...shardValidation.errors,
    ...workflowValidation.errors,
    ...gateValidation.errors,
    ...ratchetErrors,
  ];

  return {
    ok: errors.length === 0,
    errors,
    derivedFiles: integrationFiles,
    executionFiles: integrationFiles,
    summaries: integrationShardSummaries(integrationFiles, weightOverrides),
    currentCount: integrationFiles.length,
    previousCount: resolvedPreviousCount,
    delta,
    deletedFiles: deletionValidation.deletedFiles,
    confirmedDeletions: deletionValidation.confirmedDeletions,
    workflowShards: workflowValidation.shards,
    requiredContexts: gateValidation.contexts,
  };
}

export function validateIntegrationShardWorkflowMatrix(workflowText, shardCount = integrationShardCount) {
  const shards = parseIntegrationShardMatrix(workflowText);
  const expected = Array.from({ length: shardCount }, (_, index) => index + 1);
  const errors = [];
  if (shards.length === 0) {
    errors.push("integration-shard workflow matrix shard list is missing");
  } else if (!sameOrderedList(shards, expected)) {
    errors.push(
      `integration-shard workflow matrix mismatch: expected [${expected.join(", ")}], got [${shards.join(", ")}]`,
    );
  }
  return { shards, errors };
}

export function validateIntegrationShardRequiredContexts(gateManifestText, shardCount = integrationShardCount) {
  const expected = Array.from({ length: shardCount }, (_, index) => `integration-shard (${index + 1})`);
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(gateManifestText);
  } catch (error) {
    return { contexts: [], errors: [`gate-manifest.json parse failed: ${error.message}`] };
  }

  const gate = Array.isArray(manifest.gates)
    ? manifest.gates.find((entry) => entry.id === "test-integration")
    : undefined;
  const githubContexts = gate?.githubContext?.requiredContexts;
  const branchProtectionContexts = gate?.executionSurfaces?.branchProtection?.contexts;
  if (!Array.isArray(githubContexts)) {
    errors.push("test-integration githubContext.requiredContexts is missing");
  } else if (!sameOrderedList(githubContexts, expected)) {
    errors.push(
      `test-integration githubContext.requiredContexts mismatch: expected [${expected.join(", ")}], got [${githubContexts.join(", ")}]`,
    );
  }
  if (!Array.isArray(branchProtectionContexts)) {
    errors.push("test-integration executionSurfaces.branchProtection.contexts is missing");
  } else if (!sameOrderedList(branchProtectionContexts, expected)) {
    errors.push(
      `test-integration executionSurfaces.branchProtection.contexts mismatch: expected [${expected.join(", ")}], got [${branchProtectionContexts.join(", ")}]`,
    );
  }
  return { contexts: Array.isArray(githubContexts) ? githubContexts : [], errors };
}

function previousIntegrationTestState(repoRoot, requestedRef) {
  try {
    const ref = requestedRef ?? resolveBaselineRef(repoRoot);
    if (ref === null) return { count: null, files: null, ref: null };
    const sha = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const cache = existsSync(path.join(repoRoot, "node_modules"))
      ? readPerFileDiskCache(repoRoot, "integration-baseline-v1.json")
      : null;
    if (cache && cache[sha] && typeof cache[sha].count === "number" && Array.isArray(cache[sha].files)) {
      return { count: cache[sha].count, files: cache[sha].files, ref };
    }
    const output = execFileSync("git", ["ls-tree", "-r", "--name-only", ref, "--", "packages", "tools"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const files = output.split(/\r?\n/u).filter((file) => /\.(?:test|spec)\.(?:mjs|js|ts)$/u.test(file));
    const fastTiers = previousTiersViaGitGrep(repoRoot, ref, files);
    if (fastTiers !== null) {
      if (cache) {
        cache[sha] = { count: fastTiers.length, files: fastTiers };
        writePerFileDiskCache(repoRoot, "integration-baseline-v1.json", cache);
      }
      return { count: fastTiers.length, files: fastTiers, ref };
    }
    const sources = readGitSources(repoRoot, ref, files);
    const tiers = sources.map((source, index) => {
      const file = files[index];
      try {
        return parseTestTierMarker(source, file);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("test tier marker missing:")) return null;
        throw error;
      }
    });
    const missingMarkers = tiers.filter((tier) => tier === null).length;
    if (missingMarkers > 0 && missingMarkers < files.length) {
      return { count: null, files: null, ref };
    }
    const integration =
      missingMarkers === 0
        ? files.filter((_, index) => tiers[index] === "integration")
        : legacyIntegrationFiles(repoRoot, ref, files);
    if (cache) {
      cache[sha] = { count: integration.length, files: integration };
      writePerFileDiskCache(repoRoot, "integration-baseline-v1.json", cache);
    }
    return { count: integration.length, files: integration, ref };
  } catch {
    return { count: null, files: null, ref: null };
  }
}

function previousTiersViaGitGrep(repoRoot, ref, files) {
  try {
    const fileSet = new Set(files);
    const out = execFileSync(
      "git",
      ["grep", "--full-name", "-E", "^// harness-test-tier:", ref, "--", "packages", "tools"],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
    const integration = [];
    const seen = new Set();
    for (const line of out.split(/\r?\n/u)) {
      if (!line) continue;
      const prefix = `${ref}:`;
      const rest = line.startsWith(prefix) ? line.slice(prefix.length) : line;
      const colon = rest.indexOf(":");
      if (colon < 0) continue;
      const file = rest.slice(0, colon);
      if (!fileSet.has(file) || seen.has(file)) continue;
      seen.add(file);
      const tier = parseTestTierMarker(rest.slice(colon + 1), file);
      if (tier === "integration") integration.push(file);
    }
    return seen.size === fileSet.size ? integration : null;
  } catch {
    return null;
  }
}

function readGitSources(repoRoot, ref, files) {
  const sources = [];
  // The whole-repository frame stream can exceed the 16 MiB child buffer, so read bounded slices.
  for (let offset = 0; offset < files.length; offset += 512) {
    sources.push(...readGitSourceBatch(repoRoot, ref, files.slice(offset, offset + 512)));
  }
  return sources;
}

function readGitSourceBatch(repoRoot, ref, files) {
  const output = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repoRoot,
    input: files.map((file) => `${ref}:${file}`).join("\n") + "\n",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const sources = [];
  let offset = 0;
  for (const file of files) {
    const headerEnd = output.indexOf(0x0a, offset);
    if (headerEnd < 0) throw new Error(`missing Git object header for ${file}`);
    const header = output.subarray(offset, headerEnd).toString("utf8");
    const match = /^[0-9a-f]+\s+\w+\s+(\d+)$/u.exec(header);
    if (!match) throw new Error(`unable to read Git object for ${file}: ${header}`);
    const size = Number(match[1]);
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (contentEnd >= output.length || output[contentEnd] !== 0x0a) {
      throw new Error(`truncated Git object for ${file}`);
    }
    sources.push(output.subarray(contentStart, contentEnd).toString("utf8"));
    offset = contentEnd + 1;
  }
  return sources;
}

function legacyIntegrationFiles(repoRoot, ref, files) {
  try {
    const source = execFileSync("git", ["show", `${ref}:tools/test-tier-manifest.mjs`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const fast = parseLegacyTierArray(source, "fast", "contract");
    const contract = parseLegacyTierArray(source, "contract", null);
    const explicitlyClassified = new Set([...fast, ...contract]);
    return files.filter((file) => !explicitlyClassified.has(file));
  } catch {
    return files;
  }
}

function parseLegacyTierArray(source, tier, nextTier) {
  const label = `${tier}:`;
  const start = source.indexOf(label);
  if (start < 0) throw new Error(`legacy test tier array missing: ${tier}`);
  const boundary = nextTier === null ? source.indexOf("\n};", start) : source.indexOf(`\n  ${nextTier}:`, start);
  if (boundary < 0) throw new Error(`legacy test tier array boundary missing: ${tier}`);
  const segment = source.slice(start + label.length, boundary);
  const arrayStart = segment.indexOf("[");
  const arrayEnd = segment.lastIndexOf("]");
  if (arrayStart < 0 || arrayEnd < arrayStart) throw new Error(`legacy test tier array invalid: ${tier}`);
  return JSON.parse(segment.slice(arrayStart, arrayEnd + 1));
}

function validateIntentionalTestDeletions({ repoRoot, testFiles, integrationFiles, baseline, delta, currentText }) {
  const current = parseDeletionAllowlist(currentText ?? readDeletionAllowlist(repoRoot), deletionAllowlistRelativePath);
  const previous =
    baseline.ref === null
      ? { paths: [], errors: [] }
      : parseDeletionAllowlist(
          readBaselineDeletionAllowlist(repoRoot, baseline.ref),
          `${baseline.ref}:${deletionAllowlistRelativePath}`,
          { validateRefs: false },
        );
  const errors = [...current.errors, ...previous.errors];
  const previousPaths = new Set(previous.paths);
  const newlyConfirmed = current.paths.filter((file) => !previousPaths.has(file));
  const previousIntegration = new Set(baseline.files ?? []);
  const currentIntegration = new Set(integrationFiles);
  const deletedFiles =
    baseline.files === null ? [] : [...previousIntegration].filter((file) => !currentIntegration.has(file)).sort();
  const deletedSet = new Set(deletedFiles);
  const confirmedDeletions = deletedFiles.filter((file) => newlyConfirmed.includes(file));

  for (const file of current.paths) {
    if (testFiles.includes(file)) errors.push(`intentional test deletion path exists on disk: ${file}`);
  }
  for (const file of newlyConfirmed) {
    if (!deletedSet.has(file))
      errors.push(`new intentional test deletion confirmation does not match a baseline deletion: ${file}`);
  }

  if (delta < 0) {
    if (baseline.files === null) {
      errors.push(
        `integration test count decreased: current=${integrationFiles.length} previous=${baseline.count} delta=${delta}`,
      );
    } else {
      const unconfirmed = deletedFiles.filter((file) => !newlyConfirmed.includes(file));
      if (unconfirmed.length > 0) {
        errors.push(
          `integration test count decreased without path confirmation: current=${integrationFiles.length} previous=${baseline.count} delta=${delta} unconfirmed=[${unconfirmed.join(", ")}]`,
        );
      }
    }
  }

  return { errors, deletedFiles, confirmedDeletions };
}

function readDeletionAllowlist(repoRoot) {
  try {
    return readFileSync(path.join(repoRoot, deletionAllowlistRelativePath), "utf8");
  } catch (error) {
    return JSON.stringify({ readError: error.message });
  }
}

function readBaselineDeletionAllowlist(repoRoot, ref) {
  try {
    return execFileSync("git", ["show", `${ref}:${deletionAllowlistRelativePath}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return emptyDeletionAllowlistText();
  }
}

function parseDeletionAllowlist(text, displayPath, { validateRefs = true } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { paths: [], overBudgetFiles: [], errors: [`${displayPath} is not valid JSON: ${error.message}`] };
  }
  if (parsed.readError)
    return { paths: [], overBudgetFiles: [], errors: [`unable to read ${displayPath}: ${parsed.readError}`] };
  if (parsed.schema !== "harness-anything/gate-allowlist/v1" || parsed.gateId !== "check-integration-test-shards") {
    return {
      paths: [],
      overBudgetFiles: [],
      errors: [`${displayPath} must be a check-integration-test-shards gate allowlist`],
    };
  }
  const entries = parsed.entries?.intentionalTestDeletions;
  if (!Array.isArray(entries))
    return { paths: [], overBudgetFiles: [], errors: [`${displayPath} missing entries.intentionalTestDeletions`] };
  const paths = [];
  const errors = [];
  const overBudgetFiles = [];
  for (const [index, entry] of (parsed.entries.overBudgetFiles ?? []).entries()) {
    const label = `${displayPath} entries.overBudgetFiles[${index}]`;
    if (typeof entry?.value !== "string" || typeof entry.reason !== "string" || entry.reason.trim() === "")
      errors.push(`${label} must name a test file and the reason it cannot be split`);
    else overBudgetFiles.push(entry.value);
  }
  for (const [index, entry] of entries.entries()) {
    const label = `${displayPath} entries.intentionalTestDeletions[${index}]`;
    if (
      typeof entry?.value !== "string" ||
      !/^(?:packages|tools)\/.+\.(?:test|spec)\.(?:mjs|js|ts)$/u.test(entry.value)
    ) {
      errors.push(`${label}.value must be an exact repository test file path`);
      continue;
    }
    if (
      validateRefs &&
      (typeof entry.ref !== "string" ||
        !/^(?:task_(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{26})$|ADR-\d{4}|dec_[A-Za-z0-9_]+)/u.test(entry.ref))
    ) {
      errors.push(`${label}.ref must cite an ADR, decision, or task id`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "")
      errors.push(`${label}.reason must be non-empty`);
    if (paths.includes(entry.value)) errors.push(`${label}.value is duplicated: ${entry.value}`);
    paths.push(entry.value);
  }
  return { paths, errors, overBudgetFiles };
}

function emptyDeletionAllowlistText() {
  return JSON.stringify({
    schema: "harness-anything/gate-allowlist/v1",
    gateId: "check-integration-test-shards",
    entries: { intentionalTestDeletions: [] },
  });
}

function resolveBaselineRef(repoRoot) {
  if (!process.env.CI && process.env.HARNESS_TEST_COUNT_BASE_REF && path.resolve(repoRoot) === defaultRepoRoot)
    return process.env.HARNESS_TEST_COUNT_BASE_REF;
  const head = git(repoRoot, ["rev-parse", "HEAD"]);
  if (head === null) return null;
  const worktreeChanges = git(repoRoot, ["status", "--porcelain", "--", "packages", "tools"]);
  if (worktreeChanges) return head;
  const mergeBase = git(repoRoot, ["merge-base", "HEAD", "origin/main"]);
  if (mergeBase !== null && mergeBase !== head) return mergeBase;
  return git(repoRoot, ["rev-parse", "HEAD^"]);
}

function git(repoRoot, args) {
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function sameOrderedList(actual, expected) {
  return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function parseIntegrationShardMatrix(workflowText) {
  const lines = workflowText.split(/\r?\n/u);
  let inIntegrationShardJob = false;
  let jobIndent = 0;
  for (const line of lines) {
    const jobMatch = /^(\s*)integration-shard:\s*$/u.exec(line);
    if (jobMatch) {
      inIntegrationShardJob = true;
      jobIndent = jobMatch[1].length;
      continue;
    }
    if (!inIntegrationShardJob) continue;
    const nextJobMatch = /^(\s*)[A-Za-z0-9_-]+:\s*$/u.exec(line);
    if (nextJobMatch && nextJobMatch[1].length <= jobIndent) return [];
    const shardMatch = /^\s*shard:\s*\[(.+?)\]\s*$/u.exec(line);
    if (shardMatch) {
      return shardMatch[1]
        .split(",")
        .map((entry) => Number(entry.trim()))
        .filter(Number.isInteger);
    }
  }
  return [];
}

function main() {
  const result = checkIntegrationTestShards();
  if (!result.ok) {
    for (const error of result.errors) console.error(error);
    process.exitCode = 1;
    return;
  }
  const previous = result.previousCount === null ? "unavailable" : result.previousCount;
  const delta = result.delta === null ? "unavailable" : result.delta;
  console.log(
    `integration shard check passed: current=${result.currentCount} previous=${previous} delta=${delta} shards=${result.summaries.length} workflowShards=[${result.workflowShards.join(", ")}] requiredContexts=[${result.requiredContexts.join(", ")}]`,
  );
  for (const summary of result.summaries) {
    console.log(
      `shard ${summary.id}: files=${summary.files} estimatedMs=${summary.estimatedMs.toFixed(1)} estimatedWallMs=${summary.estimatedWallMs.toFixed(1)}`,
    );
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
