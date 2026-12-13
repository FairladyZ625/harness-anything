import { hash as sha256 } from "node:crypto";
import path from "node:path";
import ts from "typescript";
import {
  hostEnvironmentFiles,
  hostEnvironmentIoPorts,
  hostEnvironmentIoModule,
} from "../../packages/kernel/src/domain/host-environment-io.ts";
import { NON_STATE_IO_CATEGORY, nonStateIoDeclarations } from "../gate-allowlists/non-state-io.mjs";
import { readSourceIdentity } from "../gate-allowlists/source-identity.mjs";
import { stateResidencyBaseline } from "../gate-allowlists/state-residency-baseline.mjs";
import { activeSharedScanContext } from "../gates/shared-scan-context.mjs";
import type { OntologyVerifyContext } from "./context.ts";
import { readPerFileDiskCache, writePerFileDiskCache } from "./scan-cache.ts";

export const cacheDriverCatalog: Readonly<Record<string, readonly string[]>> = Object.freeze({
  redis: ["createClient"],
  ioredis: ["Redis", "default"],
  "@keyv/redis": ["KeyvRedis", "default"],
  "@upstash/redis": ["Redis"],
});

const fsWriteApis = new Set([
  "appendFile",
  "appendFileSync",
  "closeSync",
  "copyFile",
  "copyFileSync",
  "cp",
  "cpSync",
  "createWriteStream",
  "fsyncSync",
  "link",
  "linkSync",
  "mkdir",
  "mkdirSync",
  "open",
  "openSync",
  "rename",
  "renameSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "symlink",
  "symlinkSync",
  "truncate",
  "truncateSync",
  "unlink",
  "unlinkSync",
  "write",
  "writeFile",
  "writeFileSync",
  "writeSync",
]);

const STATE_RESIDENCY_HINT_RE =
  /CrossProcessCachePort|writeHostEnvironmentFile|node:sqlite|node:fs|fs\/promises|["']fs["']|DatabaseSync|\bCREATE\b|\bredis\b|ioredis|upstash|cacheDriver/iu;

function visitAst(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node);
  ts.forEachChild(node, (c) => visitAst(c, fn));
}

function tokenText(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const tokens: string[] = [];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    tokens.push(scanner.getTokenText());
  }
  return tokens.join(" ");
}

function scopeName(node: ts.Node, source: ts.SourceFile): string {
  for (let cursor: ts.Node | undefined = node.parent; cursor; cursor = cursor.parent) {
    if (
      (ts.isFunctionDeclaration(cursor) || ts.isMethodDeclaration(cursor) || ts.isVariableDeclaration(cursor)) &&
      cursor.name
    ) {
      return cursor.name.getText(source);
    }
  }
  return "<module>";
}

function topLevelFunctionName(node: ts.Node): string | undefined {
  let cursor = node;
  while (cursor.parent && !ts.isSourceFile(cursor.parent)) cursor = cursor.parent;
  return ts.isFunctionDeclaration(cursor) ? cursor.name?.text : undefined;
}

function importBindings(source: ts.SourceFile): Map<string, { module: string; export: string }> {
  const bindings = new Map<string, { module: string; export: string }>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const mod = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.name) bindings.set(clause.name.text, { module: mod, export: "default" });
    const named = clause?.namedBindings;
    if (named && ts.isNamespaceImport(named)) bindings.set(named.name.text, { module: mod, export: "*" });
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) {
        bindings.set(el.name.text, { module: mod, export: (el.propertyName ?? el.name).text });
      }
    }
  }
  return bindings;
}

function importedSymbol(
  expression: ts.Expression,
  bindings: Map<string, { module: string; export: string }>,
): { module: string; export: string; identity: string } | undefined {
  let symbol: { module: string; export: string } | undefined;
  if (ts.isIdentifier(expression)) symbol = bindings.get(expression.text);
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    const ns = bindings.get(expression.expression.text);
    if (ns && ["*", "default"].includes(ns.export)) {
      symbol = { module: ns.module, export: expression.name.text };
    }
  }
  return symbol ? { ...symbol, identity: `${symbol.module}#${symbol.export}` } : undefined;
}

function resolveLocalModule(rel: string, mod: string): string {
  if (!mod.startsWith(".")) return mod;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), mod));
  return /\.[cm]?[jt]sx?$/u.test(resolved) ? resolved : `${resolved}.ts`;
}

function readOnlySqliteOpen(node: ts.CallExpression | ts.NewExpression): boolean {
  const options = node.arguments?.[1];
  return Boolean(
    options &&
      ts.isObjectLiteralExpression(options) &&
      options.properties.some(
        (prop) =>
          ts.isPropertyAssignment(prop) &&
          prop.name.getText() === "readOnly" &&
          prop.initializer.kind === ts.SyntaxKind.TrueKeyword,
      ),
  );
}

function tableMedium(rel: string): string {
  if (rel.startsWith("packages/storage/src/pg/") && !rel.endsWith("/pg-text-search.ts")) return "postgres-table";
  if (rel.startsWith("packages/storage/src/postgres/") || rel.startsWith("packages/storage/src/migration/postgres-")) {
    return "postgres-table";
  }
  return "sqlite-table";
}

function sqlText(node: ts.Node, source: ts.SourceFile): string {
  if (!ts.isTemplateExpression(node)) return (node as ts.StringLiteralLike).text;
  let result = node.head.text;
  for (const span of node.templateSpans) {
    let value = `\${${span.expression.getText(source)}}`;
    if (ts.isIdentifier(span.expression)) {
      const name = span.expression.text;
      visitAst(source, (candidate) => {
        if (
          ts.isVariableDeclaration(candidate) &&
          ts.isIdentifier(candidate.name) &&
          candidate.name.text === name &&
          candidate.initializer &&
          ts.isStringLiteral(candidate.initializer)
        ) {
          value = candidate.initializer.text;
        }
      });
    }
    result += value + span.literal.text;
  }
  return result;
}

function buildFinding(source: ts.SourceFile, rel: string, node: ts.Node, kind: string, api: string): any {
  const expr = (node as any).expression;
  const identity =
    readSourceIdentity(node, source, "state-store") ?? (expr ? readSourceIdentity(expr, source, "state-store") : null);
  const nonStateIdentity =
    readSourceIdentity(node, source, "non-state") ?? (expr ? readSourceIdentity(expr, source, "non-state") : null);
  const medium =
    kind === "table"
      ? "sqlite-table"
      : kind === "cache"
        ? "shared-cache"
        : api === "DatabaseSync" || api.startsWith("sqlite.")
          ? "sqlite"
          : "filesystem";
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  const digest = sha256("sha256", tokenText(node.getText(source))).slice(0, 16);
  return {
    kind,
    api,
    medium,
    path: rel,
    line: line + 1,
    column: character + 1,
    start: node.getStart(source),
    scope: scopeName(node, source),
    portScope: topLevelFunctionName(node),
    identity,
    nonStateIdentity,
    key: identity ?? `${rel}#${scopeName(node, source)}#${api}#${digest}`,
  };
}

function inspectSource(rel: string, source: ts.SourceFile, localAdapters: Set<string>): any[] {
  const imports = importBindings(source);
  const sqlite = [...imports.values()].some(({ module }) => module === "node:sqlite");
  const opens: ts.NewExpression[] = [];
  visitAst(source, (node) => {
    if (ts.isNewExpression(node) && importedSymbol(node.expression, imports)?.identity === "node:sqlite#DatabaseSync") {
      opens.push(node);
    }
  });
  const sqliteGoverned = sqlite && (opens.length === 0 || opens.some((n) => !readOnlySqliteOpen(n)));
  const hasCreateTable = /\bCREATE\b/iu.test(source.text);
  const findings: any[] = [];

  visitAst(source, (node) => {
    if (
      ts.isClassDeclaration(node) &&
      node.heritageClauses?.some(
        (clause) =>
          clause.token === ts.SyntaxKind.ImplementsKeyword &&
          clause.types.some((type) => /(?:^|\.)CrossProcessCachePort$/u.test(type.expression.getText(source))),
      )
    ) {
      const exported = node.name?.text ?? "default";
      const adapter = `${rel}#${exported}`;
      findings.push({ ...buildFinding(source, rel, node, "cache", adapter), adapter });
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const symbol = importedSymbol(node.expression, imports);
      if (
        symbol?.export === "writeHostEnvironmentFile" &&
        resolveLocalModule(rel, symbol.module) === hostEnvironmentIoModule
      ) {
        const purpose = node.arguments?.[0];
        findings.push({
          ...buildFinding(source, rel, node, "host-file", symbol.export),
          hostFile: purpose && ts.isStringLiteralLike(purpose) ? purpose.text : null,
        });
      }
      const api =
        symbol &&
        ["node:fs", "node:fs/promises", "fs", "fs/promises"].includes(symbol.module) &&
        fsWriteApis.has(symbol.export)
          ? symbol.export
          : ts.isNewExpression(node) && symbol?.identity === "node:sqlite#DatabaseSync" && !readOnlySqliteOpen(node)
            ? "DatabaseSync"
            : ts.isCallExpression(node) &&
                sqliteGoverned &&
                ts.isPropertyAccessExpression(node.expression) &&
                ["exec", "prepare"].includes(node.expression.name.text)
              ? `sqlite.${node.expression.name.text}`
              : undefined;
      if (api) findings.push(buildFinding(source, rel, node, "write", api));

      let adapter = symbol && cacheDriverCatalog[symbol.module]?.includes(symbol.export) ? symbol.identity : undefined;
      if (!adapter && symbol) {
        const mod = resolveLocalModule(rel, symbol.module);
        if (localAdapters.has(`${mod}#${symbol.export}`)) adapter = `${mod}#${symbol.export}`;
      }
      if (!adapter && ts.isIdentifier(node.expression) && localAdapters.has(`${rel}#${node.expression.text}`)) {
        adapter = `${rel}#${node.expression.text}`;
      }
      if (adapter) findings.push({ ...buildFinding(source, rel, node, "cache", adapter), adapter });
    }
    if (
      hasCreateTable &&
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node))
    ) {
      const sql = sqlText(node, source);
      const scanSql = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//gu, (c) => " ".repeat(c.length));
      const pattern =
        /\bCREATE\s+(?:(?:VIRTUAL|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+|\$\{[^}]+\})(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+))?)/giu;
      for (const match of scanSql.matchAll(pattern)) {
        const table = match[1]
          .replaceAll(/["`\s]/gu, "")
          .replaceAll("[", "")
          .replaceAll("]", "");
        const inline = /\/\*\s*@gate-identity\s+state-store\/([a-z][a-z0-9_.-]*)\s*\*\/\s*$/u.exec(
          sql.slice(0, match.index!),
        );
        const item = buildFinding(source, rel, node, "table", `CREATE TABLE ${table}`);
        findings.push({
          ...item,
          medium: tableMedium(rel),
          identity: inline?.[1] ?? item.identity,
          table,
          key: `${item.key}#${table}`,
        });
      }
    }
  });
  return findings;
}

function mediumMismatch(finding: any, store: any): string | undefined {
  if (finding.kind === "cache" && (store.medium.kind !== "shared-cache" || store.medium.adapter !== finding.adapter)) {
    return `cache adapter ${finding.adapter} does not match declared medium.adapter`;
  }
  if (finding.kind === "table") {
    if (store.medium.kind === finding.medium && store.medium.table === finding.table) return undefined;
    const databaseKind = finding.medium === "sqlite-table" ? "sqlite-database" : "postgres-database";
    if (
      store.medium.kind === databaseKind &&
      store.medium.module === finding.path &&
      store.medium.tables?.includes(finding.table)
    ) {
      return undefined;
    }
    return `table ${finding.table} does not match declared ${finding.medium} medium`;
  }
  if (finding.kind === "write") {
    if (store.medium.kind === "shared-cache") return "physical write cannot claim a shared-cache adapter";
    const sqliteApi = finding.api === "DatabaseSync" || finding.api.startsWith("sqlite.");
    if (sqliteApi && !["sqlite-table", "sqlite-database", "canonical-event"].includes(store.medium.kind)) {
      return `SQLite API ${finding.api} does not match declared medium ${store.medium.kind}`;
    }
    if (sqliteApi && store.medium.kind === "sqlite-database" && store.medium.module !== finding.path) {
      return `SQLite API ${finding.api} does not match declared source module`;
    }
    if (!sqliteApi && !["journal", "filesystem-store", "canonical-event"].includes(store.medium.kind)) {
      return `filesystem API ${finding.api} does not match declared medium ${store.medium.kind}`;
    }
    if (!sqliteApi && store.medium.kind === "filesystem-store" && store.medium.module !== finding.path) {
      return `filesystem API ${finding.api} does not match declared source module`;
    }
  }
  if (store.role === "operational") {
    return "host operational state requires the fixed purpose/schema/API helper; arbitrary filesystem writes are forbidden";
  }
  return undefined;
}

export function checkBypassWriteBoundaryWithContext(ctx: OntologyVerifyContext): {
  violations: string[];
  signalCount: number;
} {
  const contracts = ctx.getStateAuthoritySnapshot().stateStores;
  const stores = contracts.flatMap(({ kind, stateStores }: any) =>
    (stateStores ?? []).map((store: any) => ({ ...store, owner: kind })),
  );
  const byId = new Map<string, any>();
  const findings: any[] = [];
  const fail = (key: string, message: string) => findings.push({ key, message, allowed: false });

  for (const store of stores) {
    if (byId.has(store.id)) fail(store.id, `store id ${store.id} is declared by multiple aggregates`);
    byId.set(store.id, store);
  }
  const debt = new Map<string, any>();
  for (const entry of stateResidencyBaseline) {
    if (debt.has(entry.key)) fail(entry.key, "duplicate state residency baseline entry");
    debt.set(entry.key, entry);
  }
  const seenDebt = new Map<string, number>();
  const seenNonState = new Map<string, number>();
  const seenStores = new Set<string>();
  const seenStoreTables = new Set<string>();
  const seenPortEffects = new Set<string>();
  const portEffects = new Map<string, any>();

  for (const port of hostEnvironmentIoPorts) {
    for (const api of port.effects) {
      const key = `${port.module}#${port.scope}#${api}`;
      if (portEffects.has(key)) fail(key, "duplicate Ontology host I/O effect");
      portEffects.set(key, port);
    }
  }
  const nonStateById = new Map<string, any>();
  for (const decl of nonStateIoDeclarations) {
    if (nonStateById.has(decl.id)) fail(decl.id, "duplicate non-state I/O declaration");
    nonStateById.set(decl.id, decl);
    if (decl.category !== NON_STATE_IO_CATEGORY)
      fail(decl.id, `non-state I/O category must be ${NON_STATE_IO_CATEGORY}`);
    if (!/^packages\/[^/]+\/src\/.+\.[cm]?[jt]sx?$/u.test(String(decl.path ?? ""))) {
      fail(decl.id, "non-state I/O declaration requires an exact source path");
    }
    if (typeof decl.reason !== "string" || decl.reason.trim().length === 0) {
      fail(decl.id, "non-state I/O declaration requires a reason");
    }
  }

  const candidateFiles = ctx
    .listFiles(["packages"])
    .filter(
      (rel) =>
        /^packages\/[^/]+\/src\//u.test(rel) &&
        /\.[cm]?[jt]sx?$/u.test(rel) &&
        !/\.d\.[cm]?ts$/u.test(rel) &&
        !/(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__)(?:\/|\.)|\.(?:test|spec)\./u.test(rel),
    );
  const sources: Array<{ rel: string; text: string; digest: string }> = [];
  const remaining: Array<{ rel: string; text: string }> = [];
  for (const rel of candidateFiles) {
    const text = ctx.readText(rel);
    if (STATE_RESIDENCY_HINT_RE.test(text)) {
      sources.push({ rel, text, digest: sha256("sha256", text) });
    } else {
      remaining.push({ rel, text });
    }
  }
  const localAdapters = new Set<string>();
  const localAdapterNames = new Set<string>();
  for (const { rel, text } of sources) {
    if (!text.includes("CrossProcessCachePort")) continue;
    const source = ctx.getSourceFile(rel);
    visitAst(source, (node) => {
      if (
        ts.isClassDeclaration(node) &&
        node.name &&
        node.heritageClauses?.some(
          (clause) =>
            clause.token === ts.SyntaxKind.ImplementsKeyword &&
            clause.types.some((type) => /(?:^|\.)CrossProcessCachePort$/u.test(type.expression.getText(source))),
        )
      ) {
        localAdapters.add(`${rel}#${node.name.text}`);
        localAdapterNames.add(node.name.text);
      }
    });
  }
  if (localAdapterNames.size > 0) {
    const adapterRe = new RegExp(
      `\\b(?:${[...localAdapterNames].map((n) => n.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})\\b`,
      "u",
    );
    for (const { rel, text } of remaining) {
      if (adapterRe.test(text)) sources.push({ rel, text, digest: sha256("sha256", text) });
    }
  }

  const adapterSig = sha256("sha256", [...localAdapters].sort().join("\0"));
  const diskCache = activeSharedScanContext(ctx.rootDir)
    ? readPerFileDiskCache(ctx.rootDir, "ontology-residency-v1.json")
    : null;
  const cacheRows: Record<string, any> =
    diskCache && diskCache.__adapters === adapterSig ? diskCache : { __adapters: adapterSig };
  let cacheDirty = diskCache !== null && diskCache.__adapters !== adapterSig;

  const rawSignals: any[] = [];
  for (const { rel, digest } of sources) {
    if (diskCache) {
      const hit = cacheRows[rel];
      if (hit && hit.digest === digest && Array.isArray(hit.signals)) {
        rawSignals.push(...hit.signals);
        continue;
      }
    }
    const fileSignals = inspectSource(rel, ctx.getSourceFile(rel), localAdapters);
    rawSignals.push(...fileSignals);
    if (diskCache) {
      cacheRows[rel] = { digest, signals: fileSignals };
      cacheDirty = true;
    }
  }
  if (diskCache && cacheDirty) writePerFileDiskCache(ctx.rootDir, "ontology-residency-v1.json", cacheRows);

  for (const finding of rawSignals) {
    const owners = finding.identity ? [byId.get(finding.identity)].filter(Boolean) : [];
    const store = owners.length === 1 ? owners[0] : undefined;
    const portKey = `${finding.path}#${finding.portScope}#${finding.api}`;
    const port = portEffects.get(portKey);
    let message: string | undefined;
    let allowed = false;
    if (finding.kind === "host-file") {
      allowed =
        finding.hostFile !== null &&
        Object.hasOwn(hostEnvironmentFiles, finding.hostFile) &&
        (hostEnvironmentFiles as Record<string, any>)[finding.hostFile].owner === finding.path &&
        !finding.nonStateIdentity &&
        !finding.identity;
      message = allowed
        ? `declared host checkpoint ${finding.hostFile}`
        : "host checkpoint is not owned by this module";
    } else if (port) {
      if (
        seenPortEffects.has(portKey) ||
        finding.kind !== "write" ||
        finding.medium !== "filesystem" ||
        finding.nonStateIdentity ||
        (finding.identity ?? undefined) !== port.stateStore ||
        (port.stateStore !== undefined && (!store || mediumMismatch(finding, store) !== undefined))
      ) {
        message = "host I/O effect is duplicated or does not match its Ontology port and state ownership";
      } else {
        seenPortEffects.add(portKey);
        if (store) seenStores.add(store.id);
        allowed = true;
        message = `declared host I/O port ${port.module}#${port.scope}`;
      }
    } else if (finding.nonStateIdentity) {
      const decl = nonStateById.get(finding.nonStateIdentity);
      if (
        decl &&
        decl.category === NON_STATE_IO_CATEGORY &&
        typeof decl.reason === "string" &&
        decl.reason.trim().length > 0 &&
        decl.path === finding.path &&
        decl.api === finding.api &&
        decl.scope === finding.scope &&
        finding.medium === "filesystem" &&
        finding.kind === "write" &&
        !finding.identity
      ) {
        seenNonState.set(finding.nonStateIdentity, (seenNonState.get(finding.nonStateIdentity) ?? 0) + 1);
        allowed = true;
        message = `declared non-state environment I/O: ${decl.reason}`;
      } else {
        message = "non-state I/O marker is undeclared, misplaced, or cannot classify a persistent table/cache signal";
      }
    } else if (owners.length > 1) {
      message = `table ${finding.table} is claimed by multiple stores`;
    } else if (store) {
      message = mediumMismatch(finding, store);
      allowed = message === undefined;
      if (allowed) {
        seenStores.add(store.id);
        if (finding.kind === "table") seenStoreTables.add(`${store.id}#${finding.table}`);
      }
    } else {
      const entry = debt.get(finding.key);
      if (entry && entry.kind === finding.kind && entry.api === finding.api && entry.medium === finding.medium) {
        seenDebt.set(entry.key, (seenDebt.get(entry.key) ?? 0) + 1);
        allowed = true;
        message = "existing unowned state residency debt (remove on aggregate ownership)";
      } else if (entry) {
        message = `baseline identity ${finding.key} changed API or medium`;
      } else {
        message = finding.identity
          ? "store id does not resolve to a declared aggregate"
          : finding.kind === "cache"
            ? "unowned cross-process cache adapter"
            : finding.kind === "table"
              ? "unowned persistent table"
              : "unowned persistent write";
      }
    }
    findings.push({
      ...finding,
      owner: store?.owner,
      role: store?.role,
      allowed,
      message: message ?? `owned by ${store.owner}/${store.id}`,
    });
  }

  for (const key of portEffects.keys()) {
    if (!seenPortEffects.has(key)) fail(key, "declared Ontology host I/O effect is missing");
  }
  for (const decl of nonStateIoDeclarations) {
    const count = seenNonState.get(decl.id) ?? 0;
    if (count === 0) fail(decl.id, "non-state I/O declaration is stale and must be removed");
    else if (count !== 1) fail(decl.id, `non-state I/O declaration matched ${count} signals instead of exactly one`);
  }
  for (const entry of stateResidencyBaseline) {
    const count = seenDebt.get(entry.key) ?? 0;
    if (count === 0) fail(entry.key, "state residency baseline entry is stale and must be removed");
    else if (count !== entry.count) fail(entry.key, `baseline identity count changed from ${entry.count} to ${count}`);
  }
  for (const store of stores) {
    for (const table of store.medium.tables ?? []) {
      if (!seenStoreTables.has(`${store.id}#${table}`))
        fail(`${store.id}#${table}`, "declared database table is stale: no matching CREATE TABLE");
    }
    if (
      [
        "journal",
        "sqlite-table",
        "sqlite-database",
        "postgres-table",
        "postgres-database",
        "filesystem-store",
        "shared-cache",
      ].includes(store.medium.kind) &&
      !seenStores.has(store.id)
    ) {
      fail(store.id, "declared state store is stale: no matching write/table/cache construction");
    }
  }

  const violations = findings
    .filter((f) => !f.allowed)
    .map((f) => `${f.path ? `${f.path}:${f.line}:${f.column}` : f.key} [${f.key}]: ${f.message}`);
  return { violations, signalCount: findings.length };
}
