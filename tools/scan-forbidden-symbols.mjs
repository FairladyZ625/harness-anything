import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadGateAllowlist, patternEntries } from "./gate-allowlists/load-gate-allowlist.mjs";
import { listWorktreeFiles } from "./gates/git.mjs";
import { readTextCached } from "./gates/shared-scan-context.mjs";

const sourceFile = /\.(?:ts|mts|js|mjs)$/;

export async function scanForbiddenSymbols(root = process.cwd()) {
  const allowlist = loadGateAllowlist("scan-forbidden-symbols", {
    requiredSections: ["forbiddenSymbols"],
  });
  const forbidden = patternEntries(allowlist.forbiddenSymbols);
  const violations = [];

  const files = listWorktreeFiles(root, ["packages"]).filter((file) => sourceFile.test(file));
  if (files.length === 0) throw new Error("scan-forbidden-symbols: required scan root packages has no source files");
  for (const filePath of files) {
    const text = await readTextCached(path.join(root, filePath));
    for (const { label, pattern, includePathPattern } of forbidden) {
      if (includePathPattern && !includePathPattern.test(filePath)) continue;
      if (pattern.test(text)) {
        violations.push(`${filePath}: forbidden symbol ${label}`);
      }
    }
  }
  return violations;
}

export async function main() {
  const violations = await scanForbiddenSymbols();
  if (violations.length > 0) {
    console.error("Forbidden symbols found:");
    for (const violation of violations) console.error(`- ${violation}`);
    return 1;
  }
  console.log("Forbidden symbol scan passed.");
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
