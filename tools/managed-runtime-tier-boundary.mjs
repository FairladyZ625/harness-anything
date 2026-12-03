import { existsSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// Every managed runtime (PostgreSQL, Keycloak, Java) is downloaded by ManagedRbacService#installArtifact
// through its `fetch` port, which defaults to the global network fetch. The fast-contract and
// crlf-checkout CI lanes restore no managed-runtime cache (HARNESS_MANAGED_POSTGRES_CACHE_DIR,
// HARNESS_MANAGED_KEYCLOAK_CACHE_DIR), so a fast or contract test that reaches such a download
// cold-fetches the runtime from upstream on every run and fails on HTTP 429. Only integration lanes
// mount the cache.
const constructionPattern = /\bnew ManagedRbacService\(|\bcreateIdentityManagement\(/u;
const installPattern = /\.ensurePostgresBinaries\(|\bmode:\s*["']managed["']/u;
const installOperations = new Set(["bootstrap", "upgrade"]);
const cachelessTiers = Object.freeze(["fast", "contract"]);
const globalObjects = new Set(["globalThis", "global", "window", "self"]);

/**
 * Returns the 1-based line of a managed identity service built with the network fetch when the same
 * file also installs a managed runtime (`ensurePostgresBinaries()`, or `run({ mode: "managed" })`
 * bootstrap/upgrade); otherwise null. Ports passed as an identifier are followed to their local
 * initializer, and a ports parameter of a local helper to the arguments of its in-file call sites; ports
 * or a `fetch` port that cannot be followed to a stub count as the network fetch (fail closed). Only an
 * injected function (local function, import, parameter, arrow, or call result) replaces it.
 */
export function managedRuntimeDownloadSite(file, source) {
  if (!constructionPattern.test(source) || !installPattern.test(source)) return null;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const constructions = [];
  const scope = { bindings: new Map(), calls: new Map() };
  let installs = false;
  const visit = (node) => {
    const bound = bindingName(node);
    if (bound !== undefined) scope.bindings.set(bound, node);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const calls = scope.calls.get(node.expression.text) ?? [];
      scope.calls.set(node.expression.text, [...calls, node]);
    }
    const ports = constructionPorts(node);
    if (ports !== undefined) constructions.push({ node, ports });
    if (managedInstallCall(node)) installs = true;
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!installs) return null;
  const network = constructions.find(({ ports }) => usesNetworkFetch(ports, scope, new Set()));
  return network === undefined ? null : sourceFile.getLineAndCharacterOfPosition(network.node.getStart()).line + 1;
}

/**
 * Lists fast/contract tests whose relative import closure (the test included) reaches a managed
 * runtime download site. Test-side helpers are never exported by a workspace package, so only
 * relative specifiers can reach them; following relative imports is therefore complete for them.
 */
export function findManagedRuntimeTierViolations({
  repoRoot,
  manifest,
  readSource,
  fileExists = (file) => {
    const absolute = path.join(repoRoot, file);
    return existsSync(absolute) && statSync(absolute).isFile();
  },
}) {
  const sources = new Map();
  const sourceOf = (file) => {
    if (!sources.has(file)) sources.set(file, readSource(file));
    return sources.get(file);
  };
  const sites = new Map();
  const siteOf = (file) => {
    if (!sites.has(file)) sites.set(file, managedRuntimeDownloadSite(file, sourceOf(file)));
    return sites.get(file);
  };
  const importsByFile = new Map();
  const importsOf = (file) => {
    if (!importsByFile.has(file)) importsByFile.set(file, relativeImports(file, sourceOf(file), fileExists));
    return importsByFile.get(file);
  };
  const violations = [];
  for (const tier of cachelessTiers) {
    for (const test of manifest[tier] ?? []) {
      const chain = findChain(test, siteOf, importsOf);
      if (chain !== null) violations.push({ file: test, tier, chain, line: siteOf(chain.at(-1)) });
    }
  }
  return violations;
}

export function formatManagedRuntimeTierViolation({ tier, chain, line }) {
  return (
    `${tier} test reaches a managed runtime download (PostgreSQL/Keycloak/Java): ${chain.join(" -> ")}:${line} ` +
    "builds a managed identity service with the network fetch and installs a runtime. fast-contract and " +
    "crlf-checkout restore no managed runtime cache; inject a fake `fetch`, or rename the file to " +
    "*.integration.test.* and mark it `// harness-test-tier: integration`."
  );
}

function constructionPorts(node) {
  const isNew = ts.isNewExpression(node);
  if (!isNew && !ts.isCallExpression(node)) return undefined;
  const callee = node.expression,
    name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
  if (isNew ? name !== "ManagedRbacService" : name !== "createIdentityManagement") return undefined;
  return node.arguments?.[isNew ? 2 : 1] ?? null;
}

function bindingName(node) {
  if (
    (ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isBindingElement(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isImportSpecifier(node) ||
      ts.isImportClause(node) ||
      ts.isNamespaceImport(node)) &&
    node.name !== undefined &&
    ts.isIdentifier(node.name)
  )
    return node.name.text;
  return undefined;
}

// Follows identifiers to their local `const`/`let` initializer. Returns the expression, the declaring
// node for a function/import/parameter binding, or undefined when the identifier has no binding here.
function followBinding(expression, { bindings }, seen) {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current))
    current = current.expression;
  if (!ts.isIdentifier(current)) return current;
  const binding = bindings.get(current.text);
  if (binding === undefined || seen.has(binding)) return undefined;
  seen.add(binding);
  if (ts.isVariableDeclaration(binding))
    return binding.initializer === undefined ? undefined : followBinding(binding.initializer, { bindings }, seen);
  return binding;
}

function usesNetworkFetch(ports, scope, seen) {
  if (ports === null) return true;
  const literal = followBinding(ports, scope, seen);
  if (literal !== undefined && ts.isParameter(literal)) return parameterUsesNetworkFetch(literal, scope, seen);
  if (literal === undefined || !ts.isObjectLiteralExpression(literal)) return true;
  // ManagedRbacService defaults an absent fetch port to globalThis.fetch; later properties win.
  let network = true;
  for (const property of literal.properties) {
    if (ts.isSpreadAssignment(property)) network = usesNetworkFetch(property.expression, scope, seen);
    else if (property.name !== undefined && propertyName(property.name) === "fetch")
      network = ts.isMethodDeclaration(property)
        ? false
        : networkFetchValue(
            ts.isShorthandPropertyAssignment(property) ? property.name : property.initializer,
            scope,
            seen,
          );
  }
  return network;
}

// A helper's ports parameter is as safe as every in-file call site's argument; a helper with no
// local call site (exported, or passed around) cannot be resolved and fails closed.
function parameterUsesNetworkFetch(parameter, scope, seen) {
  const owner = parameter.parent;
  const name = ts.isFunctionDeclaration(owner)
    ? owner.name?.text
    : ts.isVariableDeclaration(owner.parent) && ts.isIdentifier(owner.parent.name)
      ? owner.parent.name.text
      : undefined;
  const calls = name === undefined ? [] : (scope.calls.get(name) ?? []);
  const index = owner.parameters.indexOf(parameter);
  return (
    calls.length === 0 || calls.some((call) => usesNetworkFetch(call.arguments[index] ?? null, scope, new Set(seen)))
  );
}

function networkFetchValue(value, scope, seen) {
  if (value === undefined) return true;
  const target = followBinding(value, scope, seen);
  if (target === undefined || ts.isVoidExpression(target)) return true;
  if (ts.isPropertyAccessExpression(target))
    return (
      target.name.text === "fetch" && ts.isIdentifier(target.expression) && globalObjects.has(target.expression.text)
    );
  return ts.isIdentifier(target) || target.kind === ts.SyntaxKind.UndefinedKeyword;
}

function managedInstallCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  const method = node.expression.name.text;
  const request = node.arguments[0];
  if (method !== "run" || request === undefined || !ts.isObjectLiteralExpression(request))
    return method === "ensurePostgresBinaries";
  const literal = (key) => {
    const property = request.properties.find(
      (candidate) => ts.isPropertyAssignment(candidate) && propertyName(candidate.name) === key,
    );
    if (property === undefined) return undefined;
    return ts.isStringLiteralLike(property.initializer) ? property.initializer.text : null;
  };
  const operation = literal("operation");
  return literal("mode") === "managed" && (operation === undefined || installOperations.has(operation));
}

function propertyName(name) {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

function findChain(start, siteOf, importsOf) {
  const parent = new Map([[start, null]]);
  const queue = [start];
  for (let index = 0; index < queue.length; index += 1) {
    const file = queue[index];
    if (siteOf(file) !== null) {
      const chain = [];
      for (let node = file; node !== null; node = parent.get(node)) chain.unshift(node);
      return chain;
    }
    for (const target of importsOf(file)) {
      if (parent.has(target)) continue;
      parent.set(target, file);
      queue.push(target);
    }
  }
  return null;
}

function relativeImports(importer, source, fileExists) {
  const targets = [];
  for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
    if (!fileName.startsWith("./") && !fileName.startsWith("../")) continue;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(importer), fileName));
    if (base.startsWith("..")) continue;
    const candidates = [base];
    if (base.endsWith(".js")) candidates.push(`${base.slice(0, -3)}.ts`);
    const target = candidates.find(fileExists);
    if (target !== undefined) targets.push(target);
  }
  return targets;
}
