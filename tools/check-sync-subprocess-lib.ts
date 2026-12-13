import path from "node:path";
import ts from "typescript";
import { syncSubprocessBaseline } from "./gate-allowlists/sync-subprocess-baseline.mjs";
import { readSourceIdentity } from "./gate-allowlists/source-identity.mjs";
import type { OntologyVerifyContext } from "./ontology/context.ts";

export { syncSubprocessBaseline };

const GATE_ID = "check-sync-subprocess";
const SOURCE_ROOTS = ["packages/daemon/src", "packages/kernel/src", "packages/storage/src"];
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const CHILD_PROCESS_MODULE = "node:child_process";
const SYNC_APIS = new Set(["execFileSync", "execSync", "spawnSync"]);
const SITE_KINDS = new Set(["call", "export", "import", "reference"]);

function moduleName(node: ts.Expression | undefined): string | null {
  return node && ts.isStringLiteralLike(node) ? node.text : null;
}

function isChildProcessModuleExpression(node: ts.Expression | undefined): boolean {
  if (node && ts.isAwaitExpression(node)) return isChildProcessModuleExpression(node.expression);
  return Boolean(
    node &&
      ts.isCallExpression(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === "require") ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword) &&
      node.arguments.length === 1 &&
      moduleName(node.arguments[0]) === CHILD_PROCESS_MODULE,
  );
}

function isNamedBindingDeclaration(node: ts.Identifier): boolean {
  return (
    (ts.isImportSpecifier(node.parent) && node.parent.name === node) ||
    (ts.isBindingElement(node.parent) && node.parent.name === node)
  );
}

function isDirectCallTarget(node: ts.Node): boolean {
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

function bindingPropertyName(element: ts.BindingElement): string | null {
  if (element.propertyName && (ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName))) {
    return element.propertyName.text;
  }
  return ts.isIdentifier(element.name) ? element.name.text : null;
}

function stableName(name: ts.Node | undefined, source: ts.SourceFile): string {
  if (!name) return "";
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  return name.getText(source).replace(/[^A-Za-z0-9_.-]+/gu, "-");
}

function semanticScope(node: ts.Node, source: ts.SourceFile): string {
  const segments: string[] = [];
  for (let current: ts.Node | undefined = node.parent; current && !ts.isSourceFile(current); current = current.parent) {
    if (
      ts.isVariableDeclaration(current) ||
      ts.isFunctionDeclaration(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isClassDeclaration(current) ||
      ts.isPropertyAssignment(current) ||
      ts.isPropertyDeclaration(current)
    ) {
      const name = stableName(current.name, source);
      if (name) segments.unshift(name);
    }
  }
  return segments.join(".") || "<module>";
}

export function scanSyncSubprocessWithContext(ctx: OntologyVerifyContext) {
  const { program, checker } = ctx.getProgram();
  const files = ctx.listFiles(SOURCE_ROOTS).filter((file) => SOURCE_FILE.test(file) && !file.endsWith(".d.ts"));
  const sites: any[] = [];

  for (const relativePath of files) {
    if (!ctx.readText(relativePath).includes("child_process")) continue;
    const absPath = path.resolve(ctx.rootDir, relativePath);
    const source = program.getSourceFile(absPath) ?? ctx.getSourceFile(relativePath);
    const namedBindings = new Map<ts.Symbol, string>();
    const namespaceBindings = new Set<ts.Symbol>();
    const fileSites: any[] = [];

    const add = (node: ts.Node, kind: string, api: string) => {
      const point = source.getLineAndCharacterOfPosition(node.getStart(source));
      const content = node.getText(source).replaceAll("\r\n", "\n");
      const identity = readSourceIdentity(node, source, GATE_ID);
      fileSites.push({
        path: relativePath,
        line: point.line + 1,
        column: point.character + 1,
        kind,
        api,
        scope: semanticScope(node, source),
        identity,
        content,
      });
    };

    const registerNamed = (name: ts.Node, api: string) => {
      const sym = checker.getSymbolAtLocation(name);
      if (sym) namedBindings.set(sym, api);
    };
    const registerNamespace = (name: ts.Node) => {
      const sym = checker.getSymbolAtLocation(name);
      if (sym) namespaceBindings.add(sym);
    };

    const resolvedSyncApi = (expression: ts.Expression): string | null => {
      if (ts.isIdentifier(expression)) {
        const sym = checker.getSymbolAtLocation(expression);
        return sym ? (namedBindings.get(sym) ?? null) : null;
      }
      if (
        ts.isPropertyAccessExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        SYNC_APIS.has(expression.name.text)
      ) {
        const sym = checker.getSymbolAtLocation(expression.expression);
        if (sym && namespaceBindings.has(sym)) return expression.name.text;
      }
      if (
        ts.isPropertyAccessExpression(expression) &&
        isChildProcessModuleExpression(expression.expression) &&
        SYNC_APIS.has(expression.name.text)
      ) {
        return expression.name.text;
      }
      if (
        ts.isElementAccessExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        expression.argumentExpression &&
        ts.isStringLiteralLike(expression.argumentExpression) &&
        SYNC_APIS.has(expression.argumentExpression.text)
      ) {
        const sym = checker.getSymbolAtLocation(expression.expression);
        if (sym && namespaceBindings.has(sym)) return expression.argumentExpression.text;
      }
      if (
        ts.isElementAccessExpression(expression) &&
        isChildProcessModuleExpression(expression.expression) &&
        expression.argumentExpression &&
        ts.isStringLiteralLike(expression.argumentExpression) &&
        SYNC_APIS.has(expression.argumentExpression.text)
      ) {
        return expression.argumentExpression.text;
      }
      return null;
    };

    const registerBindings = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && moduleName(node.moduleSpecifier) === CHILD_PROCESS_MODULE) {
        const clause = node.importClause;
        if (clause?.name) registerNamespace(clause.name);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          registerNamespace(clause.namedBindings.name);
        } else if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const specifier of clause.namedBindings.elements) {
            if (clause.isTypeOnly || specifier.isTypeOnly) continue;
            const imported = (specifier.propertyName ?? specifier.name).text;
            if (!SYNC_APIS.has(imported)) continue;
            registerNamed(specifier.name, imported);
            add(specifier, "import", imported);
          }
        }
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        moduleName(node.moduleReference.expression) === CHILD_PROCESS_MODULE
      ) {
        registerNamespace(node.name);
      } else if (ts.isVariableDeclaration(node) && isChildProcessModuleExpression(node.initializer)) {
        if (ts.isIdentifier(node.name)) {
          registerNamespace(node.name);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const element of node.name.elements) {
            if (!ts.isIdentifier(element.name)) continue;
            const imported = bindingPropertyName(element);
            if (!imported || !SYNC_APIS.has(imported)) continue;
            registerNamed(element.name, imported);
            add(element, "import", imported);
          }
        }
      } else if (
        ts.isExportDeclaration(node) &&
        moduleName(node.moduleSpecifier) === CHILD_PROCESS_MODULE &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause)
      ) {
        for (const specifier of node.exportClause.elements) {
          if (node.isTypeOnly || specifier.isTypeOnly) continue;
          const imported = (specifier.propertyName ?? specifier.name).text;
          if (SYNC_APIS.has(imported)) add(specifier, "export", imported);
        }
      }
      ts.forEachChild(node, registerBindings);
    };
    registerBindings(source);

    const visitCalls = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const api = resolvedSyncApi(node.expression);
        if (api) add(node, "call", api);
      }
      ts.forEachChild(node, visitCalls);
    };
    visitCalls(source);

    const visitReferences = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const sym = checker.getSymbolAtLocation(node);
        const api = sym ? namedBindings.get(sym) : undefined;
        if (api && !isNamedBindingDeclaration(node) && !isDirectCallTarget(node)) add(node, "reference", api);
      } else if (
        (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        !isDirectCallTarget(node)
      ) {
        const api = resolvedSyncApi(node);
        if (api) add(node, "reference", api);
      }
      ts.forEachChild(node, visitReferences);
    };
    visitReferences(source);

    for (const site of fileSites.sort((a, b) => a.line - b.line || a.column - b.column)) {
      sites.push({ ...site, key: site.identity ?? `${site.path}:${site.line}:${site.column}` });
    }
  }
  return sites.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
}

export function checkSyncSubprocess(ctx: OntologyVerifyContext, baseline = syncSubprocessBaseline) {
  const sites = scanSyncSubprocessWithContext(ctx);
  const findings: string[] = [];
  const baselineByKey = new Map<string, any>();
  for (const entry of baseline) {
    if (!entry || typeof entry.key !== "string" || !SYNC_APIS.has(entry.api) || !SITE_KINDS.has(entry.kind)) {
      findings.push(`invalid baseline entry ${JSON.stringify(entry)}`);
      continue;
    }
    if (baselineByKey.has(entry.key)) findings.push(`duplicate baseline key ${entry.key}`);
    baselineByKey.set(entry.key, entry);
  }
  const siteByKey = new Map<string, any>();
  for (const site of sites) {
    if (site.identity !== null && siteByKey.has(site.key)) findings.push(`${site.key}: duplicate source identity`);
    siteByKey.set(site.key, site);
  }
  for (const site of sites) {
    const entry = baselineByKey.get(site.key);
    if (entry && (entry.api !== site.api || entry.kind !== site.kind)) {
      findings.push(`${site.key}: baseline freezes ${entry.kind}/${entry.api}, site is ${site.kind}/${site.api}`);
    } else if (!entry) {
      findings.push(`${site.key}: new synchronous subprocess ${site.kind} (${site.api})`);
    }
  }
  for (const entry of baseline) {
    if (typeof entry?.key === "string" && !sites.some((site) => site.identity === entry.key)) {
      findings.push(`${entry.key}: stale baseline entry; remove it rather than transferring the exemption`);
    }
  }
  return { findings, sitesCount: sites.length };
}
