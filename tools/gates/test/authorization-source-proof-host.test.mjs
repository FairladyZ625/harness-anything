// harness-test-tier: contract
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  delegatedServiceEntryEvidence,
  hostServiceEntryEvidence,
  hostServiceEntryRequired,
  sourceWitnesses,
} from "../authorization-source-proof.mjs";
import { replaceSourceOnce } from "./helpers.mjs";
import { baselineAuthorizationInputs, baselineFlowGraph, replacedSourceGraph } from "./authorization-baseline.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

test("a delegated service entry still needs its own route, reachability and green denial trace", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "access-manage"),
    source = action.ontology.sources.find((entry) => entry.candidateId.endsWith("1950b6d7d109682e53f67218cfc6d731")),
    graph = baselineFlowGraph(),
    node = sourceWitnesses(graph, [source]).get(source.candidateId),
    descriptor = inputs.descriptors.find((row) => row.id === source.route),
    route = { id: source.route, kind: action.kind, ok: true };

  assert.ok(delegatedServiceEntryEvidence(graph, node, source, action, descriptor, route, { seen: true, ok: true }));
  assert.equal(delegatedServiceEntryEvidence(graph, node, source, action, descriptor, route, { seen: false }), null);
  assert.equal(
    delegatedServiceEntryEvidence(graph, node, source, action, descriptor, route, { seen: true, ok: false }),
    null,
  );
  assert.equal(delegatedServiceEntryEvidence(graph, node, source, action, descriptor, route, undefined), null);
  assert.equal(
    delegatedServiceEntryEvidence(graph, node, source, action, descriptor, { ...route, ok: false }, { seen: true }),
    null,
  );
  assert.equal(
    delegatedServiceEntryEvidence(
      graph,
      node,
      source,
      action,
      descriptor,
      { ...route, kind: "task-delete" },
      { seen: true },
    ),
    null,
  );
});

test("runtime host service entries carry the existing action and witness checks", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "runtime-run"),
    sources = action.ontology.sources.filter((entry) =>
      ["5d4b654eeb40831ab2116e6b60b4aacc", "e4658bef15e769118f6f44bbdb3feb35"].some((id) =>
        entry.candidateId.endsWith(id),
      ),
    ),
    graph = baselineFlowGraph(),
    nodes = sourceWitnesses(graph, sources),
    route = { id: "runtime-run", kind: "runtime-run", ok: true };

  assert.equal(sources.length, 2);
  for (const source of sources) {
    const node = nodes.get(source.candidateId);
    assert.ok(hostServiceEntryEvidence(graph, node, source, action, route), source.candidateId);
    assert.equal(hostServiceEntryEvidence(graph, node, source, action, { ...route, ok: false }), null);
  }
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1: these facade calls retain their business action owners.
test("forwarding and local RBAC facades require their typed, registered service entries", async () => {
  const inputs = await baselineAuthorizationInputs(),
    file = "packages/daemon/src/daemon-host/daemon-host-open.ts";
  for (const [kind, ids] of [
    ["runtime-run", ["2b8047b354430909dfe3b369f1ef375a"]],
    [
      "rbac-bootstrap",
      [
        "85833909ab835513f6a37d3d00ce0f77",
        "033286848d57f3b00203615ef676d2c8",
        "85833909ab835513f6a37d3d00ce0f77:2",
        "97ac26b82a689aef98ce00ee87bc497b",
      ],
    ],
  ]) {
    const action = inputs.constants.actionDeclarations.find((entry) => entry.kind === kind),
      graph = baselineFlowGraph(),
      witnesses = sourceWitnesses(graph, action.ontology.sources),
      route = { id: kind, kind, ok: true };
    for (const id of ids) {
      const source = action.ontology.sources.find((entry) => entry.candidateId.endsWith(`:${id}`)),
        node = witnesses.get(source.candidateId);
      assert.ok(node, id);
      assert.ok(hostServiceEntryEvidence(graph, node, source, action, route), id);
      assert.equal(hostServiceEntryEvidence(graph, node, source, action, { ...route, ok: false }), null);
      assert.equal(hostServiceEntryEvidence(graph, node, { ...source, route: "task-delete" }, action, route), null);
      assert.equal(hostServiceEntryEvidence(graph, node, source, { ...action, kind: "task-delete" }, route), null);
      const detached = replacedSourceGraph(
          file,
          kind === "runtime-run"
            ? "runRuntime: async (value, requestAuth, operation) =>"
            : "manageRbac: (request, auth) => {\n      localOnly(auth);",
          kind === "runtime-run"
            ? "detachedRuntime: async (value, requestAuth, operation) =>"
            : "manageRbac: (request, auth) => {\n      void auth;",
        ),
        detachedWitnesses = sourceWitnesses(detached, [source]),
        detachedNode =
          detachedWitnesses.get(source.candidateId) ??
          [...detachedWitnesses.values()].find((node) => node.expression.getText() === "runtime.run");
      assert.ok(detachedNode);
      assert.equal(hostServiceEntryEvidence(detached, detachedNode, source, action, route), null);
    }
  }
});

test("host service evidence requires an unconditional guard and the typed ingress receiver", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "runtime-run"),
    source = action.ontology.sources.find((entry) => entry.candidateId.endsWith("e4658bef15e769118f6f44bbdb3feb35")),
    file = "packages/daemon/src/daemon-host/daemon-host-runtime-api.ts",
    route = { id: action.kind, kind: action.kind, ok: true },
    mutations = [
      [
        '    runtimeIngress: async (repoId, action, auth) => {\n      context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);\n      await context.attemptHostRecovery(repoId);',
        '    runtimeIngress: async (repoId, action, auth) => {\n      if (false) context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);\n      await context.attemptHostRecovery(repoId);',
      ],
      [
        '    runtimeIngress: async (repoId, action, auth) => {\n      context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);\n      await context.attemptHostRecovery(repoId);',
        `    runtimeIngress: async (repoId, action, auth) => {
      try {
        context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);
      } catch {
        // A swallowed denial cannot authorize the later effect.
      }
      await context.attemptHostRecovery(repoId);`,
      ],
      [
        '    runtimeIngress: async (repoId, action, auth) => {\n      context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);\n      await context.attemptHostRecovery(repoId);',
        '    runtimeIngress: async (repoId, action, auth) => {\n      context.requireHostMode(repoId, commandDescriptorForAction("task-delete"), auth);\n      await context.attemptHostRecovery(repoId);',
      ],
      [
        '    runtimeIngress: async (repoId, action, auth) => {\n      context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);\n      await context.attemptHostRecovery(repoId);',
        '    runtimeIngress: async (repoId, action, auth) => {\n      return context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);\n      await context.attemptHostRecovery(repoId);',
      ],
      ["cell.runtimeIngress(", "untrusted.runtimeIngress("],
    ];
  for (const [from, to] of mutations) {
    const graph = replacedSourceGraph(file, from, to),
      node = sourceWitnesses(graph, [source]).get(source.candidateId);
    assert.ok(node);
    assert.equal(hostServiceEntryEvidence(graph, node, source, action, route), null);
    assert.equal(hostServiceEntryRequired(graph, node, action), true);
  }
  const guard = 'context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);',
    ingress = `runtimeIngress: async (repoId, action, auth) => {\n      ${guard}`;
  for (const replacement of [
    `false && ${guard}`,
    `true || ${guard}`,
    `({}) ?? ${guard}`,
    guard.replace("requireHostMode(", "requireHostMode?.("),
    guard.replace("context.", "untrusted."),
  ]) {
    const graph = replacedSourceGraph(file, ingress, ingress.replace(guard, replacement)),
      node = sourceWitnesses(graph, [source]).get(source.candidateId);
    assert.ok(node);
    assert.equal(hostServiceEntryEvidence(graph, node, source, action, route), null, replacement);
  }

  const witness = action.ontology.sources.find((entry) =>
      entry.candidateId.endsWith("5d4b654eeb40831ab2116e6b60b4aacc"),
    ),
    graph = replacedSourceGraph(
      "packages/daemon/src/daemon-host/daemon-host-control-api.ts",
      "witness = cell.runtime.bindWitness(token)",
      "witness = untrusted.bindWitness(token)",
    ),
    node = sourceWitnesses(graph, [witness]).get(witness.candidateId);
  assert.ok(node);
  assert.equal(hostServiceEntryEvidence(graph, node, witness, action, route), null);
});

test("RBAC service callbacks cannot detach from their actual authority or become an uncalled closure", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "rbac-bootstrap"),
    route = { id: action.kind, kind: action.kind, ok: true },
    file = "packages/daemon/src/daemon-host/daemon-host-open.ts";
  for (const [id, from, to] of [
    [
      "033286848d57f3b00203615ef676d2c8",
      "return oidc.configureAuthority(() => managedRbac.run(request, ownerRecovery), loginTarget, {",
      "return ((operation, ..._ignored) => Promise.resolve().then(operation))(() => managedRbac.run(request, ownerRecovery), loginTarget, {",
    ],
    [
      "85833909ab835513f6a37d3d00ce0f77:2",
      'return requireAuthorizedHostAction({\n          kind: "rbac-bootstrap",',
      'return requireAuthorizedHostAction({\n          kind: "task-delete",\n          reason: "rbac-bootstrap",',
    ],
    [
      "97ac26b82a689aef98ce00ee87bc497b",
      "return oidc.complete(request.code, request.state);",
      "return (() => oidc.complete(request.code, request.state));",
    ],
  ]) {
    const source = action.ontology.sources.find((entry) => entry.candidateId.endsWith(`:${id}`)),
      graph = replacedSourceGraph(file, from, to),
      witnesses = sourceWitnesses(graph, [source]),
      node =
        witnesses.get(source.candidateId) ??
        [...witnesses.values()].find((node) => node.expression.getText() === "oidc.complete");
    assert.ok(node, id);
    assert.equal(hostServiceEntryEvidence(graph, node, source, action, route), null, id);
  }
});

test("RBAC evidence uses the effective top-level authorization kind", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "rbac-bootstrap"),
    source = action.ontology.sources.find((entry) => entry.candidateId.endsWith(":85833909ab835513f6a37d3d00ce0f77:2")),
    file = "packages/daemon/src/daemon-host/daemon-host-open.ts",
    route = { id: action.kind, kind: action.kind, ok: true },
    mutations = [
      [
        'return requireAuthorizedHostAction({\n          kind: "rbac-bootstrap",',
        'return requireAuthorizedHostAction({\n          metadata: { kind: "rbac-bootstrap" },\n          kind: "task-delete",',
      ],
      [
        'return requireAuthorizedHostAction({\n          kind: "rbac-bootstrap",',
        'return requireAuthorizedHostAction({\n          kind: "rbac-bootstrap",\n          ...(request.operation === "bootstrap" ? { kind: "task-delete" } : {}),',
      ],
      [
        'return requireAuthorizedHostAction({\n          kind: "rbac-bootstrap",',
        'return requireAuthorizedHostAction({\n          kind: "rbac-bootstrap",\n          ["kind"]: "task-delete",',
      ],
      [
        'return requireAuthorizedHostAction({\n          kind: "rbac-bootstrap",',
        'return requireAuthorizedHostAction({\n          kind: "rbac-bootstrap",\n          get kind() { return "task-delete"; },',
      ],
    ];
  for (const [from, to] of mutations) {
    const graph = replacedSourceGraph(file, from, to),
      node = sourceWitnesses(graph, [source]).get(source.candidateId);
    assert.ok(node);
    assert.equal(hostServiceEntryEvidence(graph, node, source, action, route), null);
  }
});

test("a typed authority service must actually invoke the registered lifecycle callback", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "rbac-bootstrap"),
    source = action.ontology.sources.find((entry) => entry.candidateId.endsWith(":85833909ab835513f6a37d3d00ce0f77")),
    graph = replacedSourceGraph(
      "packages/authorization/src/keycloak/oidc-session-service.ts",
      "const result = await operation(),",
      "const result = undefined as unknown as T,",
    ),
    node = sourceWitnesses(graph, [source]).get(source.candidateId);
  assert.ok(node);
  assert.equal(
    hostServiceEntryEvidence(graph, node, source, action, { id: action.kind, kind: action.kind, ok: true }),
    null,
  );
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1: the host guard must authorize the effect's own scope.
test("host authority binds repository and authentication to the ingress and witness issuer", async () => {
  const inputs = await baselineAuthorizationInputs(),
    action = inputs.constants.actionDeclarations.find((entry) => entry.kind === "runtime-run"),
    route = { id: action.kind, kind: action.kind, ok: true };
  for (const [id, file, member, topology] of [
    [
      "e4658bef15e769118f6f44bbdb3feb35",
      "daemon-host-runtime-api.ts",
      "runtimeIngress",
      'commandDescriptorForAction("runtime-run")',
    ],
    [
      "5d4b654eeb40831ab2116e6b60b4aacc",
      "daemon-host-control-api.ts",
      "issueRuntimeWitness",
      "ledgerWriteCommandTopology",
    ],
  ]) {
    const source = action.ontology.sources.find((entry) => entry.candidateId.endsWith(id)),
      target = `packages/daemon/src/daemon-host/${file}`,
      original = baselineFlowGraph(),
      node = sourceWitnesses(original, [source]).get(source.candidateId),
      text = readFileSync(path.join(repoRoot, target), "utf8"),
      start = text.indexOf(`    ${member}: async (`),
      body = text.slice(start, text.indexOf("\n    },", start) + "\n    },".length),
      guard = `context.requireHostMode(repoId, ${topology}, auth);`;
    assert.ok(start >= 0 && body.includes(guard));
    assert.ok(hostServiceEntryEvidence(original, node, source, action, route));
    const cases = [
      [guard, `context.requireHostMode("another-repository", ${topology}, auth);`],
      [guard, `context.requireHostMode(repoId, ${topology}, { ...auth, nodePrincipal: undefined });`],
      [
        "context.requiredCell(context.cells, context.warming, context.unavailable, repoId)",
        'context.requiredCell(context.cells, context.warming, context.unavailable, "another-repository")',
      ],
      ["cell.status().rootDir, auth", "cell.status().rootDir, { ...auth, nodePrincipal: undefined }"],
      ["cell.status().rootDir, auth", '"/another-repository", auth'],
      [guard, guard + '\n      repoId = "another-repository";'],
    ];
    if (member === "runtimeIngress") cases.push(["auth, undefined, repoId)", 'auth, undefined, "another-repository")']);
    else {
      cases.push(["source: serverBinding.source", 'source: "local"']);
      cases.push([
        guard,
        `if (auth.nodePrincipal) return context.requiredCell(context.cells, context.warming, context.unavailable, repoId).runtime.issueWitnessToken(runtimeSessionId, { principalId: "another-person", source: "local" });\n      ${guard}`,
      ]);
    }
    for (const [from, to] of cases) {
      const graph = replacedSourceGraph(target, body, replaceSourceOnce(body, from, to, target)),
        witness = sourceWitnesses(graph, [source]).get(source.candidateId);
      assert.ok(witness);
      assert.equal(hostServiceEntryEvidence(graph, witness, source, action, route), null, to);
    }
  }
});
