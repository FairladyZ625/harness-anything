import { hash as sha256 } from "node:crypto";
import path from "node:path";
import ts from "typescript";
import { activeSharedScanContext, readTextCached } from "../gates/shared-scan-context.mjs";
import { CODE_FILE_RE, TEST_OR_FIXTURE_RE, type OntologyVerifyContext } from "./context.ts";
import { readPerFileDiskCache, writePerFileDiskCache } from "./scan-cache.ts";

const GATE_ID = "check-fallback-boundaries";
const ALLOWLIST_REL = `tools/gate-allowlists/${GATE_ID}.json`;
const EXCLUDED = new Set([
  "tools/gates/syntax-boundary-utils.mjs",
  "tools/check-fallback-boundaries.mjs",
  "tools/ontology/checks-fallback-boundaries.ts",
]);
const OFFLINE_MAINTENANCE_FULL_HISTORY_READERS = new Set([
  "packages/storage/src/projection/rebuildable-task-projection-event-application.ts#catchUpRound",
  "packages/storage/src/store/ledger-backup.ts#readSqliteEvents",
  "packages/storage/src/store/sqlite-event-store.ts#migrateEventsToSqlite",
  "packages/storage/src/store/sqlite-task-event-publication.ts#publishConvertedGeneration",
  "packages/storage/src/store/sqlite-task-event-publication.ts#readCertifiedGitFollower",
  "packages/storage/src/store/sqlite-task-event-publication.ts#ledgerWorktreeBaseline",
]);

function isProductionSource(rel: string): boolean {
  if (/^packages\/[^/]+\/src\//u.test(rel)) return !TEST_OR_FIXTURE_RE.test(rel);
  return rel.startsWith("tools/gates/") && !rel.startsWith("tools/gates/test/") && !TEST_OR_FIXTURE_RE.test(rel);
}

function callName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return null;
}

function functionName(node: ts.Node): string {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if ((ts.isFunctionExpression(current) || ts.isArrowFunction(current)) && current.parent) {
      if (ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name))
        return current.parent.name.text;
      if (ts.isPropertyAssignment(current.parent)) return current.parent.name.getText();
      if (ts.isMethodDeclaration(current.parent) && current.parent.name) return current.parent.name.getText();
    }
    if (ts.isMethodDeclaration(current) && current.name) return current.name.getText();
  }
  return "<module>";
}

function unwrapExpression(node: ts.Expression | undefined): ts.Expression | undefined {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function isUndefinedExpression(node: ts.Expression | undefined): boolean {
  return !node || (ts.isIdentifier(node) && node.text === "undefined") || ts.isVoidExpression(node);
}

function isStartArgument(node: ts.Expression | undefined): boolean {
  const value = unwrapExpression(node);
  return (
    isUndefinedExpression(value) ||
    value?.kind === ts.SyntaxKind.NullKeyword ||
    (value !== undefined && ts.isNumericLiteral(value) && value.text === "0")
  );
}

function hasIdentifierText(node: ts.Expression | undefined, text: string): boolean {
  return Boolean(node && ts.isIdentifier(node) && node.text === text);
}

function isQueryKeyBuilderCall(callee: ts.Expression | undefined): boolean {
  return Boolean(
    callee &&
      ts.isPropertyAccessExpression(callee) &&
      hasIdentifierText(unwrapExpression(callee.expression), "runtimeQueryKeys"),
  );
}

function isRuntimeReadsEventsCall(callee: ts.Expression | undefined): boolean {
  const recv = callee && ts.isPropertyAccessExpression(callee) ? unwrapExpression(callee.expression) : undefined;
  return Boolean(recv && ts.isPropertyAccessExpression(recv) && recv.name.text === "runtimeReads");
}

function isClientEventsResetCall(node: ts.CallExpression): boolean {
  const afterCursor = unwrapExpression(node.arguments[2]);
  return (
    node.arguments.length < 3 ||
    isUndefinedExpression(afterCursor) ||
    (afterCursor !== undefined && ts.isStringLiteralLike(afterCursor) && afterCursor.text === "lifecycle:0")
  );
}

export function isFullHistoryCall(node: ts.CallExpression): boolean {
  const callee = unwrapExpression(node.expression);
  if (!callee || isQueryKeyBuilderCall(callee)) return false;
  const name = callName(callee);
  if (name === "readEventsThrough") return true;
  if (name === "readBatch") return isStartArgument(node.arguments[0]);
  if (name === "readPendingEvents") {
    return node.arguments.some((argument) => {
      const value = unwrapExpression(argument);
      return Boolean(value && ts.isNumericLiteral(value) && value.text === "0");
    });
  }
  if (name === "events") {
    if (isRuntimeReadsEventsCall(callee)) return false;
    if (
      ts.isPropertyAccessExpression(callee) &&
      hasIdentifierText(unwrapExpression(callee.expression), "agentRuntimeClient")
    ) {
      return isClientEventsResetCall(node);
    }
    return node.arguments.length === 0;
  }
  return name === "read" && ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === "events";
}

function visitCatchBody(node: ts.Node, callback: (n: ts.Node) => void): void {
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return;
  callback(node);
  ts.forEachChild(node, (child) => visitCatchBody(child, callback));
}

function exactSync(actualKeys: Set<string>, entries: any[], keyOf: (entry: any) => string): string[] {
  const expected = new Set(entries.map(keyOf));
  const missing = [...actualKeys].filter((k) => !expected.has(k));
  const stale = [...expected].filter((k) => !actualKeys.has(k));
  if (missing.length === 0 && stale.length === 0) return [];
  return [
    ...missing.map((k) => `unlisted: ${k}`),
    ...stale.map((k) => `stale: ${k}`),
    `update ${ALLOWLIST_REL} with the required rationale fields`,
  ];
}

export async function evaluateFallbackBoundaries(ctx: OntologyVerifyContext): Promise<{
  violations: string[];
  summary: string;
}> {
  const consume = new Set<string>();
  const scans = new Set<string>();
  const substitutions = new Set<string>();

  const files = ctx
    .listFiles(["packages", "tools"])
    .filter((rel) => CODE_FILE_RE.test(rel) && !rel.endsWith(".d.ts") && isProductionSource(rel) && !EXCLUDED.has(rel));

  const diskCache = activeSharedScanContext(ctx.rootDir)
    ? readPerFileDiskCache(ctx.rootDir, "ontology-fallback-v1.json")
    : null;
  let cacheDirty = false;

  for (const rel of files) {
    const text = ctx.readText(rel);
    if (
      !text.includes("consumeKnownError") &&
      !text.includes("catch") &&
      !text.includes("readEventsThrough") &&
      !text.includes("readBatch") &&
      !text.includes("readPendingEvents") &&
      !text.includes("events")
    ) {
      continue;
    }
    const digest = diskCache ? sha256("sha256", text) : null;
    if (diskCache && digest && diskCache[rel]?.digest === digest) {
      for (const k of diskCache[rel].consume ?? []) consume.add(k);
      for (const k of diskCache[rel].scans ?? []) scans.add(k);
      for (const k of diskCache[rel].substitutions ?? []) substitutions.add(k);
      continue;
    }
    const fConsume: string[] = [];
    const fScans: string[] = [];
    const fSubs: string[] = [];
    const source = ctx.getSourceFile(rel);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        if (callName(node.expression) === "consumeKnownError") {
          const k = `${rel}#${functionName(node)}`;
          consume.add(k);
          fConsume.push(k);
        }
        const k = `${rel}#${functionName(node)}`;
        if (isFullHistoryCall(node) && !OFFLINE_MAINTENANCE_FULL_HISTORY_READERS.has(k)) {
          scans.add(k);
          fScans.push(k);
        }
      }
      if (ts.isCatchClause(node)) {
        visitCatchBody(node.block, (child) => {
          const returnsCall =
            ts.isReturnStatement(child) && child.expression !== undefined && ts.isCallExpression(child.expression);
          const assignsCall =
            ts.isBinaryExpression(child) &&
            child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isCallExpression(child.right);
          if (returnsCall || assignsCall) {
            const k = `${rel}#${functionName(node)}`;
            substitutions.add(k);
            fSubs.push(k);
          }
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (diskCache && digest) {
      diskCache[rel] = { digest, consume: fConsume, scans: fScans, substitutions: fSubs };
      cacheDirty = true;
    }
  }
  if (diskCache && cacheDirty) writePerFileDiskCache(ctx.rootDir, "ontology-fallback-v1.json", diskCache);

  const document = JSON.parse(await readTextCached(path.join(ctx.rootDir, ALLOWLIST_REL)));
  if (document?.schema !== "harness-anything/gate-allowlist/v1") {
    return { violations: ["invalid allowlist schema"], summary: "invalid allowlist" };
  }
  const consumeEntries = document?.entries?.consumeKnownError;
  const scanEntries = document?.entries?.fullHistoryScans;
  const substitutionEntries = document?.entries?.catchSubstitutions;
  const violations: string[] = [];
  if (!Array.isArray(consumeEntries) || consumeEntries.some((e: any) => typeof e !== "string" || !e.includes("#"))) {
    violations.push("entries.consumeKnownError must contain file#function keys");
  }
  if (!Array.isArray(scanEntries)) {
    violations.push("allowlist missing entries.fullHistoryScans");
  }
  if (
    !Array.isArray(substitutionEntries) ||
    substitutionEntries.some((e: any) => typeof e !== "string" || !e.includes("#"))
  ) {
    violations.push("entries.catchSubstitutions must contain file#function keys");
  }
  if (violations.length === 0) {
    const keyOf = (entry: any) => (typeof entry === "string" ? entry : `${entry.file}#${entry.function}`);
    violations.push(...exactSync(consume, consumeEntries, keyOf));
    violations.push(...exactSync(scans, scanEntries, keyOf));
    violations.push(...exactSync(substitutions, substitutionEntries, keyOf));
  }
  return {
    violations,
    summary: `consumeKnownError=${consume.size}, fullHistoryScans=${scans.size}, catchSubstitutions=${substitutions.size}`,
  };
}
