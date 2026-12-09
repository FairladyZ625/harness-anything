#!/usr/bin/env node
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { parseSharedSourceFile, readTextCachedSync } from "./gates/shared-scan-context.mjs";

const expectedMethods = Object.freeze([
  { method: "protocol.hello", requiresRepo: false },
  { method: "protocol.dispatchLifecycle.enable", requiresRepo: false },
  { method: "daemon.status", requiresRepo: false },
  { method: "repo.agentRuntime.quote", requiresRepo: false },
  { method: "daemon.skillEval.version.register", requiresRepo: false },
  { method: "daemon.nodeAutoClaim.configure", requiresRepo: false },
  { method: "daemon.edgeAutoUpgrade.configure", requiresRepo: false },
  { method: "daemon.skillEval.case.add", requiresRepo: false },
  { method: "daemon.skillEval.cases.list", requiresRepo: false },
  { method: "daemon.skillEval.run", requiresRepo: false },
  { method: "daemon.stop", requiresRepo: false },
  { method: "daemon.repo.bootstrap", requiresRepo: false },
  { method: "daemon.rbac.manage", requiresRepo: false },
  { method: "daemon.runtimeInstance.hostingCredential.set", requiresRepo: false },
  { method: "daemon.runtimeInstance.hostingCredential.unset", requiresRepo: false },
  { method: "daemon.repo.register", requiresRepo: false },
  { method: "daemon.repo.update", requiresRepo: false },
  { method: "daemon.repo.backup", requiresRepo: false },
  { method: "daemon.repo.restoreDrill", requiresRepo: false },
  { method: "daemon.repo.unbind", requiresRepo: false },
  { method: "daemon.repo.purge", requiresRepo: false },
  { method: "daemon.connection.register", requiresRepo: false },
  { method: "daemon.connection.update", requiresRepo: false },
  { method: "daemon.connection.unregister", requiresRepo: false },
  { method: "daemon.connection.probe", requiresRepo: false },
  { method: "repo.task.run", requiresRepo: true },
  { method: "repo.task.witness.run", requiresRepo: true },
  { method: "repo.task.read", requiresRepo: true },
  { method: "repo.trace.read", requiresRepo: true },
]);
// The fleet channel is part of the same closed RPC surface: every daemon-side
// fleet handler must be declared here with a validated params shape.
const expectedFleetMethods = Object.freeze([
  { method: "daemon.fleet.edge.backup.pull" },
  { method: "daemon.fleet.edge.backup.restore" },
  { method: "daemon.fleet.center.start" },
  { method: "daemon.fleet.center.read" },
  { method: "daemon.fleet.center.external-address.read" },
  { method: "daemon.fleet.center.external-address.set" },
  { method: "daemon.fleet.edge.sync" },
]);
const retiredAuthorities = [
  "packages/application/src/task-write-route-policy.ts",
  "packages/cli/src/cli/parsers/capabilities.ts",
  "packages/daemon/src/identity/authorization.ts",
  "packages/daemon/src/daemon-host/protocol/forced-command-root.ts",
  "packages/daemon/src/daemon-host/protocol/receipt-envelope.ts",
  "packages/daemon/src/daemon-host/transport/named-pipe.ts",
  "packages/daemon/src/daemon-host/transport/ssh-exec.ts",
  "packages/daemon/src/daemon-host/transport/ssh-forced-command.ts",
  "packages/daemon/src/daemon-host/transport/ssh-tunnel-token.ts",
];
const transportAuthorityMarker = "@daemon-transport-authority";

export function evaluateApiContractRegistry(root = process.cwd()) {
  const violations = [];
  const registryPath = "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts";
  const runtimeActionsPath = "packages/daemon/src/daemon-host/protocol/daemon-protocol-action-routes.ts";
  const serverPath = "packages/daemon/src/daemon-host/protocol/json-rpc-server.ts";
  const hostPath = "packages/daemon/src/daemon-host/daemon-host.ts";
  const authPath = "packages/daemon/src/daemon-host/transport/auth-context.ts";
  const registry = read(root, registryPath, violations),
    runtimeActions = read(root, runtimeActionsPath, violations),
    server = read(root, serverPath, violations);
  const hostGraph = collectRuntimeAuthorityGraph(root, hostPath, violations),
    hostAuthorities = hostGraph.filter(({ source }) => source.includes(transportAuthorityMarker)),
    auth = read(root, authPath, violations);
  if (registry) {
    const methods = collectMethodContracts(registry, registryPath, violations);
    if (JSON.stringify(methods) !== JSON.stringify(expectedMethods)) {
      violations.push(
        `${registryPath}: method catalog must equal ${JSON.stringify(expectedMethods)}; found ${JSON.stringify(methods)}`,
      );
    }
    const fleetMethods = collectMethodContracts(registry, registryPath, violations, "fleetProtocolMethods");
    if (JSON.stringify(fleetMethods) !== JSON.stringify(expectedFleetMethods)) {
      violations.push(
        `${registryPath}: fleet method catalog must equal ${JSON.stringify(expectedFleetMethods)}; found ${JSON.stringify(fleetMethods)}`,
      );
    }
    if (/apiRouteContracts|capabilit|notifications?|admin\.(?:people|rbac)/u.test(registry)) {
      violations.push(`${registryPath}: retired GUI/API capability authority must not feed the W3 daemon protocol`);
    }
  }
  // dec_89D06D7360CBEC09795F7B12EC/CH3: runtime steer has one contracted codec for every client.
  if (runtimeActions && registry) {
    const steer = [
      ...runtimeActions.matchAll(
        /actionRpc\(\s*"agentRuntime\.steer"\s*,\s*"repo\.agentRuntime\.steer"[\s\S]*?shape\(\{([^}]+)\}/gu,
      ),
    ];
    const duplicate = /method:\s*"repo\.agentRuntime\.steer"/u.test(registry);
    if (steer.length !== 1 || duplicate)
      violations.push(`${runtimeActionsPath}: repo.agentRuntime.steer must have exactly one registered method`);
    if (
      !steer[0] ||
      !['runtimeSessionId: "string?"', 'dispatchId: "string?"', 'prompt: "string"'].every((field) =>
        steer[0][1].includes(field),
      )
    )
      violations.push(`${runtimeActionsPath}: runtime steer contract must bind one owner target and a prompt`);
    const directory = path.dirname(registryPath);
    const shadows = readdirSync(path.join(root, directory)).filter((name) => /gui/iu.test(name));
    for (const name of shadows) violations.push(`${directory}/${name}: retired GUI protocol shadow is present`);
  }
  if (server) {
    for (const token of [
      "jsonRpcMethodContracts.some",
      'request.method === "protocol.hello"',
      "if (!handshaken)",
      'request.method === "daemon.status"',
      'request.method === "daemon.nodeAutoClaim.configure"',
      'request.method === "daemon.edgeAutoUpgrade.configure"',
      'request.method === "daemon.stop"',
      'request.method === "daemon.rbac.manage"',
      'request.method === "daemon.repo.bootstrap"',
      'case "daemon.repo.register":',
      'case "daemon.repo.backup":',
      'case "daemon.repo.restoreDrill":',
      'case "daemon.repo.unbind":',
      'case "daemon.repo.purge":',
      'case "daemon.connection.probe":',
    ]) {
      if (!server.includes(token)) violations.push(`${serverPath}: missing protocol closure token ${token}`);
    }
    if (!/options\.host\.run\(repo,\s*action[^,]*,\s*options\.authContext\)/u.test(server))
      violations.push(`${serverPath}: repo.task.run must pass transport authentication to the daemon host`);
    if (/notifications?|admin\.(?:people|rbac)|fallback|capabilit/iu.test(server))
      violations.push(`${serverPath}: retired notification/admin/capability fallback must not return`);
  }
  if (hostGraph.length > 0 && hostAuthorities.length === 0) {
    violations.push(`${hostPath} runtime graph: no module declares the ${transportAuthorityMarker} role`);
  }
  if (hostAuthorities.length > 0) {
    for (const token of [
      "new Map<string, RepoCell>()",
      "auth.nodePrincipal",
      'kind: "node"',
      "actor",
      "root",
      "canonicalRoot",
      "source",
      "workspaceId",
      "expectedRevision",
      "eventId",
      "occurredAt",
    ]) {
      if (!hostAuthorities.some(({ source }) => source.includes(token))) {
        violations.push(`${hostPath} runtime graph: missing transport-bound RepoCell authority token ${token}`);
      }
    }
    checkPrincipalBindings(hostGraph, violations);
    if (
      hostAuthorities.some(({ source }) =>
        /payload\.(?:actor|root|source|workspaceId)|HARNESS_ACTOR|local fallback/iu.test(source),
      )
    ) {
      violations.push(
        `${hostPath} runtime graph: daemon ingress must bind actor/root/source instead of trusting payload or fallback identity`,
      );
    }
  }
  if (auth) {
    for (const token of ['DaemonTransportKind = "unix-socket"', "unixSocketOwnerBoundary", "nodePrincipal", "nodeId"]) {
      if (!auth.includes(token)) violations.push(`${authPath}: missing authenticated transport binding ${token}`);
    }
  }
  for (const retired of retiredAuthorities)
    if (existsSync(path.join(root, retired)))
      violations.push(`${retired}: W3-retired API/capability authority must not exist`);
  return violations;
}

// Inspect executable syntax in the connected runtime graph, never comments or string tokens.
// This locks the authentication wiring, not the retired roster provider's constructor name.
function checkPrincipalBindings(graph, violations) {
  const printer = ts.createPrinter({ removeComments: true });
  const modules = graph.map(({ path: filePath, source }) =>
    parseSharedSourceFile(filePath, source, scriptKind(filePath)),
  );
  const syntax = (node, file) => printer.printNode(ts.EmitHint.Unspecified, node, file).replace(/\s+/gu, "");
  const nodes = (parent, predicate) => {
    const found = [];
    const visit = (node) => {
      if (predicate(node)) found.push(node);
      ts.forEachChild(node, visit);
    };
    visit(parent);
    return found;
  };
  const requireSyntax = (label, scopeName, predicate, expected, select = (node) => node) => {
    const present = modules.some((file) => {
      const scopes = scopeName
        ? nodes(file, (node) => ts.isFunctionDeclaration(node) && node.name?.text === scopeName)
        : [file];
      return scopes.some((scope) => nodes(scope, predicate).some((node) => syntax(select(node), file) === expected));
    });
    if (!present) violations.push(`daemon runtime graph: missing authenticated principal wiring ${label}`);
  };
  const call = ts.isCallExpression;
  const property = ts.isPropertyAssignment;
  const rejectingGuard = (node) => ts.isIfStatement(node) && nodes(node.thenStatement, ts.isThrowStatement).length > 0;
  const condition = (node) => node.expression;
  requireSyntax("repository binding import", null, ts.isImportSpecifier, "bindingasderiveBinding");
  requireSyntax(
    "OIDC verification before repository binding",
    null,
    call,
    "deriveBinding(rootDir,{...(awaitoidc.bind(auth,rootDir)),[AUTHORITY_CENTER_CALLBACK_FIELD]:authorizationCenter},executor)",
  );
  requireSyntax(
    "assignment dispatch",
    "binding",
    ts.isIfStatement,
    'if(auth.transportKind==="fleet-tls")returnnodeUserBinding(auth);',
  );
  requireSyntax(
    "local principal authentication and expiry",
    "localDefaultBinding",
    rejectingGuard,
    "!auth.oidcPrincipal||auth.oidcPrincipal.expiresAt<=Date.now()",
    condition,
  );
  requireSyntax(
    "local server-derived person",
    "localDefaultBinding",
    property,
    "actor:{principal:{personId:auth.oidcPrincipal.personId},executor}",
  );
  requireSyntax(
    "local Keycloak session",
    "localDefaultBinding",
    (node) => call(node) && node.arguments.length === 2 && node.arguments[1].getText() === "auth",
    "withSessionEnvironment",
    (node) => node.expression,
  );
  requireSyntax(
    "session credential forwarding",
    "withSessionEnvironment",
    property,
    "accessToken:auth.oidcPrincipal.accessToken",
  );
  // dec_E610E1D99A39003886D1B5EE7C CH1: device admission and request identity are separate.
  requireSyntax(
    "registered node and active user session",
    "nodeUserBinding",
    rejectingGuard,
    "!node?.nodeId||!principal||principal.expiresAt<=Date.now()",
    condition,
  );
  requireSyntax("authenticated node source", "nodeUserBinding", ts.isVariableDeclaration, "node=auth.nodePrincipal");
  requireSyntax(
    "verified request user source",
    "nodeUserBinding",
    ts.isVariableDeclaration,
    "principal=auth.oidcPrincipal",
  );
  requireSyntax(
    "node request person",
    "nodeUserBinding",
    property,
    "actor:{principal:{personId:principal.personId},executor:null}",
  );
  requireSyntax("node provenance", "nodeUserBinding", property, 'source:{kind:"node",nodeId:node.nodeId}');
  requireSyntax(
    "node Keycloak session",
    "nodeUserBinding",
    (node) => call(node) && node.arguments.length === 2 && node.arguments[1].getText() === "auth",
    "withSessionEnvironment",
    (node) => node.expression,
  );
  requireSyntax("verified client forwarding", "withSessionEnvironment", property, "azp:auth.oidcPrincipal.azp");
  requireSyntax("verified scope forwarding", "withSessionEnvironment", property, "scopes:auth.oidcPrincipal.scopes");
  requireSyntax("center node registry connection", null, call, "identityNodeRegistry(context.authorizationCenter)");
  requireSyntax(
    "center node credential validation",
    "identityNodeRegistry",
    call,
    "(awaitopen()).adapter.authenticateNode(nodeId,credential)",
  );
  requireSyntax("center owner lookup", "identityNodeRegistry", call, "adapter.readNode(token,nodeId)");
  const closedLocalIngress = modules.some((file) =>
    nodes(file, (node) => ts.isFunctionDeclaration(node) && node.name?.text === "binding").some((binding) => {
      const last = binding.body?.statements.at(-1);
      return (
        last &&
        ts.isReturnStatement(last) &&
        last.expression &&
        syntax(last.expression, file) === "localDefaultBinding(auth,executor)"
      );
    }),
  );
  if (!closedLocalIngress)
    violations.push("daemon runtime graph: repository local ingress must end at authenticated local binding");
}

function collectRuntimeAuthorityGraph(root, entryPath, violations) {
  const authorityRoot = path.join(root, "packages/daemon/src"),
    pending = [entryPath],
    visited = new Set(),
    modules = [];
  while (pending.length > 0) {
    const relativePath = pending.pop();
    if (visited.has(relativePath)) continue;
    visited.add(relativePath);
    const source = read(root, relativePath, violations);
    if (!source) continue;
    modules.push({ path: relativePath, source });
    const file = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, scriptKind(relativePath));
    for (const statement of file.statements) {
      const specifier = runtimeModuleSpecifier(statement);
      if (!specifier) continue;
      const resolved = resolveRuntimeModule(root, authorityRoot, relativePath, specifier);
      if (resolved === undefined) continue;
      if (resolved) pending.push(resolved);
      else violations.push(`${relativePath}: cannot resolve runtime authority dependency ${specifier}`);
    }
  }
  return modules;
}

function runtimeModuleSpecifier(statement) {
  if (ts.isImportDeclaration(statement)) {
    if (statement.importClause?.isTypeOnly) return null;
    if (
      statement.importClause?.namedBindings &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      !statement.importClause.name &&
      statement.importClause.namedBindings.elements.every((element) => element.isTypeOnly)
    )
      return null;
    return ts.isStringLiteralLike(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
  }
  if (ts.isExportDeclaration(statement)) {
    if (statement.isTypeOnly) return null;
    if (
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause) &&
      statement.exportClause.elements.every((element) => element.isTypeOnly)
    )
      return null;
    return statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)
      ? statement.moduleSpecifier.text
      : null;
  }
  return null;
}

function resolveRuntimeModule(root, authorityRoot, importerPath, specifier) {
  const importer = path.join(root, importerPath),
    requested = specifier.startsWith(".")
      ? path.resolve(path.dirname(importer), specifier)
      : resolveAuthorityPackageImport(authorityRoot, specifier);
  if (requested === undefined) return undefined;
  if (requested !== authorityRoot && !requested.startsWith(`${authorityRoot}${path.sep}`)) return undefined;
  const extension = path.extname(requested),
    candidates = extension
      ? [
          requested,
          ...([".js", ".jsx", ".mjs", ".cjs"].includes(extension)
            ? [requested.slice(0, -extension.length) + ".ts", requested.slice(0, -extension.length) + ".tsx"]
            : []),
        ]
      : [
          requested,
          ...[".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"].map((candidate) => requested + candidate),
          ...[".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"].map((candidate) =>
            path.join(requested, `index${candidate}`),
          ),
        ];
  const resolved = candidates.find((candidate) => existsSync(candidate));
  return resolved ? path.relative(root, resolved).split(path.sep).join("/") : null;
}

function resolveAuthorityPackageImport(authorityRoot, specifier) {
  const packageRoot = path.dirname(authorityRoot),
    match = /^(@[^/]+\/[^/]+|[^/]+)(?:\/(.+))?$/u.exec(specifier);
  if (!match) return undefined;
  const manifestPath = path.join(packageRoot, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  const manifest = JSON.parse(readTextCachedSync(manifestPath));
  if (manifest.name !== match[1]) return undefined;
  const exportKey = match[2] ? `./${match[2]}` : ".";
  const target = exportTarget(manifest.exports?.[exportKey]);
  return target?.startsWith("./") ? path.resolve(packageRoot, target) : undefined;
}

function exportTarget(entry) {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  for (const condition of ["default", "import", "node"]) {
    const target = exportTarget(entry[condition]);
    if (target !== undefined) return target;
  }
  return undefined;
}

function scriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function collectMethodContracts(source, relativePath, violations, variableName = "daemonProtocolMethods") {
  const file = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let initializer;
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === variableName)
        initializer = declaration.initializer;
    }
  }
  if (
    initializer &&
    ts.isCallExpression(initializer) &&
    ts.isPropertyAccessExpression(initializer.expression) &&
    initializer.expression.expression.getText(file) === "Object" &&
    initializer.expression.name.text === "freeze"
  )
    initializer = initializer.arguments[0];
  if (initializer && (ts.isAsExpression(initializer) || ts.isSatisfiesExpression(initializer)))
    initializer = initializer.expression;
  if (!initializer || !ts.isArrayLiteralExpression(initializer)) {
    violations.push(`${relativePath}: ${variableName} must be one frozen contract array literal`);
    return [];
  }
  return initializer.elements.flatMap((element) => {
    if (!ts.isObjectLiteralExpression(element)) {
      violations.push(`${relativePath}: method entries must be object literals`);
      return [];
    }
    if (
      variableName === "fleetProtocolMethods" &&
      !element.properties.some(
        (property) =>
          ts.isPropertyAssignment(property) && property.name.getText(file).replace(/["']/gu, "") === "params",
      )
    ) {
      violations.push(`${relativePath}: fleet method entries must declare a validated params shape`);
      return [];
    }
    const values = Object.fromEntries(
      element.properties.flatMap((property) => {
        if (!ts.isPropertyAssignment(property)) return [];
        const name = property.name.getText(file).replace(/["']/gu, "");
        if (ts.isStringLiteral(property.initializer)) return [[name, property.initializer.text]];
        if (property.initializer.kind === ts.SyntaxKind.TrueKeyword) return [[name, true]];
        if (property.initializer.kind === ts.SyntaxKind.FalseKeyword) return [[name, false]];
        return [];
      }),
    );
    return variableName === "fleetProtocolMethods"
      ? [{ method: values.method }]
      : [{ method: values.method, requiresRepo: values.requiresRepo }];
  });
}

function read(root, relativePath, violations) {
  const absolute = path.join(root, relativePath);
  if (!existsSync(absolute)) {
    violations.push(`${relativePath}: required W3 protocol authority is missing`);
    return "";
  }
  return readTextCachedSync(absolute);
}

export const actionExecutionProjectionPath = "packages/kernel/src/domain/action-execution-class.generated.ts";

export function renderActionExecutionProjection(declarations, artifactKinds) {
  const classes = new Map(declarations.map(({ kind, executionClass }) => [kind, executionClass]));
  for (const kind of artifactKinds) classes.set(kind, "repo-write");
  return [
    "// Generated from Kernel ActionDeclaration by renderActionExecutionProjection.",
    'import type { ActionExecutionClass } from "./action-declaration.ts";',
    "",
    "export const actionExecutionClasses: Readonly<Record<string, ActionExecutionClass>> = Object.freeze(",
    "  Object.fromEntries<ActionExecutionClass>([",
    ...[...classes.keys()].sort().map((kind) => `    [${JSON.stringify(kind)}, ${JSON.stringify(classes.get(kind))}],`),
    "  ]),",
    ");",
    "",
  ].join("\n");
}

export function actionExecutionProjectionDrift(content, declarations, artifactKinds) {
  return content === renderActionExecutionProjection(declarations, artifactKinds)
    ? []
    : [`${actionExecutionProjectionPath}: generated execution classes differ from Kernel ActionDeclaration`];
}

export async function main() {
  const violations = evaluateApiContractRegistry();
  // dec_89D06D7360CBEC09795F7B12EC/CH3. The thin CLI imports this checked projection without loading the action domain.
  const { actionDeclarations, artifactActionIngressKinds } = await import(
    "../packages/kernel/src/domain/action-declaration.ts"
  );
  const projection = read(process.cwd(), actionExecutionProjectionPath, violations);
  violations.push(...actionExecutionProjectionDrift(projection, actionDeclarations, artifactActionIngressKinds));
  if (violations.length > 0) {
    console.error("API contract registry check failed:");
    for (const violation of violations) console.error(`- ${violation}`);
    return 1;
  }
  console.log(
    "API contract registry check passed: the exact W3 daemon RPC catalog is transport-bound and capability-fallback free.",
  );
  return 0;
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main();
