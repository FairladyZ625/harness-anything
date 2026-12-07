import path from "node:path";
import { fileURLToPath } from "node:url";
import { listWorktreeFiles } from "./gates/git.mjs";
import { readTextCachedSync } from "./gates/shared-scan-context.mjs";

const defaultScanRoots = ["packages/cli/src", "packages/kernel/src"];

const forbiddenPatterns = [
  {
    name: "message-includes",
    pattern: /\bmessage\.includes\s*\(/u,
    reason: "classify errors with typed error tags or Error subclasses, not message.includes",
  },
  {
    name: "message-starts-with",
    pattern: /\bmessage\.startsWith\s*\(/u,
    reason: "classify errors with typed error tags or Error subclasses, not message.startsWith",
  },
  {
    name: "raw-includes",
    pattern: /\braw\.includes\s*\(/u,
    reason: "classify errors with typed error tags, not MalformedSnapshot.raw text",
  },
  {
    name: "stringified-error-includes",
    pattern: /\bString\s*\([^)\n]*(?:error|cause|raw|message)[^)\n]*\)\.includes\s*\(/u,
    reason: "do not classify stringified errors by substring",
  },
  {
    name: "cli-error-assert-never",
    pattern: /\bassertNever\s*\(/u,
    reason: "CLI error mapping must be keyed by kernel error tag union, not runtime assertNever fallthrough",
  },
];

export function findErrorClassificationViolations(rootDir = process.cwd(), scanRoots = defaultScanRoots) {
  const violations = [];
  for (const scanRoot of scanRoots) {
    const files = listWorktreeFiles(rootDir, [scanRoot]).filter((file) => file.endsWith(".ts"));
    if (files.length === 0) throw new Error(`Error classification: required scan root ${scanRoot} has no source files`);
    for (const relativePath of files) {
      const lines = readTextCachedSync(path.join(rootDir, relativePath)).split(/\r?\n/u);
      lines.forEach((line, index) => {
        for (const forbidden of forbiddenPatterns) {
          if (forbidden.pattern.test(line)) {
            violations.push({
              file: relativePath,
              line: index + 1,
              rule: forbidden.name,
              reason: forbidden.reason,
              source: line.trim(),
            });
          }
        }
      });
    }
  }
  return violations;
}

export function main() {
  const violations = findErrorClassificationViolations();
  if (violations.length === 0) return 0;

  console.error("Error classification gate failed:");
  for (const violation of violations) {
    console.error(`- ${violation.file}:${violation.line} [${violation.rule}] ${violation.reason}`);
    console.error(`  ${violation.source}`);
  }
  return 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
