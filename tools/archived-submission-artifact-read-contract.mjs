import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const READ_METHOD = "repo.tasks.submissionArtifacts.read";
const TEST_FILE = /\.test\.(?:ts|tsx|mjs)$/u;

/**
 * Every preset profile that archives on complete must have a contract test that
 * reads submission artifacts through the one ledger entry. The test file names
 * the preset (`archived-submission-artifact-read:<id>`) beside that method.
 * The walk is the filesystem, so a fixture that is not in the git index still counts.
 */
export function archivedSubmissionArtifactReadViolations(rootDir) {
  const violations = [];
  const presets = presetsDeclaringArchiveOnComplete(rootDir, violations);
  const covered = coveredPresetIds(rootDir);
  for (const id of presets) {
    if (covered.has(id)) continue;
    violations.push(
      `preset ${id} declares archiveOnComplete but no contract test reads submission artifacts after archive (marker archived-submission-artifact-read:${id} beside ${READ_METHOD})`,
    );
  }
  return violations;
}

function presetsDeclaringArchiveOnComplete(rootDir, violations) {
  const base = path.join(rootDir, "packages", "preset", "assets");
  const ids = [];
  for (const file of walkFiles(base, (name) => name === "preset.json")) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      violations.push(`${path.relative(rootDir, file)}: preset.json is not JSON`);
      continue;
    }
    const profiles = Array.isArray(manifest.profiles) ? manifest.profiles : [];
    const archives =
      manifest.archiveOnComplete === true || profiles.some((profile) => profile && profile.archiveOnComplete === true);
    if (!archives) continue;
    if (typeof manifest.id !== "string" || manifest.id.length === 0) {
      violations.push(`${path.relative(rootDir, file)}: archiveOnComplete preset has no id`);
      continue;
    }
    ids.push(manifest.id);
  }
  return ids;
}

function coveredPresetIds(rootDir) {
  const covered = new Set();
  const roots = [path.join(rootDir, "packages"), path.join(rootDir, "tools")];
  for (const root of roots) {
    for (const file of walkFiles(root, (name) => TEST_FILE.test(name))) {
      const text = readFileSync(file, "utf8");
      if (!text.includes(READ_METHOD)) continue;
      for (const match of text.matchAll(/archived-submission-artifact-read:([A-Za-z0-9_-]+)/gu)) covered.add(match[1]);
    }
  }
  return covered;
}

function walkFiles(directory, includeName) {
  const files = [];
  const stack = [directory];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (includeName(entry.name)) files.push(full);
    }
  }
  return files;
}
