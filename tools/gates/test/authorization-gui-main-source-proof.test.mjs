// harness-test-tier: contract
import assert from "node:assert/strict";
import { readFileSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import test, { afterEach } from "node:test";
import ts from "typescript";
import { buildFlowGraph, freshEvaluationGraph } from "../authorization-flow-graph.mjs";
import { loadGateAllowlist } from "../../gate-allowlists/load-gate-allowlist.mjs";
import { auditOntologyClosure } from "../ontology-closure-audit.mjs";
import { scanOntologyText } from "../ontology-closure-scan.mjs";
import { evaluateOntologyClosure } from "../ontology-closure.mjs";
import { loadOntologyClosureSnapshot } from "../ontology-gate-lib.mjs";
import {
  changedAuthorizationScope,
  loadAuthorizationInputs,
  shardWorkerCount,
} from "../ontology-durable-action-authorization.mjs";
import {
  clientEntryEvidence,
  clientEntryRequiredRoutes,
  guiCallbackCallerFiles,
  sourceWitnesses,
  technicalPortEvidence,
} from "../authorization-source-proof.mjs";
import { makeRepo, replaceSourceOnce } from "./helpers.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const main = "packages/gui/src/main/";
const bridge = `${main}local-composition-root.ts`;
const preload = "packages/gui/src/preload/electron-preload.ts";
const files = [
  preload,
  ...[
    "electron-main",
    "ipc-handlers",
    "local-main-controls",
    "local-composition-root",
    "desktop-first-run",
    "update-service",
  ].map((f) => `${main}${f}.ts`),
];
const inputs = await loadAuthorizationInputs(repoRoot);
const local = inputs.constants.actionDeclarations.find((a) => a.kind === "daemon-local-state");
const submit = inputs.constants.actionDeclarations.find((a) => a.kind === "task-submit");
const bootstrap = inputs.constants.actionDeclarations.find((a) => a.kind === "repo-bootstrap");
const nativeSources = local.ontology.sources.filter(
  (s) =>
    s.role === "technical-port" &&
    (s.candidateId.includes("src/main/update-service.ts#") ||
      s.candidateId.includes("src/main/desktop-first-run.ts#serviceInstallFailure.")),
);
const sources = [
  ["electron-preload.ts#exposedHarnessApi.request:", submit, `${preload}#invoke`],
  ["ipc-handlers.ts#registerHarnessIpcHandlers:", submit, `${bridge}#GuiServiceBridge.invoke`],
  ["local-main-controls.ts#addLocalMainControls.invoke.result:", submit, `${bridge}#GuiServiceBridge.invoke`],
  ["local-composition-root.ts#request:38ae", submit, `${main}local-composition-root.ts#request.invoke`],
  [
    "local-composition-root.ts#bootstrapLocalRepository:",
    bootstrap,
    `${main}local-composition-root.ts#bootstrapLocalRepository.invoke`,
  ],
].map(([fragment, action, port]) => {
  const source = inputs.constants.actionDeclarations
    .flatMap((a) => a.ontology?.sources ?? [])
    .find((s) => s.candidateId?.includes(fragment));
  assert.ok(source, fragment);
  return {
    action,
    source: { ...source, port, role: "client", route: action === submit ? "task.submit" : action.kind },
  };
});

const sourceFiles = files.filter((file) => file !== `${main}electron-main.ts`);
let baselineGraph;
const activeGraphs = [];
afterEach(() => {
  for (const graph of activeGraphs.splice(0)) graph.releaseQueries();
});

function graphFor(mutation) {
  baselineGraph ??= diskGraph();
  let graph;
  if (mutation) {
    const [file, from, to] = mutation;
    const text = readFileSync(path.join(repoRoot, file), "utf8");
    graph = baselineGraph.withSourceOverrides(new Map([[file, replaceSourceOnce(text, from, to, file)]]));
  } else graph = freshEvaluationGraph(baselineGraph);
  activeGraphs.push(graph);
  return graph;
}

function diskGraph() {
  const texts = Object.fromEntries(files.map((f) => [f, readFileSync(path.join(repoRoot, f), "utf8")]));
  const { rootDir } = makeRepo(texts);
  symlinkSync(realpathSync(path.join(repoRoot, "node_modules")), path.join(rootDir, "node_modules"), "dir");
  // Scoped/sharded audits must recover the composition caller even when its support source
  // belongs to another shard. Do not give the proof its composition files by hand.
  const diskLexicalFiles = guiCallbackCallerFiles(rootDir, sourceFiles);
  assert.ok(diskLexicalFiles.includes(`${main}electron-main.ts`));
  assert.ok(diskLexicalFiles.includes(bridge));
  return buildFlowGraph(rootDir, { anchorRoot: repoRoot, sourceFiles, lexicalFiles: diskLexicalFiles });
}

// dec_89D06D7360CBEC09795F7B12EC/CH3 and dec_7E44897ECDCAEF2B92EC66A260/CH1: forwarding proves every business route, never a local technical port.
test("live GUI main forwarding binds business clients and requires every multiplexed server authorization route", () => {
  const graph = graphFor();
  const witnesses = sourceWitnesses(
    graph,
    sources.map(({ source }) => source),
  );
  for (const { action, source } of sources) {
    const node = witnesses.get(source.candidateId);
    assert.ok(node, source.candidateId);
    assert.ok(clientEntryEvidence(graph, node, source, action, inputs.descriptors), source.candidateId);
    const required = clientEntryRequiredRoutes(graph, node, source, action, inputs.descriptors);
    assert.ok(required.includes(source.route), source.candidateId);
    if (action === submit) {
      assert.ok(required.length > 10, "multiplexing must require all business routes");
      for (const route of ["runtime-handoff-export", "runtime-handoff-claim", "runtime-handoff-revoke"]) {
        assert.ok(required.includes(route), route);
        assert.equal(
          clientEntryEvidence(
            graph,
            node,
            source,
            action,
            inputs.descriptors.filter((d) => d.id !== route),
          ),
          null,
          route,
        );
      }
    }
    assert.equal(
      technicalPortEvidence(
        graph,
        node,
        { ...source, role: "technical-port", route: local.kind },
        local,
        inputs.descriptors,
      ),
      null,
    );
    assert.equal(
      clientEntryEvidence(
        graph,
        node,
        { ...source, route: source.route === "repo-bootstrap" ? "task.submit" : "repo-bootstrap" },
        action,
        inputs.descriptors,
      ),
      null,
    );
    assert.equal(
      clientEntryEvidence(
        graph,
        node,
        source,
        action,
        inputs.descriptors.filter((d) => d.id !== source.route),
      ),
      null,
    );
  }
});

test("dec_89D06D7360CBEC09795F7B12EC: a unary preload RPC requires proof through main", () => {
  const lexical = guiCallbackCallerFiles(repoRoot, [preload]);
  assert.ok(lexical.includes(`${main}ipc-handlers.ts`));
  const graph = graphFor([preload, "ipcRenderer.invoke(channel, payload)", "ipcRenderer.invoke(channel, null)"]);
  const { action, source } = sources[0];
  const node = sourceWitnesses(graph, [source]).get(source.candidateId);
  assert.ok(node);
  assert.equal(clientEntryEvidence(graph, node, source, action, inputs.descriptors), null);
  const read = inputs.constants.actionDeclarations.find((entry) => entry.kind === "repository-read");
  assert.equal(clientEntryEvidence(graph, node, { ...source, route: read.kind }, read, inputs.descriptors), null);
});

test("main native setup and updater ports retain local authority without borrowing business routes", () => {
  const graph = graphFor();
  const witnesses = sourceWitnesses(graph, nativeSources);
  assert.ok(nativeSources.length >= 7);
  for (const source of nativeSources) {
    const node = witnesses.get(source.candidateId);
    assert.ok(node, source.candidateId);
    assert.ok(technicalPortEvidence(graph, node, source, local, inputs.descriptors), source.candidateId);
  }
});

test("native main callbacks cannot hide a typed daemon bridge under local authority", () => {
  const graph = graphFor([
    `${main}update-service.ts`,
    "    current = status;",
    `    current = status;
    const remote = null as unknown as import("./local-composition-root.ts").GuiServiceBridge;
    void remote.invoke("repo.task.submit", {});`,
  ]);
  const sources = nativeSources.filter((s) => s.candidateId.includes("update-service.ts#"));
  const witnesses = sourceWitnesses(graph, sources);
  for (const source of sources) {
    const node = witnesses.get(source.candidateId);
    assert.ok(node, source.candidateId);
    assert.equal(technicalPortEvidence(graph, node, source, local, inputs.descriptors), null, source.candidateId);
  }
});

for (const [name, mutation] of [
  ["unknown-method guard removed", [bridge, "if (!descriptor)", "if (false && !descriptor)"]],
  [
    "sender admission made conditional",
    [
      `${main}ipc-handlers.ts`,
      "    assertTrustedIpcSender(event, trustPolicy);",
      "    if (false) assertTrustedIpcSender(event, trustPolicy);",
    ],
  ],
  [
    "forwarded route replaced",
    [`${main}local-composition-root.ts`, "          route.method,", '          "repo.task.submit",'],
  ],
  [
    "bootstrap route replaced",
    [`${main}local-composition-root.ts`, '        "daemon.repo.bootstrap",', '        "repo.task.submit",'],
  ],
  [
    "composition injects unproven bridge",
    [`${main}electron-main.ts`, "      bridge,", "      bridge: unprovenBridge,"],
  ],
]) {
  test(`GUI main forwarding fails closed when ${name}`, () => {
    const graph = graphFor(mutation);
    const pairs = sources.filter(({ action }) =>
      name.startsWith("bootstrap") ? action === bootstrap : action === submit,
    );
    const witnesses = sourceWitnesses(
      graph,
      pairs.map(({ source }) => source),
    );
    for (const { action, source } of pairs) {
      const node = witnesses.get(source.candidateId);
      assert.ok(node, source.candidateId);
      assert.equal(clientEntryEvidence(graph, node, source, action, inputs.descriptors), null, source.candidateId);
      assert.equal(
        technicalPortEvidence(
          graph,
          node,
          { ...source, role: "technical-port", route: local.kind },
          local,
          inputs.descriptors,
        ),
        null,
        source.candidateId,
      );
    }
  });
}

// dec_89D06D7360CBEC09795F7B12EC/CH3 and dec_7E44897ECDCAEF2B92EC66A260/CH1: packages/gui (all categories) and repo baseline are zeroed and locked.
test("dec_7E44897ECDCAEF2B92EC66A260/CH1: packages/gui full-package closure is zeroed and locked", () => {
  const empty = { actions: [], kinds: [] };
  const audit = (candidates, options = {}) =>
    auditOntologyClosure({ candidates, baseline: [], previous: [], snapshot: empty, ...options });
  const debt = (candidate) => ({
    id: candidate.id,
    category: candidate.category,
    owner: "gui",
    status: "legacy-to-remove",
    replacementRef: "action:daemon-local-state",
    removalSlice: "Onto-H",
    ref: "dec_7E44897ECDCAEF2B92EC66A260",
    reason: candidate.reason,
  });
  const assertRegistered = (rows, message) =>
    assert.deepEqual(
      rows.filter((row) => row.status !== "registered"),
      [],
      message,
    );
  assert.deepEqual(
    loadGateAllowlist("ontology-closure", { report: false }).candidates,
    [],
    "repo ontology-closure debt must be 0",
  );
  const guiAll = evaluateOntologyClosure({ rootDir: repoRoot, base: "HEAD" }).classified.filter((r) =>
    r.file.startsWith("packages/gui/"),
  );
  for (const cat of ["action", "judgment", "policy"]) {
    const rows = guiAll.filter((r) => r.category === cat);
    assert.ok(rows.length > 0, `packages/gui/${cat} must remain covered`);
    assertRegistered(rows, `packages/gui/${cat}`);
  }
  const mainActions = guiAll.filter((r) => r.category === "action" && r.file.startsWith("packages/gui/src/main/"));
  assert.ok(mainActions.length > 0, "GUI main actions must have registered coverage without freezing a count floor");
  assertRegistered(mainActions, "main actions must have no unregistered or legacy debt");
  assert.deepEqual(
    guiAll.filter((r) => r.category === "action" && r.declarationRef === "action:cli-local-effects"),
    [],
  );
  const decl = (frag) => mainActions.find((r) => r.id.includes(frag))?.declarationRef;
  assert.equal(decl("oidc-auth-ipc.ts#requireSuccessfulAuthReply:"), "action:rbac-bootstrap");
  assert.equal(decl("artifact-open-ipc.ts#openMaterializedCopy:"), "action:daemon-local-state");
  const snapshot = loadOntologyClosureSnapshot(repoRoot);
  for (const [file, snippet, sym] of [
    ["artifact-open-ipc.ts", "function undeclaredMainFs() { writeFileSync('/tmp/x', 'y'); }", "undeclaredMainFs"],
    ["ipc-handlers.ts", "function undeclaredMainIpc() { ipcMain.handle('h:m', () => {}); }", "undeclaredMainIpc"],
    ["oidc-auth-ipc.ts", "function undeclaredMainAuth() { dispatch(); }", "undeclaredMainAuth"],
  ]) {
    const target = `packages/gui/src/main/${file}`;
    const source = readFileSync(path.join(repoRoot, target), "utf8");
    const scanned = scanOntologyText(target, source);
    assert.deepEqual(audit(scanned, { snapshot }).findings, [], target);
    const removed = scanned.find((r) => r.category === "action");
    assert.ok(removed, target);
    const prunedSnapshot = {
      ...snapshot,
      actions: snapshot.actions.map((entry) =>
        entry.ontology
          ? {
              ...entry,
              ontology: {
                ...entry.ontology,
                sources: entry.ontology.sources.filter((s) => s.candidateId !== removed.id),
              },
            }
          : entry,
      ),
    };
    assert.deepEqual(
      audit(
        scanned.filter((r) => r.id !== removed.id),
        { snapshot: prunedSnapshot },
      ).findings,
      [],
      `${target}: legitimate removal of a registered main action must pass`,
    );
    const mutated = scanOntologyText(target, `${source}\n${snippet}\n`);
    const red = audit(mutated, { snapshot });
    assert.deepEqual(
      red.findings.map((f) => [f.code, f.symbol]),
      [["ONTOLOGY_ACTION_UNDECLARED", sym]],
      target,
    );
    const added = mutated.find((row) => row.id === red.findings[0].id);
    const growth = audit(mutated, { snapshot, baseline: [debt(added)], previous: [] }).findings;
    assert.equal(growth[0].code, "ONTOLOGY_BASELINE_GROWTH");
    const action = {
      kind: "daemon-local-state",
      ontology: { owner: "gui", sources: [{ candidateId: added.id, route: "daemon-local-state" }] },
    };
    assert.deepEqual(
      audit(mutated, { snapshot: { ...snapshot, actions: [...snapshot.actions, action] } }).findings,
      [],
      "newly registered main action must pass",
    );
  }
});

test("dec_88CAA23DE4907261D7ECB107ED/CH1: shardedAudit worker count stays within 16 GiB runner RAM budget", () => {
  const gib = 1024 ** 3;
  assert.equal(shardWorkerCount(4, Math.floor(15.62 * gib)), 2);
  assert.equal(shardWorkerCount(4, 16 * gib), 2);
  assert.equal(shardWorkerCount(4, 5 * gib), 1);
  assert.equal(shardWorkerCount(8, 22 * gib), 3);
  assert.equal(shardWorkerCount(8, 32 * gib), 4);
});

test("dec_88CAA23DE4907261D7ECB107ED/CH1: changedAuthorizationScope resolves named and typed dynamic imports through pure re-export barrels", () => {
  const texts = {
    "packages/daemon/src/server-leaf.ts": "export const openHost = () => {};",
    "packages/daemon/src/daemon-host/client/rpc.ts": "export const sendRpc = () => {};",
    "packages/daemon/src/daemon-host/client/index.ts": [
      'export { openHost } from "../server-leaf.ts";',
      'export { sendRpc } from "./rpc.ts";',
    ].join("\n"),
    "packages/gui/src/main/caller.ts": [
      "interface ClientShape { readonly sendRpc: () => void }",
      "export async function call() {",
      '  const c = await (import("@harness-anything/daemon/client") as Promise<ClientShape>);',
      "  return c.sendRpc();",
      "}",
    ].join("\n"),
  };
  const modules = new Map(
    Object.entries(texts).map(([file, text]) => [
      file,
      { sourceFile: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true) },
    ]),
  );
  const graph = {
    modules,
    importTarget({ file, from }) {
      if (from === "@harness-anything/daemon/client")
        return { file: "packages/daemon/src/daemon-host/client/index.ts" };
      if (from.startsWith(".")) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), from));
        return { file: modules.has(resolved) ? resolved : null };
      }
      return { file: null };
    },
  };
  const inputs = {
    descriptors: [
      { id: "server.write", actionKind: "server-write" },
      { id: "gui.write", actionKind: "gui-write" },
    ],
    constants: {
      actionDeclarations: [
        {
          kind: "server-write",
          ontology: {
            sources: [
              {
                candidateId: "action:packages/daemon:packages/daemon/src/server-leaf.ts#openHost:1",
                route: "server.write",
              },
            ],
          },
        },
        {
          kind: "gui-write",
          ontology: {
            sources: [
              { candidateId: "action:packages/gui:packages/gui/src/main/caller.ts#call:2", route: "gui.write" },
            ],
          },
        },
      ],
    },
  };
  const serverScope = changedAuthorizationScope(graph, inputs, ["packages/daemon/src/server-leaf.ts"]);
  assert.deepEqual([...serverScope.descriptorIds], ["server.write"]);
  const clientScope = changedAuthorizationScope(graph, inputs, ["packages/daemon/src/daemon-host/client/rpc.ts"]);
  assert.deepEqual([...clientScope.descriptorIds], ["gui.write"]);
});

// dec_AAEC26DBB6F23BDF80876ABB2C/CH5: center-settings preload Switchover v1 Slice 3 operations
// bind their owning governed actions and fail closed on mismatched routes or unknown operations.
test("dec_AAEC26DBB6F23BDF80876ABB2C/CH5: center-settings preload proves center-switch, promote-from-edge, and edge-local-state", () => {
  const centerPreload = "packages/gui/src/preload/center-settings-preload.ts";
  const centerContract = "packages/gui/src/api/center-settings-contract.ts";
  const centerFiles = [centerPreload, centerContract];
  const texts = Object.fromEntries(centerFiles.map((file) => [file, readFileSync(path.join(repoRoot, file), "utf8")]));
  const { rootDir } = makeRepo(texts);
  symlinkSync(realpathSync(path.join(repoRoot, "node_modules")), path.join(rootDir, "node_modules"), "dir");
  const graph = buildFlowGraph(rootDir, {
    anchorRoot: repoRoot,
    sourceFiles: [centerPreload],
    lexicalFiles: centerFiles,
  });
  activeGraphs.push(graph);
  const slice3Cases = [
    {
      fragment: "center-settings-preload.ts#centerSettingsPreloadApi.centerSwitch:",
      actionKind: "daemon-fleet-center-switch",
      route: "daemon-fleet-center-switch",
      wrongActionKind: "repository-read",
      wrongRoute: "edge-local-state",
      descriptorId: "daemon-fleet-center-switch",
      operationLiteral: 'operation: "center-switch"',
    },
    {
      fragment: "center-settings-preload.ts#centerSettingsPreloadApi.promoteFromEdge:",
      actionKind: "daemon-fleet-center-promote-from-edge",
      route: "daemon-fleet-center-promote-from-edge",
      wrongActionKind: "repository-read",
      wrongRoute: "edge-local-state",
      descriptorId: "daemon-fleet-center-promote-from-edge",
      operationLiteral: 'operation: "promote-from-edge"',
    },
    {
      fragment: "center-settings-preload.ts#centerSettingsPreloadApi.edgeLocalState:",
      actionKind: "repository-read",
      route: "edge-local-state",
      wrongActionKind: "daemon-fleet-center-switch",
      wrongRoute: "daemon-fleet-center-switch",
      descriptorId: null,
      operationLiteral: 'operation: "edge-local-state"',
    },
  ];
  for (const entry of slice3Cases) {
    const action = inputs.constants.actionDeclarations.find((candidate) => candidate.kind === entry.actionKind);
    const wrongAction = inputs.constants.actionDeclarations.find(
      (candidate) => candidate.kind === entry.wrongActionKind,
    );
    assert.ok(action, entry.actionKind);
    assert.ok(wrongAction, entry.wrongActionKind);
    const source = action.ontology?.sources?.find((candidate) => candidate.candidateId?.includes(entry.fragment));
    assert.ok(source, entry.fragment);
    const node = sourceWitnesses(graph, [source]).get(source.candidateId);
    assert.ok(node, source.candidateId);
    assert.ok(clientEntryEvidence(graph, node, source, action, inputs.descriptors), `${entry.fragment} positive proof`);
    assert.equal(
      clientEntryEvidence(graph, node, { ...source, route: entry.wrongRoute }, wrongAction, inputs.descriptors),
      null,
      `${entry.fragment} must fail closed on wrong action/route`,
    );
    if (entry.descriptorId !== null) {
      assert.equal(
        clientEntryEvidence(
          graph,
          node,
          source,
          action,
          inputs.descriptors.filter((descriptor) => descriptor.id !== entry.descriptorId),
        ),
        null,
        `${entry.fragment} must fail closed when owning descriptor is missing`,
      );
    }
    const mutatedPreloadText = replaceSourceOnce(
      readFileSync(path.join(repoRoot, centerPreload), "utf8"),
      entry.operationLiteral,
      'operation: "unmapped-center-op"',
    );
    const mutatedCandidate = scanOntologyText(centerPreload, mutatedPreloadText).find((candidate) =>
      candidate.id.includes(entry.fragment),
    );
    assert.ok(mutatedCandidate, `${entry.fragment} mutated candidate`);
    const mutatedSource = { ...source, candidateId: mutatedCandidate.id };
    const mutatedGraph = graph.withSourceOverrides(new Map([[centerPreload, mutatedPreloadText]]));
    activeGraphs.push(mutatedGraph);
    const mutatedNode = sourceWitnesses(mutatedGraph, [mutatedSource]).get(mutatedSource.candidateId);
    assert.ok(mutatedNode, `${entry.fragment} mutated witness`);
    assert.equal(
      clientEntryEvidence(mutatedGraph, mutatedNode, mutatedSource, action, inputs.descriptors),
      null,
      `${entry.fragment} must fail closed on unmapped operation`,
    );
  }
});
