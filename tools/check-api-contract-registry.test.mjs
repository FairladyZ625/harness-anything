// harness-test-tier: contract
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  actionExecutionProjectionDrift,
  evaluateApiContractRegistry,
  renderActionExecutionProjection,
} from "./check-api-contract-registry.mjs";

test("dec_89D06D7360CBEC09795F7B12EC: the thin execution projection rejects class drift", () => {
  const declarations = [{ kind: "task-review", executionClass: "arbiter" }];
  const projection = renderActionExecutionProjection(declarations, ["entity-archive"]);
  assert.deepEqual(actionExecutionProjectionDrift(projection, declarations, ["entity-archive"]), []);
  assert.match(
    actionExecutionProjectionDrift(projection.replace('"arbiter"', '"repo-write"'), declarations, [
      "entity-archive",
    ]).join("\n"),
    /differ from Kernel ActionDeclaration/u,
  );
});

// dec_89D06D7360CBEC09795F7B12EC/CH3: inject both former ways to create the shadow route.
test("the canonical steer codec rejects a missing owner, a second route and a GUI shadow", () =>
  withFixture((root) => {
    const file = path.join(root, "packages/daemon/src/daemon-host/protocol/daemon-protocol-action-routes.ts");
    const source = validRuntimeActions();
    writeFileSync(file, source.replace('dispatchId: "string?"', 'ignored: "string?"'));
    assert.match(evaluateApiContractRegistry(root).join("\n"), /runtime steer contract must bind one owner target/u);
    writeFileSync(file, source + source);
    assert.match(evaluateApiContractRegistry(root).join("\n"), /exactly one registered method/u);
    writeFileSync(file, source);
    const registry = path.join(path.dirname(file), "daemon-protocol-commands.ts");
    const commands = readFileSync(registry, "utf8");
    writeFileSync(
      registry,
      commands.replace(
        '{ method: "repo.task.read"',
        '{ method: "repo.agentRuntime.steer", requiresRepo: true },\n  { method: "repo.task.read"',
      ),
    );
    assert.match(evaluateApiContractRegistry(root).join("\n"), /exactly one registered method/u);
    writeFileSync(registry, commands);
    writeFileSync(path.join(path.dirname(file), "daemon-protocol-gui-shadow.ts"), "export const shadow = true;");
    assert.match(evaluateApiContractRegistry(root).join("\n"), /retired GUI protocol shadow/u);
  }));

test("W3 API registry accepts the exact transport-bound daemon catalog", () =>
  withFixture((root) => {
    assert.deepEqual(evaluateApiContractRegistry(root), []);
  }));

test("W3 API registry rejects an unregistered compatibility method", () =>
  withFixture((root) => {
    const file = path.join(root, "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts");
    writeFileSync(
      file,
      validRegistry().replace(
        '  { method: "repo.task.run"',
        '  { method: "repo.compat.run", requiresRepo: true },\n  { method: "repo.task.run"',
      ),
    );
    assert.match(evaluateApiContractRegistry(root).join("\n"), /method catalog must equal/u);
  }));

test("W3 API registry rejects repo routing that is not repo-scoped", () =>
  withFixture((root) => {
    const file = path.join(root, "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts");
    writeFileSync(
      file,
      validRegistry().replace(
        '{ method: "repo.task.run", requiresRepo: true }',
        '{ method: "repo.task.run", requiresRepo: false }',
      ),
    );
    assert.match(evaluateApiContractRegistry(root).join("\n"), /method catalog must equal/u);
  }));

test("W3 API registry rejects an undeclared fleet RPC method", () =>
  withFixture((root) => {
    const file = path.join(root, "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts");
    writeFileSync(
      file,
      validRegistry().replace(
        '  { id: "daemon.fleet.edge.sync"',
        '  { id: "daemon.fleet.compat.run", phase: "Fleet-Wiring", method: "daemon.fleet.compat.run", requiresRepo: false, params: shape({ payload: shape({}) }) },\n  { id: "daemon.fleet.edge.sync"',
      ),
    );
    assert.match(evaluateApiContractRegistry(root).join("\n"), /fleet method catalog must equal/u);
  }));

test("W3 API registry rejects a fleet method without a validated params shape", () =>
  withFixture((root) => {
    const file = path.join(root, "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts");
    writeFileSync(file, validRegistry().replace(', params: shape({ payload: shape({ host: "string" }) })', ""));
    assert.match(
      evaluateApiContractRegistry(root).join("\n"),
      /fleet method entries must declare a validated params shape/u,
    );
  }));

test("W3 API registry rejects restoration of the retired task route authority", () =>
  withFixture((root) => {
    write(root, "packages/application/src/task-write-route-policy.ts", "export const restored = true;\n");
    assert.match(evaluateApiContractRegistry(root).join("\n"), /W3-retired API\/capability authority/u);
  }));

test("W3 API registry rejects loss of payload self-report filtering", () =>
  withFixture((root) => {
    write(
      root,
      "packages/daemon/src/daemon-host/repository-dispatch.ts",
      validRepositoryDispatch().replace(', "occurredAt"', ""),
    );
    assert.match(
      evaluateApiContractRegistry(root).join("\n"),
      /missing transport-bound RepoCell authority token occurredAt/u,
    );
  }));

test("W3 API registry follows a renamed transport-authority module", () =>
  withFixture((root) => {
    renameSync(
      path.join(root, "packages/daemon/src/daemon-host/transport-binding.ts"),
      path.join(root, "packages/daemon/src/daemon-host/renamed-authority.ts"),
    );
    write(
      root,
      "packages/daemon/src/daemon-host/transport-composition.ts",
      validHostComposition().replace("./transport-binding.ts", "./renamed-authority.ts"),
    );
    assert.deepEqual(evaluateApiContractRegistry(root), []);
  }));

for (const [label, before, after] of [
  ["OIDC verification", "await oidc.bind(auth, rootDir)", "auth"],
  ["assignment binding call", "return nodeUserBinding(auth)", "return localDefaultBinding(auth, executor)"],
  ["local expiry guard", "auth.oidcPrincipal.expiresAt <= Date.now()", "false"],
  ["local person binding", "personId: auth.oidcPrincipal.personId", 'personId: "client-person"'],
  ["Keycloak session connection", "withSessionEnvironment({", "unboundSession({"],
  ["Keycloak session credential", "accessToken: auth.oidcPrincipal.accessToken", 'accessToken: "client-token"'],
  // dec_E610E1D99A39003886D1B5EE7C CH1: preserve equivalent negative guards on user identity.
  ["registered node guard", "!node?.nodeId", "false"],
  ["authenticated node source", "node = auth.nodePrincipal", "node = clientNode"],
  ["verified request user source", "principal = auth.oidcPrincipal", "principal = clientPrincipal"],
  ["request person binding", "personId: principal.personId", "personId: node.personId"],
  ["node provenance", "nodeId: node.nodeId", 'nodeId: "client-node"'],
  ["node Keycloak connection", "withSessionEnvironment({ actor:", "unboundSession({ actor:"],
  ["verified client forwarding", "azp: auth.oidcPrincipal.azp", "azp: clientAzp"],
  ["verified scope forwarding", "scopes: auth.oidcPrincipal.scopes", "scopes: clientScopes"],
  ["center registry connection", "identityNodeRegistry(context.authorizationCenter)", "otherRegistry()"],
  ["node credential validation", "adapter.authenticateNode(nodeId, credential)", "adapter.acceptNode(nodeId)"],
  ["registered owner lookup", "adapter.readNode(token, nodeId)", "adapter.readClientOwner(nodeId)"],
]) {
  test(`API registry rejects loss of ${label} even with the old syntax in prose`, () =>
    withFixture((root) => {
      for (const [file, source] of [
        ["transport-composition.ts", validHostComposition()],
        ["transport-binding.ts", validTransportBinding()],
        ["node-registry.ts", validNodeRegistry()],
      ]) {
        write(root, `packages/daemon/src/daemon-host/${file}`, source.replace(before, after) + `\n// ${before}\n`);
      }
      assert.match(evaluateApiContractRegistry(root).join("\n"), /missing authenticated principal wiring/u);
    }));
}

test("API registry rejects a restored roster branch after OIDC binding", () =>
  withFixture((root) => {
    write(
      root,
      "packages/daemon/src/daemon-host/transport-binding.ts",
      validTransportBinding().replace(
        "return localDefaultBinding(auth, executor);\n}",
        "return rosterBinding(auth);\n}",
      ),
    );
    assert.match(evaluateApiContractRegistry(root).join("\n"), /local ingress must end at authenticated/u);
  }));

for (const field of ["actor", "root", "source"]) {
  test(`API registry rejects client ${field} injection`, () =>
    withFixture((root) => {
      write(
        root,
        "packages/daemon/src/daemon-host/repository-dispatch.ts",
        validRepositoryDispatch() + `\nexport const injected = payload.${field};\n`,
      );
      assert.match(evaluateApiContractRegistry(root).join("\n"), /must bind actor\/root\/source/u);
    }));
}

for (const [label, specifier] of [
  ["relative source path", "./unsafe-authority.ts"],
  ["workspace package identity", "@harness-anything/daemon/internal/unsafe-authority"],
]) {
  test(`W3 API registry follows ${label} to reject payload-derived authority`, () =>
    withFixture((root) => {
      write(
        root,
        "packages/daemon/src/daemon-host/unsafe-authority.ts",
        "/** @daemon-transport-authority */\nexport const unsafe = payload.root;\n",
      );
      write(
        root,
        "packages/daemon/src/daemon-host/daemon-host.ts",
        `import { unsafe } from "${specifier}";\nexport { openDaemonHost } from "./transport-composition.ts";\nexport { unsafe };\n`,
      );
      assert.match(evaluateApiContractRegistry(root).join("\n"), /must bind actor\/root\/source/u);
    }));
}

function withFixture(run) {
  const root = mkdtempSync(path.join(tmpdir(), "w3-api-registry-"));
  try {
    write(
      root,
      "packages/daemon/package.json",
      JSON.stringify({
        name: "@harness-anything/daemon",
        exports: { "./internal/unsafe-authority": "./src/daemon-host/unsafe-authority.ts" },
      }),
    );
    write(root, "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts", validRegistry());
    write(root, "packages/daemon/src/daemon-host/protocol/daemon-protocol-action-routes.ts", validRuntimeActions());
    write(root, "packages/daemon/src/daemon-host/protocol/json-rpc-server.ts", validServer());
    write(
      root,
      "packages/daemon/src/daemon-host/daemon-host.ts",
      'export { openDaemonHost } from "./transport-composition.ts";\n',
    );
    write(root, "packages/daemon/src/daemon-host/transport-composition.ts", validHostComposition());
    write(root, "packages/daemon/src/daemon-host/transport-binding.ts", validTransportBinding());
    write(
      root,
      "packages/daemon/src/daemon-host/mode-admission.ts",
      "/** @daemon-transport-authority */\nexport function admit(auth) { return auth.nodePrincipal; }\n",
    );
    write(root, "packages/daemon/src/daemon-host/repository-dispatch.ts", validRepositoryDispatch());
    write(root, "packages/daemon/src/daemon-host/node-registry.ts", validNodeRegistry());
    write(
      root,
      "packages/daemon/src/daemon-host/transport/auth-context.ts",
      'export type DaemonTransportKind = "unix-socket"; export interface Auth { unixSocketOwnerBoundary: unknown; nodePrincipal: { nodeId: string; personId: string }; }\n',
    );
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
function write(root, relative, body) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}
function validRuntimeActions() {
  return `export const daemonActionRoutes = Object.freeze([\n  actionRpc(\n    "agentRuntime.steer",\n    "repo.agentRuntime.steer",\n    "runtime-steer",\n    shape({ runtimeSessionId: "string?", dispatchId: "string?", prompt: "string" }),\n  ),\n]);\n`;
}
function validRegistrySource() {
  return `export const daemonProtocolMethods = Object.freeze([\n  { method: "protocol.hello", requiresRepo: false },\n  { method: "protocol.dispatchLifecycle.enable", requiresRepo: false },\n  { method: "daemon.status", requiresRepo: false },\n  { method: "daemon.skillEval.version.register", requiresRepo: false },\n  { method: "daemon.skillEval.case.add", requiresRepo: false },\n  { method: "daemon.skillEval.cases.list", requiresRepo: false },\n  { method: "daemon.skillEval.run", requiresRepo: false },\n  { method: "daemon.stop", requiresRepo: false },\n  { method: "daemon.repo.bootstrap", requiresRepo: false },\n  { method: "daemon.rbac.manage", requiresRepo: false },\n  { method: "daemon.runtimeInstance.hostingCredential.set", requiresRepo: false },\n  { method: "daemon.runtimeInstance.hostingCredential.unset", requiresRepo: false },\n  { method: "daemon.repo.register", requiresRepo: false },\n  { method: "daemon.repo.update", requiresRepo: false },\n  { method: "daemon.repo.backup", requiresRepo: false },\n  { method: "daemon.repo.restoreDrill", requiresRepo: false },\n  { method: "daemon.repo.unbind", requiresRepo: false },\n  { method: "daemon.repo.purge", requiresRepo: false },\n  { method: "daemon.connection.register", requiresRepo: false },\n  { method: "daemon.connection.update", requiresRepo: false },\n  { method: "daemon.connection.unregister", requiresRepo: false },\n  { method: "daemon.connection.probe", requiresRepo: false },\n  { method: "repo.task.run", requiresRepo: true },\n  { method: "repo.task.witness.run", requiresRepo: true },\n  { method: "repo.task.read", requiresRepo: true },\n  { method: "repo.trace.read", requiresRepo: true }\n]);\nexport const fleetProtocolMethods = Object.freeze([\n  { id: "daemon.fleet.edge.backup.pull", phase: "Fleet-Wiring", method: "daemon.fleet.edge.backup.pull", requiresRepo: false, params: shape({ payload: shape({ repoId: "string", workspaceRoot: "string" }) }) },\n  { id: "daemon.fleet.edge.backup.restore", phase: "Fleet-Wiring", method: "daemon.fleet.edge.backup.restore", requiresRepo: false, params: shape({ payload: shape({ repoId: "string", workspaceRoot: "string", isolationRoot: "string", manifestSha256: "string?" }) }) },\n  { id: "daemon.fleet.center.start", phase: "Fleet-Wiring", method: "daemon.fleet.center.start", requiresRepo: false, params: shape({ payload: shape({ port: "number" }) }) },
  { id: "daemon.fleet.center.read", phase: "Fleet-Wiring", method: "daemon.fleet.center.read", requiresRepo: false, params: shape({ payload: shape({}) }) },\n  { id: "daemon.fleet.center.external-address.read", phase: "Fleet-Wiring", method: "daemon.fleet.center.external-address.read", requiresRepo: false, params: shape({ payload: shape({}) }) },\n  { id: "daemon.fleet.center.external-address.set", phase: "Fleet-Wiring", method: "daemon.fleet.center.external-address.set", requiresRepo: false, params: shape({ payload: shape({ externalUrl: "string" }) }) },\n  { id: "daemon.fleet.edge.sync", phase: "Fleet-Wiring", method: "daemon.fleet.edge.sync", requiresRepo: false, params: shape({ payload: shape({ host: "string" }) }) }\n]);\n`;
}
function validRegistry() {
  return validRegistrySource()
    .replace(
      '  { method: "daemon.status", requiresRepo: false },',
      '  { method: "daemon.status", requiresRepo: false },\n  { method: "repo.agentRuntime.quote", requiresRepo: false },',
    )
    .replace(
      '  { method: "daemon.skillEval.case.add", requiresRepo: false },',
      '  { method: "daemon.nodeAutoClaim.configure", requiresRepo: false },\n  { method: "daemon.edgeAutoUpgrade.configure", requiresRepo: false },\n  { method: "daemon.skillEval.case.add", requiresRepo: false },',
    );
}
function validServerSource() {
  return `jsonRpcMethodContracts.some(() => true); request.method === "protocol.hello"; if (!handshaken) fail(); request.method === "daemon.status"; request.method === "daemon.stop"; request.method === "daemon.repo.bootstrap"; request.method === "daemon.rbac.manage"; case "daemon.repo.register": case "daemon.repo.backup": case "daemon.repo.restoreDrill": case "daemon.repo.unbind": case "daemon.repo.purge": case "daemon.connection.probe": options.host.run(repo, action, options.authContext);\n`;
}
function validServer() {
  return validServerSource().replace(
    'request.method === "daemon.status";',
    'request.method === "daemon.status"; request.method === "daemon.nodeAutoClaim.configure"; request.method === "daemon.edgeAutoUpgrade.configure";',
  );
}
function validHostComposition() {
  return `/** @daemon-transport-authority */
import { binding, binding as deriveBinding } from "./transport-binding.ts";
import { admit } from "./mode-admission.ts";
import { run } from "./repository-dispatch.ts";
import { identityNodeRegistry } from "./node-registry.ts";
export function openDaemonHost() {
  const cells = new Map<string, RepoCell>();
  const hostBinding = async (rootDir, auth, executor) => deriveBinding(rootDir, { ...(await oidc.bind(auth, rootDir)), [AUTHORITY_CENTER_CALLBACK_FIELD]: authorizationCenter }, executor);
  const nodes = identityNodeRegistry(context.authorizationCenter);
  return { cells, binding, admit, run, hostBinding, nodes };
}
`;
}
function validTransportBinding() {
  return `/** @daemon-transport-authority */
export function localDefaultBinding(auth, executor) {
  if (!auth.oidcPrincipal || auth.oidcPrincipal.expiresAt <= Date.now()) throw new Error("authentication_required");
  return withSessionEnvironment({ actor: { principal: { personId: auth.oidcPrincipal.personId }, executor }, source: "local" }, auth);
}
function withSessionEnvironment(binding, auth) {
  return { ...binding, identityAuthorization: { session: { accessToken: auth.oidcPrincipal.accessToken, azp: auth.oidcPrincipal.azp, scopes: auth.oidcPrincipal.scopes } } };
}
function nodeUserBinding(auth) {
  const node = auth.nodePrincipal, principal = auth.oidcPrincipal;
  if (!node?.nodeId || !principal || principal.expiresAt <= Date.now()) throw new Error("authentication_required");
  return withSessionEnvironment({ actor: { principal: { personId: principal.personId }, executor: null },
    source: { kind: "node", nodeId: node.nodeId } }, auth);
}
export function binding(rootDir, auth, executor) {
  if (auth.transportKind === "fleet-tls") return nodeUserBinding(auth);
  return localDefaultBinding(auth, executor);
}
`;
}
function validNodeRegistry() {
  return `export function identityNodeRegistry(center) {
    const open = async () => ({ adapter, token: (await center()).accessToken });
    return {
      authenticate: async (nodeId, credential) => (await open()).adapter.authenticateNode(nodeId, credential),
      nodeOwner: async (nodeId) => { const { adapter, token } = await open(); return (await adapter.readNode(token, nodeId))?.personId || null; }
    };
  }`;
}
function validRepositoryDispatch() {
  return `/** @daemon-transport-authority */
export function run() { return ["root", "canonicalRoot", "workspaceId", "expectedRevision", "eventId", "occurredAt"]; }
`;
}
