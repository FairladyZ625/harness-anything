#!/usr/bin/env node
/**
 * Standalone crypto-hash hygiene gate.
 *
 * Cryptographic hashes belong at authentication, CAS/blob, migration-integrity, and
 * externally specified digest boundaries. This gate also rejects JSON serialization
 * used as an implicit deep clone and calls through the kernel stable-hash wrappers.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const GATE_ID = "check-crypto-hash-hygiene";
export const GATE_NAME = "crypto-hash hygiene";

const WRAPPER_NAMES = new Set(["sha256Text", "sha256Bytes", "digestText", "stablePayloadHash", "stableDigest"]);

// This gate is intentionally standalone. The list is a narrow seed for boundaries that
// are demonstrably cryptographic. Callers can pass a repository-specific allowlist while
// migrating existing code without weakening the default source-level detector.
export const ALLOWED_BOUNDARY_FILES = Object.freeze({
  "packages/kernel/src/integrity/stable-hash.ts": Object.freeze({
    maxCalls: 8,
    boundary: "canonical cryptographic digest implementation",
  }),
});

function sourceFiles(rootDir) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "generated") continue;
        visit(absolute);
      } else if (
        /\.(?:ts|tsx|mts|js|jsx|mjs)$/u.test(entry.name) &&
        !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(entry.name)
      ) {
        files.push(path.relative(rootDir, absolute).split(path.sep).join("/"));
      }
    }
  };
  for (const packageName of readdirSync(path.join(rootDir, "packages"))) {
    const src = path.join(rootDir, "packages", packageName, "src");
    if (statSafeDirectory(src)) visit(src);
  }
  return files.sort();
}

function statSafeDirectory(directory) {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function scriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(?:mjs|js)$/u.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function calleeName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) {
    const receiver = expression.expression;
    if (ts.isIdentifier(receiver)) return `${receiver.text}.${expression.name.text}`;
    if (ts.isPropertyAccessExpression(receiver)) return `${calleeName(receiver)}.${expression.name.text}`;
  }
  return null;
}

function importedNames(sourceFile) {
  const names = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    const moduleName = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : "";
    if (statement.importClause.name) names.set(statement.importClause.name.text, { moduleName, imported: "default" });
    const bindings = statement.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) names.set(bindings.name.text, { moduleName, imported: "*" });
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        names.set(element.name.text, {
          moduleName,
          imported: element.propertyName?.text ?? element.name.text,
        });
      }
    }
  }
  return names;
}

export function scanSourceCryptoHygiene(sourceText, relPath, existingSourceFile) {
  const sourceFile =
    existingSourceFile ?? ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, scriptKind(relPath));
  const imports = importedNames(sourceFile);
  const cryptoHits = [];
  const deepCloneHits = [];
  const add = (node, kind) =>
    cryptoHits.push({
      file: relPath,
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
      kind,
    });
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const importInfo = ts.isIdentifier(node.expression) ? imports.get(node.expression.text) : undefined;
      const imported = importInfo?.imported;
      if (name === "crypto.subtle.digest" || name === "globalThis.crypto.subtle.digest")
        add(node, "crypto.subtle.digest");
      else if (name?.endsWith(".createHash") || imported === "createHash" || name === "createHash")
        add(node, "createHash");
      else if (name?.endsWith(".createHmac") || imported === "createHmac" || name === "createHmac")
        add(node, "createHmac");
      else if (WRAPPER_NAMES.has(imported ?? name ?? "")) add(node, imported ?? name);
      const parse = name === "JSON.parse";
      const argument = node.arguments[0];
      if (parse && argument && ts.isCallExpression(argument) && calleeName(argument.expression) === "JSON.stringify") {
        deepCloneHits.push({
          file: relPath,
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { cryptoHits, deepCloneHits };
}

export function findSourceCryptoHygieneViolations(sourceText, relPath, options = {}) {
  const normalized = relPath.split(path.sep).join("/");
  const allowed = options.allowedBoundaryFiles ?? ALLOWED_BOUNDARY_FILES;
  const { cryptoHits, deepCloneHits } = scanSourceCryptoHygiene(sourceText, normalized);
  const violations = deepCloneHits.map(
    (hit) => `${hit.file}:${hit.line}: JSON.parse(JSON.stringify(...)) is forbidden`,
  );
  const boundary = allowed[normalized];
  if (cryptoHits.length > 0 && (!boundary || cryptoHits.length > boundary.maxCalls)) {
    const reason = boundary
      ? `hash calls ${cryptoHits.length} exceed boundary limit ${boundary.maxCalls}`
      : "file is outside an approved cryptographic boundary";
    violations.push(`${normalized}: ${reason} (${cryptoHits.map((hit) => hit.kind).join(", ")})`);
  }
  return violations;
}

export function runGate(rootDir = process.cwd(), options = {}) {
  const allowed = options.allowedBoundaryFiles ?? ALLOWED_BOUNDARY_FILES;
  const violations = [];
  const files = {};
  let totalCryptoCalls = 0;
  let totalDeepClones = 0;
  for (const rel of sourceFiles(rootDir)) {
    const source = readFileSync(path.join(rootDir, rel), "utf8");
    const result = scanSourceCryptoHygiene(source, rel);
    totalCryptoCalls += result.cryptoHits.length;
    totalDeepClones += result.deepCloneHits.length;
    if (result.cryptoHits.length > 0) files[rel] = result.cryptoHits.length;
    violations.push(...findSourceCryptoHygieneViolations(source, rel, { allowedBoundaryFiles: allowed }));
  }
  return {
    ok: violations.length === 0,
    gateId: GATE_ID,
    gateName: GATE_NAME,
    violationCount: violations.length,
    totalCryptoCalls,
    totalDeepClones,
    files,
    violations,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const result = runGate(process.cwd());
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else if (result.ok) console.log(`${GATE_NAME}: PASS (crypto=${result.totalCryptoCalls}, deepClones=0)`);
  else {
    console.error(`${GATE_NAME}: FAIL (${result.violationCount} violation(s))`);
    for (const violation of result.violations) console.error(`  - ${violation}`);
    process.exitCode = 1;
  }
}
