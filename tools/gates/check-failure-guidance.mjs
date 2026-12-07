import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const registryPath = path.join(import.meta.dirname, "failure-guidance-registry.json");
const manifestPath = path.join(repoRoot, "tools/gate-manifest.json");

function headingSlug(text) {
  return text
    .trim()
    .replace(/^#+\s*/u, "")
    .replace(/\s+#+\s*$/u, "")
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/gu, "-");
}

export function collectGuidanceRegistryIssues(registry, manifest, rootDir) {
  const issues = [];
  const seenIds = new Set();
  const manifestGates = new Map((manifest.gates ?? []).map((gate) => [gate.id, gate]));

  for (const entry of registry.gates ?? []) {
    if (seenIds.has(entry.id)) issues.push(`duplicate gate id: ${entry.id}`);
    seenIds.add(entry.id);

    const gate = manifestGates.get(entry.id);
    if (!gate) {
      issues.push(`${entry.id}: missing gate-manifest entry`);
      continue;
    }
    if (!entry.spec || !entry.spec.includes("#")) {
      issues.push(`${entry.id}: spec must include a Markdown anchor`);
    } else {
      const [relativePath, anchor] = entry.spec.split("#");
      const absolutePath = path.resolve(rootDir, relativePath);
      if (!absolutePath.startsWith(`${path.resolve(rootDir)}${path.sep}`)) {
        issues.push(`${entry.id}: spec path must stay inside the repository`);
      } else {
        try {
          const headings = readFileSync(absolutePath, "utf8")
            .split(/\r?\n/u)
            .filter((line) => /^#{1,6}\s/u.test(line))
            .map(headingSlug);
          if (!headings.includes(anchor.toLocaleLowerCase())) issues.push(`${entry.id}: missing Markdown anchor ${entry.spec}`);
        } catch (error) {
          if (error?.code === "ENOENT") issues.push(`${entry.id}: Markdown file does not exist: ${relativePath}`);
          else throw error;
        }
      }
    }

    const selector = gate.positiveControl?.evidence?.find((evidence) => /\.(?:test|spec)\.[cm]?[jt]s$/u.test(evidence));
    if (!selector) {
      issues.push(`${entry.id}: gate-manifest has no positive-control test selector`);
    } else if (!readExists(rootDir, selector)) {
      issues.push(`${entry.id}: positive-control test does not exist: ${selector}`);
    }
    if (typeof entry.delete_when !== "string" || entry.delete_when.trim().length === 0) {
      issues.push(`${entry.id}: delete_when must be a non-empty condition`);
    }
  }

  return issues;
}

function readExists(rootDir, relativePath) {
  try {
    readFileSync(path.resolve(rootDir, relativePath));
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function main() {
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const issues = collectGuidanceRegistryIssues(registry, manifest, repoRoot);
  if (issues.length > 0) {
    console.error(issues.join("\n"));
    return 1;
  }
  console.log(`failure-guidance metadata: valid (${registry.gates.length} gates)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main();
