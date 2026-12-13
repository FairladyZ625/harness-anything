import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { OntologyVerifyContext } from "./context.ts";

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
const actionExecutionProjectionPath = "packages/kernel/src/domain/action-execution-class.generated.ts";

function readOrRecord(ctx: OntologyVerifyContext, rel: string, violations: string[]): string {
  if (!existsSync(path.join(ctx.rootDir, rel))) {
    violations.push(`${rel}: required W3 protocol authority is missing`);
    return "";
  }
  return ctx.readText(rel);
}

function exportTarget(entry: any): string | undefined {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  for (const condition of ["default", "import", "node"]) {
    const t = exportTarget(entry[condition]);
    if (t !== undefined) return t;
  }
  return undefined;
}

const authorityPkgCache = new Map<string, any>();

function resolveAuthorityPackageImport(
  ctx: OntologyVerifyContext,
  authorityRoot: string,
  specifier: string,
): string | undefined {
  const packageRoot = path.dirname(authorityRoot);
  const match = /^(@[^/]+\/[^/]+|[^/]+)(?:\/(.+))?$/u.exec(specifier);
  if (!match) return undefined;
  const manifestPath = path.join(packageRoot, "package.json");
  let manifest = authorityPkgCache.get(manifestPath);
  if (manifest === undefined) {
    if (!existsSync(manifestPath)) {
      authorityPkgCache.set(manifestPath, null);
      return undefined;
    }
    manifest = JSON.parse(ctx.readText(manifestPath));
    authorityPkgCache.set(manifestPath, manifest);
  }
  if (!manifest || manifest.name !== match[1]) return undefined;
  const exportKey = match[2] ? `./${match[2]}` : ".";
  const target = exportTarget(manifest.exports?.[exportKey]);
  return target?.startsWith("./") ? path.resolve(packageRoot, target) : undefined;
}

function resolveRuntimeModule(
  ctx: OntologyVerifyContext,
  authorityRoot: string,
  importerPath: string,
  specifier: string,
): string | null | undefined {
  const importer = path.join(ctx.rootDir, importerPath);
  const requested = specifier.startsWith(".")
    ? path.resolve(path.dirname(importer), specifier)
    : resolveAuthorityPackageImport(ctx, authorityRoot, specifier);
  if (requested === undefined) return undefined;
  if (requested !== authorityRoot && !requested.startsWith(`${authorityRoot}${path.sep}`)) return undefined;
  const ext = path.extname(requested);
  const candidates = ext
    ? [
        requested,
        ...([".js", ".jsx", ".mjs", ".cjs"].includes(ext)
          ? [requested.slice(0, -ext.length) + ".ts", requested.slice(0, -ext.length) + ".tsx"]
          : []),
      ]
    : [
        requested,
        ...[".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"].map((c) => requested + c),
        ...[".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"].map((c) => path.join(requested, `index${c}`)),
      ];
  const resolved = candidates.find((c) => existsSync(c));
  return resolved ? path.relative(ctx.rootDir, resolved).split(path.sep).join("/") : null;
}

function runtimeModuleSpecifier(statement: ts.Statement): string | null {
  if (ts.isImportDeclaration(statement)) {
    if (statement.importClause?.isTypeOnly) return null;
    if (
      statement.importClause?.namedBindings &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      !statement.importClause.name &&
      statement.importClause.namedBindings.elements.every((el) => el.isTypeOnly)
    ) {
      return null;
    }
    return ts.isStringLiteralLike(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
  }
  if (ts.isExportDeclaration(statement)) {
    if (statement.isTypeOnly) return null;
    if (
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause) &&
      statement.exportClause.elements.every((el) => el.isTypeOnly)
    ) {
      return null;
    }
    return statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)
      ? statement.moduleSpecifier.text
      : null;
  }
  return null;
}

function collectRuntimeAuthorityGraph(ctx: OntologyVerifyContext, entryPath: string, violations: string[]) {
  const authorityRoot = path.join(ctx.rootDir, "packages/daemon/src");
  const pending = [entryPath];
  const visited = new Set<string>();
  const modules: Array<{ path: string; source: string; sf: ts.SourceFile }> = [];
  while (pending.length > 0) {
    const relativePath = pending.pop()!;
    if (visited.has(relativePath)) continue;
    visited.add(relativePath);
    const source = readOrRecord(ctx, relativePath, violations);
    if (!source) continue;
    const sf = ctx.getSourceFile(relativePath);
    modules.push({ path: relativePath, source, sf });
    for (const statement of sf.statements) {
      const specifier = runtimeModuleSpecifier(statement);
      if (!specifier) continue;
      const resolved = resolveRuntimeModule(ctx, authorityRoot, relativePath, specifier);
      if (resolved === undefined) continue;
      if (resolved) pending.push(resolved);
      else violations.push(`${relativePath}: cannot resolve runtime authority dependency ${specifier}`);
    }
  }
  return modules;
}

function collectMethodContracts(
  ctx: OntologyVerifyContext,
  relativePath: string,
  violations: string[],
  variableName = "daemonProtocolMethods",
) {
  const file = ctx.getSourceFile(relativePath);
  let initializer: ts.Expression | undefined;
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === variableName) initializer = decl.initializer;
    }
  }
  if (
    initializer &&
    ts.isCallExpression(initializer) &&
    ts.isPropertyAccessExpression(initializer.expression) &&
    initializer.expression.expression.getText(file) === "Object" &&
    initializer.expression.name.text === "freeze"
  ) {
    initializer = initializer.arguments[0];
  }
  if (initializer && (ts.isAsExpression(initializer) || ts.isSatisfiesExpression(initializer))) {
    initializer = initializer.expression;
  }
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
        (prop) => ts.isPropertyAssignment(prop) && prop.name.getText(file).replace(/["']/gu, "") === "params",
      )
    ) {
      violations.push(`${relativePath}: fleet method entries must declare a validated params shape`);
      return [];
    }
    const values = Object.fromEntries(
      element.properties.flatMap((prop) => {
        if (!ts.isPropertyAssignment(prop)) return [];
        const name = prop.name.getText(file).replace(/["']/gu, "");
        if (ts.isStringLiteral(prop.initializer)) return [[name, prop.initializer.text]];
        if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) return [[name, true]];
        if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) return [[name, false]];
        return [];
      }),
    );
    return variableName === "fleetProtocolMethods"
      ? [{ method: values.method }]
      : [{ method: values.method, requiresRepo: values.requiresRepo }];
  });
}

function checkPrincipalBindings(
  graph: Array<{ path: string; source: string; sf: ts.SourceFile }>,
  violations: string[],
) {
  const printer = ts.createPrinter({ removeComments: true });
  const modules = graph.map((g) => g.sf);
  const syntax = (node: ts.Node, file: ts.SourceFile) =>
    printer.printNode(ts.EmitHint.Unspecified, node, file).replace(/\s+/gu, "");
  const nodes = (parent: ts.Node, predicate: (n: ts.Node) => boolean): ts.Node[] => {
    const found: ts.Node[] = [];
    const visit = (n: ts.Node) => {
      if (predicate(n)) found.push(n);
      ts.forEachChild(n, visit);
    };
    visit(parent);
    return found;
  };
  const requireSyntax = (
    label: string,
    scopeName: string | null,
    predicate: (n: ts.Node) => boolean,
    expected: string,
    select: (n: ts.Node) => ts.Node = (n) => n,
    hintToken?: string,
  ) => {
    const present = modules.some((file) => {
      if (scopeName && !file.text.includes(scopeName)) return false;
      if (hintToken && !file.text.includes(hintToken)) return false;
      const scopes = scopeName ? nodes(file, (n) => ts.isFunctionDeclaration(n) && n.name?.text === scopeName) : [file];
      return scopes.some((scope) => nodes(scope, predicate).some((n) => syntax(select(n), file) === expected));
    });
    if (!present) violations.push(`daemon runtime graph: missing authenticated principal wiring ${label}`);
  };
  const call = ts.isCallExpression;
  const prop = ts.isPropertyAssignment;
  const rejectingGuard = (n: ts.Node) => ts.isIfStatement(n) && nodes(n.thenStatement, ts.isThrowStatement).length > 0;
  const condition = (n: ts.Node) => (n as ts.IfStatement).expression;
  requireSyntax(
    "repository binding import",
    null,
    ts.isImportSpecifier,
    "bindingasderiveBinding",
    (n) => n,
    "deriveBinding",
  );
  requireSyntax(
    "OIDC verification before repository binding",
    null,
    call,
    "deriveBinding(rootDir,{...(awaitoidc.bind(auth,rootDir)),[AUTHORITY_CENTER_CALLBACK_FIELD]:authorizationCenter},executor)",
    (n) => n,
    "AUTHORITY_CENTER_CALLBACK_FIELD",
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
    prop,
    "actor:{principal:{personId:auth.oidcPrincipal.personId},executor}",
  );
  requireSyntax(
    "local Keycloak session",
    "localDefaultBinding",
    (n) =>
      call(n) &&
      (n as ts.CallExpression).arguments.length === 2 &&
      (n as ts.CallExpression).arguments[1].getText() === "auth",
    "withSessionEnvironment",
    (n) => (n as ts.CallExpression).expression,
  );
  requireSyntax(
    "session credential forwarding",
    "withSessionEnvironment",
    prop,
    "accessToken:auth.oidcPrincipal.accessToken",
  );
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
    prop,
    "actor:{principal:{personId:principal.personId},executor:null}",
  );
  requireSyntax("node provenance", "nodeUserBinding", prop, 'source:{kind:"node",nodeId:node.nodeId}');
  requireSyntax(
    "node Keycloak session",
    "nodeUserBinding",
    (n) =>
      call(n) &&
      (n as ts.CallExpression).arguments.length === 2 &&
      (n as ts.CallExpression).arguments[1].getText() === "auth",
    "withSessionEnvironment",
    (n) => (n as ts.CallExpression).expression,
  );
  requireSyntax("verified client forwarding", "withSessionEnvironment", prop, "azp:auth.oidcPrincipal.azp");
  requireSyntax("verified scope forwarding", "withSessionEnvironment", prop, "scopes:auth.oidcPrincipal.scopes");
  requireSyntax(
    "center node registry connection",
    null,
    call,
    "identityNodeRegistry(context.authorizationCenter)",
    (n) => n,
    "identityNodeRegistry",
  );
  requireSyntax(
    "center node credential validation",
    "identityNodeRegistry",
    call,
    "(awaitopen()).adapter.authenticateNode(nodeId,credential)",
  );
  requireSyntax("center owner lookup", "identityNodeRegistry", call, "adapter.readNode(token,nodeId)");
  const closedLocalIngress = modules.some((file) =>
    nodes(file, (n) => ts.isFunctionDeclaration(n) && n.name?.text === "binding").some((binding) => {
      const last = (binding as ts.FunctionDeclaration).body?.statements.at(-1);
      return Boolean(
        last &&
          ts.isReturnStatement(last) &&
          last.expression &&
          syntax(last.expression, file) === "localDefaultBinding(auth,executor)",
      );
    }),
  );
  if (!closedLocalIngress)
    violations.push("daemon runtime graph: repository local ingress must end at authenticated local binding");
}

function renderActionExecutionProjection(declarations: any[], artifactKinds: Iterable<string>): string {
  const classes = new Map<string, string>(declarations.map(({ kind, executionClass }) => [kind, executionClass]));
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

export async function evaluateApiContractRegistryWithContext(ctx: OntologyVerifyContext): Promise<string[]> {
  const violations: string[] = [];
  const registryPath = "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts";
  const runtimeActionsPath = "packages/daemon/src/daemon-host/protocol/daemon-protocol-action-routes.ts";
  const serverPath = "packages/daemon/src/daemon-host/protocol/json-rpc-server.ts";
  const hostPath = "packages/daemon/src/daemon-host/daemon-host.ts";
  const authPath = "packages/daemon/src/daemon-host/transport/auth-context.ts";
  const registry = readOrRecord(ctx, registryPath, violations);
  const runtimeActions = readOrRecord(ctx, runtimeActionsPath, violations);
  const server = readOrRecord(ctx, serverPath, violations);
  const hostGraph = collectRuntimeAuthorityGraph(ctx, hostPath, violations);
  const hostAuthorities = hostGraph.filter(({ source }) => source.includes(transportAuthorityMarker));
  const auth = readOrRecord(ctx, authPath, violations);

  if (registry) {
    const methods = collectMethodContracts(ctx, registryPath, violations);
    if (JSON.stringify(methods) !== JSON.stringify(expectedMethods)) {
      violations.push(
        `${registryPath}: method catalog must equal ${JSON.stringify(expectedMethods)}; found ${JSON.stringify(methods)}`,
      );
    }
    const fleetMethods = collectMethodContracts(ctx, registryPath, violations, "fleetProtocolMethods");
    if (JSON.stringify(fleetMethods) !== JSON.stringify(expectedFleetMethods)) {
      violations.push(
        `${registryPath}: fleet method catalog must equal ${JSON.stringify(expectedFleetMethods)}; found ${JSON.stringify(fleetMethods)}`,
      );
    }
    if (/apiRouteContracts|capabilit|notifications?|admin\.(?:people|rbac)/u.test(registry)) {
      violations.push(`${registryPath}: retired GUI/API capability authority must not feed the W3 daemon protocol`);
    }
  }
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
      !['runtimeSessionId: "string?"', 'dispatchId: "string?"', 'prompt: "string"'].every((f) =>
        steer[0][1].includes(f),
      )
    ) {
      violations.push(`${runtimeActionsPath}: runtime steer contract must bind one owner target and a prompt`);
    }
    const directory = path.dirname(registryPath);
    for (const name of readdirSync(path.join(ctx.rootDir, directory)).filter((n) => /gui/iu.test(n))) {
      violations.push(`${directory}/${name}: retired GUI protocol shadow is present`);
    }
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
    if (!/options\.host\.run\(repo,\s*action[^,]*,\s*options\.authContext\)/u.test(server)) {
      violations.push(`${serverPath}: repo.task.run must pass transport authentication to the daemon host`);
    }
    if (/notifications?|admin\.(?:people|rbac)|fallback|capabilit/iu.test(server)) {
      violations.push(`${serverPath}: retired notification/admin/capability fallback must not return`);
    }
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
  for (const retired of retiredAuthorities) {
    if (existsSync(path.join(ctx.rootDir, retired)))
      violations.push(`${retired}: W3-retired API/capability authority must not exist`);
  }
  if (existsSync(path.join(ctx.rootDir, "packages/kernel/src/domain/action-declaration.ts"))) {
    const { actionDeclarations, artifactActionIngressKinds } = await ctx.importRepoModule(
      "packages/kernel/src/domain/action-declaration.ts",
    );
    const projection = readOrRecord(ctx, actionExecutionProjectionPath, violations);
    if (projection && projection !== renderActionExecutionProjection(actionDeclarations, artifactActionIngressKinds)) {
      violations.push(
        `${actionExecutionProjectionPath}: generated execution classes differ from Kernel ActionDeclaration`,
      );
    }
  }
  return violations;
}
