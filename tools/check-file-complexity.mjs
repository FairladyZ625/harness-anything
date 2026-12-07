import path from "node:path";
import { pathToFileURL } from "node:url";
import { listWorktreeFiles } from "./gates/git.mjs";
import { readTextCachedSync } from "./gates/shared-scan-context.mjs";

const sourceFile = /\.(?:ts|tsx|mts|js|jsx|mjs)$/;
// The single execution source for the file size ceiling. Source and test files share it;
// there is no historical or per-directory allowance.
const FILE_COMPLEXITY_POLICY = { maxLines: 2000 };

function countLines(body) {
  return body.length === 0 ? 0 : body.split(/\r?\n/u).length;
}

export function checkFileComplexity(root = process.cwd()) {
  const violations = [];
  const relative = (filePath) => path.relative(root, filePath).split(path.sep).join("/");
  // Tracked plus untracked-but-not-ignored files: gitignored build output never counts.
  const files = listWorktreeFiles(root, ["packages", "tools"])
    .filter((file) => sourceFile.test(file) && !file.endsWith(".d.ts"))
    .map((file) => path.join(root, file));

  for (const filePath of files) {
    const lines = countLines(readTextCachedSync(filePath));
    if (lines <= FILE_COMPLEXITY_POLICY.maxLines) continue;
    violations.push(
      `${relative(filePath)}: ${lines} lines exceeds max ${FILE_COMPLEXITY_POLICY.maxLines}; split this file by responsibility instead of shaving lines`,
    );
  }
  return violations;
}

export function main() {
  const violations = checkFileComplexity();
  if (violations.length > 0) {
    console.error(violations.join("\n"));
    return 1;
  }
  console.log("File complexity check passed.");
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
