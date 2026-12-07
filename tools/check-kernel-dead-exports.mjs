#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { entryValues, loadGateAllowlist } from "./gate-allowlists/load-gate-allowlist.mjs";
import { listWorktreeFiles } from "./gates/git.mjs";
import { readTextCachedSync } from "./gates/shared-scan-context.mjs";

const root = process.cwd();
const kernelEntry = "packages/kernel/src/index.ts";
const sourceFilePattern = /\.(?:ts|tsx|mts|js|jsx|mjs)$/u;
const importPattern =
  /\b(?:import|export)\s+(?:type\s+)?(?:[^"']*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

export function checkKernelDeadExports(targetRoot = root) {
  const allowlist = loadGateAllowlist("check-kernel-dead-exports", {
    requiredSections: ["zeroConsumptionExports"],
  });
  const allowedZeroExports = new Set(entryValues(allowlist.zeroConsumptionExports));

  const exportedNames = collectKernelExports(targetRoot);
  const consumedNames = collectConsumedKernelNames(targetRoot);
  const zeroConsumptionExports = exportedNames.filter((name) => !consumedNames.has(name));
  const findings = [];

  for (const entry of allowlist.zeroConsumptionExports) {
    const until = parseUntil(entry.until);
    if (until === null) {
      findings.push(`allowlist entry ${entry.value} must have a valid YYYY-MM-DD until date`);
    } else if (until < currentUtcDate()) {
      findings.push(`allowlist entry ${entry.value} expired on ${entry.until}`);
    }
  }

  for (const name of zeroConsumptionExports) {
    if (!allowedZeroExports.has(name)) {
      findings.push(`kernel export ${name} has zero non-test consumers and is not allowlisted`);
    }
  }

  for (const name of allowedZeroExports) {
    if (!zeroConsumptionExports.includes(name)) {
      findings.push(`allowlist entry ${name} is stale because the export now has a consumer or no longer exists`);
    }
  }

  return { findings, zeroConsumptionExports, consumedCount: consumedNames.size };
}

export function main() {
  const result = checkKernelDeadExports();
  if (result.findings.length > 0) {
    console.error("Kernel dead-export check failed:");
    for (const finding of result.findings) console.error(`- ${finding}`);
    return 1;
  }
  console.log(
    `Kernel dead-export check passed (${result.zeroConsumptionExports.length} allowlisted zero-consumption export(s), ${result.consumedCount} consumed export(s)).`,
  );
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}

function collectKernelExports(targetRoot) {
  const configPath = path.join(targetRoot, "packages/kernel/tsconfig.json");
  if (!configPath) throw new Error("tsconfig.json not found");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath));
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const source = program.getSourceFile(path.join(targetRoot, kernelEntry));
  if (!source) throw new Error(`${kernelEntry} is not in the TypeScript program`);
  const checker = program.getTypeChecker();
  const symbol = checker.getSymbolAtLocation(source);
  if (!symbol) throw new Error(`${kernelEntry} has no module symbol`);
  return checker
    .getExportsOfModule(symbol)
    .filter(
      (item) =>
        !item.declarations?.some((declaration) =>
          declaration.getSourceFile().fileName.includes("/packages/kernel/src/ports/"),
        ),
    )
    .map((item) => String(item.escapedName))
    .filter((name) => name !== "default" && !name.startsWith("__"))
    .sort((left, right) => left.localeCompare(right));
}

function parseUntil(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value ? null : value;
}

function currentUtcDate() {
  return new Date().toISOString().slice(0, 10);
}

function collectConsumedKernelNames(targetRoot) {
  const files = listWorktreeFiles(targetRoot, ["packages", "tools"])
    .filter(
      (rel) => sourceFilePattern.test(rel) && !isTestOrFixturePath(rel) && !rel.startsWith("packages/kernel/src/"),
    )
    .map((rel) => path.join(targetRoot, rel));
  const consumed = new Set();

  for (const file of files) {
    const text = readTextCachedSync(file);
    for (const match of text.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier || !isKernelImport(file, specifier)) continue;
      const statement = match[0];
      for (const name of extractNamedImports(statement)) consumed.add(name);
      const namespace = extractNamespaceImport(statement);
      if (namespace) {
        for (const property of extractNamespacePropertyReads(text, namespace)) consumed.add(property);
      }
    }
  }
  return consumed;
}

function isTestOrFixturePath(rel) {
  return /(?:^|\/)(?:__fixtures__|fixtures|test|tests)\//u.test(rel) || /\.test\.[cm]?[jt]s$/u.test(rel);
}

function isKernelImport(file, specifier) {
  if (specifier === "@harness-anything/kernel" || specifier.startsWith("@harness-anything/kernel/")) return true;
  if (specifier.includes("kernel/src/")) return true;
  if (!specifier.startsWith(".")) return false;
  const resolved = path
    .relative(root, path.normalize(path.join(path.dirname(file), specifier)))
    .split(path.sep)
    .join("/");
  return (
    resolved === "packages/kernel/src/index.ts" ||
    resolved.startsWith("packages/kernel/src/") ||
    resolved === "packages/kernel/src/index" ||
    resolved.startsWith("packages/kernel/src/index.")
  );
}

function extractNamedImports(statement) {
  const namedMatch = /\{([\s\S]*?)\}/u.exec(statement);
  if (!namedMatch) return [];
  return namedMatch[1]
    .split(",")
    .map((raw) => raw.trim().replace(/^type\s+/u, ""))
    .filter(Boolean)
    .map((part) => part.split(/\s+as\s+/u)[0]?.trim())
    .filter(Boolean);
}

function extractNamespaceImport(statement) {
  const match = /^import\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\b/u.exec(statement.trim());
  return match?.[1] ?? null;
}

function extractNamespacePropertyReads(text, namespace) {
  const properties = new Set();
  const pattern = new RegExp(`(?<![\\\\w$])${escapeRegExp(namespace)}\\\\.([A-Za-z_$][\\\\w$]*)`, "gu");
  for (const match of text.matchAll(pattern)) properties.add(match[1]);
  return properties;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
