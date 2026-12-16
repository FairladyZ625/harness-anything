// harness-test-tier: contract
import assert from "node:assert/strict";
import test from "node:test";
import { allDaemonProtocolMethods } from "../src/daemon-host/protocol/daemon-protocol-commands.ts";
import {
  assertDaemonRpcRouting,
  daemonRpcCommandTopology,
  daemonRpcRoutingDeclarations,
} from "../src/daemon-host/rpc-command-routing.ts";
import { createDaemonHostRuntimeApi } from "../src/daemon-host/daemon-host-runtime-api.ts";
import { actionDeclarations, getExecutableEntityAction } from "@harness-anything/kernel";
import { isFleetTaskAction, parseFleetFrame } from "../src/daemon-host/fleet/command-protocol.ts";
import {
  commandDescriptorForAction,
  daemonProtocolCommands,
  repoCellExecutionForAction,
} from "../src/daemon-host/protocol/daemon-protocol-commands.ts";
import { observeTailReadMethod } from "../src/daemon-host/protocol/daemon-protocol-observe-tail-read.ts";
import { daemonRepoModeWords } from "../src/daemon-host/protocol/daemon-protocol-vocabulary.ts";
import {
  admitRepoMode,
  builtinOccurrenceCommandTopology,
  entityActionCommandTopology,
} from "../src/daemon-host/repo-mode.ts";

const localSource = "local" as const;
const nodeSource = { kind: "node", nodeId: "edge-one" } as const;
const admissionRoutes = new Set(["direct", "via-node", "via-center-forward", "edge-replica", "rejected"]);

function assertAdmissionDeclared(command: { readonly id: string; readonly admission: object }) {
  assert.deepEqual(Object.keys(command.admission).sort(), [...daemonRepoModeWords].sort(), command.id);
}

test("admission coverage rejects a new write command missing its edge decision", () => {
  const command = {
    id: "new-write",
    admission: { local: "direct", "remote-proxy": "rejected", "remote-center": "direct" },
  };
  assert.throws(() => assertAdmissionDeclared(command), assert.AssertionError);
  assertAdmissionDeclared({ ...command, admission: { ...command.admission, "remote-edge": "rejected" } });
});

test("fleet declaration writes carry values and cannot ask the center to read a source path", () => {
  for (const kind of ["agent-install", "squad-install"]) {
    const action = { kind, declaration: { schema: `${kind.split("-")[0]}-declaration/v1` } };
    assert.equal(isFleetTaskAction(action), true, kind);
    assert.equal(isFleetTaskAction({ kind, packageSource: "/center/private.json" }), false, kind);
    assert.equal(isFleetTaskAction({ ...action, packageSource: "/center/private.json" }), false, kind);
    assert.equal(isFleetTaskAction({ ...action, actor: { personId: "spoofed" } }), false, kind);
  }
});

test("fleet task create carries the work-create plan policy as a declared boolean", () => {
  const action = {
    kind: "task-create",
    title: "Edge work",
    decisionRef: "dec_51BE0FEB9A078031D052101951",
    presetId: "create-work",
    taskClass: "work",
    requirePlan: true,
    plan: "# Edge work\n",
  };
  assert.equal(isFleetTaskAction(action), true);
  assert.equal(isFleetTaskAction({ ...action, requirePlan: "true" }), false);
});

test("a closed fleet task frame names the undeclared action field it rejects", () => {
  assert.throws(
    () =>
      parseFleetFrame({
        schema: "fleet.task.command/v1",
        messageId: "frame-one",
        writerEpoch: 1,
        opId: "op-one",
        repoId: "repo-one",
        taskId: null,
        action: { kind: "task-create", title: "Edge work", undeclaredField: true },
        docChanges: [],
        mirrorBaseCut: null,
      }),
    /action field undeclaredField is not declared for task-create/u,
  );
});

test("fleet forwarded writes use their declared entity identity", () => {
  for (const action of [
    { kind: "agent-delete", agentId: "worker", reason: "Remove worker.", expectedVersion: 1 },
    { kind: "agent-retire", agentId: "worker", reason: "Retire worker." },
    { kind: "squad-delete", squadId: "team", reason: "Remove team.", expectedVersion: 1 },
    { kind: "vertical-kind-publish-schema", kindId: "software/document", attributes: {}, expectedVersion: 1 },
    { kind: "vertical-kind-retire", kindId: "software/document", reason: "Retire kind.", expectedVersion: 1 },
    {
      kind: "entity-update",
      entityKind: "software/document",
      entityId: "doc-one",
      title: "Update",
      expectedVersion: 1,
    },
    {
      kind: "entity-delete",
      entityKind: "software/document",
      entityId: "doc-one",
      reason: "Delete.",
      expectedVersion: 1,
    },
    {
      kind: "entity-archive",
      entityKind: "software/document",
      entityId: "doc-one",
      reason: "Archive.",
      expectedVersion: 1,
    },
  ]) {
    assert.equal(isFleetTaskAction(action), true, action.kind);
    const spoofed = { ...action, actor: { personId: "spoofed" } };
    assert.equal(isFleetTaskAction(spoofed), false, action.kind);
  }
});

test("authored fleet payloads retain domain fields without accepting source paths or actor claims", () => {
  const actions = [
    { kind: "fact-reclassify", factId: "F-0000EDGE", domainTypes: ["closeout"], rationale: "Verified classification." },
    { kind: "fact-archive", factId: "F-0000EDGE", reason: "Archive." },
    { kind: "fact-archive", factIds: ["F-0000EDGE"], reason: "Batch archive." },
    { kind: "fact-unarchive", factId: "F-0000EDGE", reason: "Restore." },
    {
      kind: "decision-propose",
      title: "Edge proposal",
      question: "Single writer?",
      riskTier: "low",
      urgency: "medium",
      decisionClass: "ordinary",
      chosen: [{ id: "CH1", text: "Center" }],
      rejected: [],
      claims: [],
      body: "Authored prose",
    },
    { kind: "decision-accept", decisionId: "dec_edge", rationale: "Approved.", judgmentOnlyRationale: null },
    { kind: "decision-reject", decisionId: "dec_edge", reason: "Reject the proposal." },
    { kind: "decision-defer", decisionId: "dec_edge", reason: "Defer the proposal." },
    {
      kind: "decision-amend",
      decisionId: "dec_edge",
      reason: "Clarify.",
      sets: [],
      appends: [],
      fulfillments: [],
      standingPolicy: false,
    },
    { kind: "decision-claim-add", decisionId: "dec_edge", claimId: "C1", text: "One writer.", loadBearing: false },
    { kind: "decision-claim-fulfill", decisionId: "dec_edge", claimId: "C1", mode: "evidenced" },
    {
      kind: "decision-review",
      decisionId: "dec_edge",
      reviewId: "review-edge",
      reviewContentDigest: `sha256:${"a".repeat(64)}`,
      verdict: "approved",
      reason: "Independently checked.",
      findings: [],
      evidenceChecked: [],
      reportRef: "decisions/decision-dec_edge/artifacts/reports/edge.md",
    },
    {
      kind: "decision-respond-review",
      decisionId: "dec_edge",
      responses: [
        {
          reviewId: "review-edge",
          findingId: "G1",
          disposition: "adopt",
          rationale: "Corrected.",
          amendmentRef: "decision-amend:clarify",
        },
      ],
    },
    {
      kind: "decision-override-review",
      decisionId: "dec_edge",
      reviewContentDigest: `sha256:${"a".repeat(64)}`,
      reviewIds: ["review-edge"],
      reason: "Owner approved the tradeoff.",
    },
  ];
  for (const action of actions) {
    assert.equal(isFleetTaskAction(action), true, action.kind);
    assert.equal(isFleetTaskAction({ ...action, actor: { principal: { personId: "spoofed" } } }), false, action.kind);
    assert.equal(isFleetTaskAction({ ...action, fromFile: "/center/private.json" }), false, action.kind);
    assert.equal(isFleetTaskAction({ ...action, bodyFile: "/center/private.md" }), false, action.kind);
  }
});

test("forwarded command positional tokens name their canonical payload field", () => {
  for (const command of daemonProtocolCommands) {
    if (command.admission["remote-edge"] !== "via-center-forward" || !("positional" in command)) continue;
    const token = command.syntaxPath.find((part) => /^<[a-z][a-z0-9-]*>$/u.test(part));
    if (!token) continue;
    // `command.positional` is the canonical payload field. Syntax tokens may use a
    // shorter CLI spelling (for example `script run <id>` maps to `scriptId`).
    assert.equal(typeof command.positional, "string", command.id);
  }
});

test("compiled entity writes retain the edge route declared by their canonical action", () => {
  let checked = 0;
  for (const command of daemonProtocolCommands) {
    const action = getExecutableEntityAction("actionKind" in command ? command.actionKind : command.id);
    if (action?.execution?.implementation !== "compiled-event" || action.execution.topology !== "center-forward-write")
      continue;
    checked += 1;
    assert.equal(command.admission["remote-edge"], "via-center-forward", command.id);
  }
  assert.ok(checked > 0);
});

test("all daemon commands close every repo-mode admission cell", () => {
  let cells = 0;
  for (const command of daemonProtocolCommands) {
    assertAdmissionDeclared(command);
    for (const mode of daemonRepoModeWords) {
      cells += 1;
      const route = command.admission[mode];
      assert.equal(admissionRoutes.has(route), true, `${command.id} ${mode} ${route}`);
      const direct = admitRepoMode(mode, command, localSource),
        assigned = admitRepoMode(mode, command, nodeSource);
      if (route === "direct") {
        assert.equal(direct.ok, true, `${command.id} ${mode} direct fixture`);
      } else if (route === "via-node") {
        assert.equal(direct.ok, false, `${command.id} ${mode} requires assignment`);
        assert.equal(assigned.ok, true, `${command.id} ${mode} assignment fixture`);
      } else if (route === "edge-replica") {
        assert.equal(direct.ok, true, `${command.id} ${mode} is answered by the edge cell from its replica`);
        assert.equal(assigned.ok, false, `${command.id} ${mode} is never executed for an assignment`);
      } else if (route === "via-center-forward") {
        assert.equal(direct.ok, false, `${command.id} ${mode} forwards instead of executing locally`);
        assert.equal(direct.nextAction, direct.code, command.id);
      } else {
        assert.equal(direct.ok, false, `${command.id} ${mode} explicitly rejected`);
        assert.equal(assigned.ok, false, `${command.id} ${mode} explicitly rejected for assignments`);
      }
    }
  }
  assert.equal(cells, daemonProtocolCommands.length * daemonRepoModeWords.length);
});

test("legacy repo reads have no descriptor left on the serialized write method", () => {
  const legacyReadIds = ["task-list", "task-show", "doc-status", "settings-read"];
  for (const command of daemonProtocolCommands)
    if (command.commandClass === "repo-read") assert.notEqual(command.method, "repo.task.run", command.id);
  for (const id of legacyReadIds)
    assert.equal(daemonProtocolCommands.find((command) => command.id === id)?.method, "repo.task.read", id);
});

test("RepoCell execution context is declared independently from read authorization", () => {
  const byId = new Map(daemonProtocolCommands.map((command) => [command.id, command]));
  for (const id of ["doctor-health", "preset-list"]) {
    assert.equal(byId.get(id)?.commandClass, "repo-read", id);
    assert.equal(byId.get(id)?.repoCellExecution, "writer", id);
  }
  // Replica reads and non-waiting canonical receipts execute through the independent query pool.
  for (const id of ["task-list", "task-show", "agent-list", "doc-status", "receipt-show"])
    assert.equal(byId.get(id)?.repoCellExecution, "query-only", id);
  for (const command of daemonProtocolCommands)
    if (command.commandClass !== "repo-read")
      assert.equal(
        repoCellExecutionForAction("actionKind" in command ? command.actionKind : command.id),
        "writer",
        command.id,
      );
});

test("observe.tail declares direct admission and named source residency for every tail kind", () => {
  const command = observeTailReadMethod;
  assert.deepEqual(command.admission, {
    local: "direct",
    "remote-proxy": "rejected",
    "remote-center": "direct",
    "remote-edge": "direct",
  });
  assert.deepEqual(command.residency, {
    events: "projection",
    "repo-log": "runtime-local",
    "daemon-log": "runtime-local",
    lifecycle: "runtime-local",
    dispatch: "runtime-local",
  });
  for (const mode of daemonRepoModeWords)
    assert.equal(
      admitRepoMode(mode, command, localSource).ok,
      mode !== "remote-proxy",
      `observe.tail ${mode} ${mode === "remote-proxy" ? "rejected locally" : "direct"} fixture`,
    );
});

test("Schedule descriptors derive all three mode routes without a CLI mode branch", () => {
  const byId = new Map(daemonProtocolCommands.map((command) => [command.id, command]));
  for (const id of [
    "schedule-create",
    "schedule-update",
    "schedule-delete",
    "schedule-enable",
    "schedule-disable",
    "schedule-settle",
  ])
    assert.deepEqual(byId.get(id)?.admission, {
      local: "direct",
      "remote-proxy": "rejected",
      "remote-center": "direct",
      "remote-edge": "via-center-forward",
    });
  for (const id of ["schedule-list", "schedule-runs", "schedule-show"])
    assert.deepEqual(byId.get(id)?.admission, {
      local: "direct",
      "remote-proxy": "rejected",
      "remote-center": "direct",
      "remote-edge": "edge-replica",
    });
  assert.deepEqual(byId.get("schedule-run-now")?.admission, {
    local: "direct",
    "remote-proxy": "rejected",
    "remote-center": "via-node",
    "remote-edge": "direct",
  });
  assert.equal(admitRepoMode("remote-center", byId.get("schedule-run-now")!, localSource).ok, false);
  assert.equal(admitRepoMode("remote-center", byId.get("schedule-run-now")!, nodeSource).ok, true);
});

test("the center admits its own local source on every ledger write an edge cannot run itself", () => {
  let ledgerWrites = 0;
  for (const command of daemonProtocolCommands) {
    if (command.commandClass !== "repo-write") continue;
    // Publish, materialize, local KB mounts/publish, and host-local runtime auth live on the host;
    // none forwards local bytes or mutates the repository ledger.
    if (
      command.id === "task-push" ||
      command.id === "doc-materialize" ||
      command.id === "kb-mount" ||
      command.id === "kb-publish" ||
      command.id === "runtime-instance-login" ||
      command.id === "runtime-instance-logout"
    ) {
      assert.deepEqual(command.admission, {
        local: "direct",
        "remote-proxy": "rejected",
        "remote-center": "direct",
        "remote-edge": "direct",
      });
      for (const source of [localSource, nodeSource]) {
        assert.equal(admitRepoMode("remote-center", command, source).ok, true, command.id);
        assert.equal(admitRepoMode("remote-edge", command, source).ok, source === localSource, command.id);
        assert.equal(admitRepoMode("remote-proxy", command, source).ok, false, command.id);
      }
      continue;
    }
    const runsOnEdge = command.admission["remote-edge"] === "direct";
    // Only runtime-local execution keeps the center on assignment ingress; a ledger write that an
    // edge cannot execute itself must have a center entrance, or nobody in the topology can run it.
    assert.equal(command.admission["remote-center"], runsOnEdge ? "via-node" : "direct", command.id);
    if (runsOnEdge) continue;
    ledgerWrites += 1;
    assert.equal(admitRepoMode("remote-center", command, localSource).ok, true, command.id);
    assert.equal(admitRepoMode("remote-center", command, nodeSource).ok, true, command.id);
    assert.equal(admitRepoMode("remote-edge", command, localSource).ok, false, command.id);
    assert.equal(admitRepoMode("remote-proxy", command, localSource).ok, false, command.id);
  }
  assert.ok(ledgerWrites > 0);
});

test("a builtin occurrence resolves the center to its own executor and moves no other cell", () => {
  let resolved = 0;
  for (const command of daemonProtocolCommands) {
    assert.equal(builtinOccurrenceCommandTopology(command, false), command, command.id);
    const builtin = builtinOccurrenceCommandTopology(command, true);
    if (command.admission["remote-center"] !== "via-node") {
      assert.equal(builtin, command, command.id);
      continue;
    }
    resolved += 1;
    assert.deepEqual(builtin.admission, { ...command.admission, "remote-center": "direct" }, command.id);
    assert.equal(admitRepoMode("remote-center", builtin, localSource).ok, true, command.id);
    // The declared route is what host admission reads: a transport source on the center still
    // needs assignment ingress, so only the daemon's own scheduler reaches the resolved route.
    assert.equal(admitRepoMode("remote-center", command, localSource).ok, false, command.id);
  }
  assert.ok(resolved > 0);
});

test("the center admits review adjudication and no edge or proxy executes it locally", () => {
  const arbiterCommands = daemonProtocolCommands.filter((command) => command.commandClass === "arbiter");
  assert.deepEqual(arbiterCommands.map(({ id }) => id).sort(), [
    "decision-override-review",
    "decision-reject",
    "decision-review",
    "task-review-execution",
  ]);
  for (const command of arbiterCommands) {
    assert.equal(command.admission["remote-center"], "direct", command.id);
    assert.equal(admitRepoMode("remote-center", command, localSource).ok, true, command.id);
    assert.equal(admitRepoMode("remote-edge", command, localSource).ok, false, command.id);
    assert.equal(admitRepoMode("remote-edge", command, nodeSource).ok, false, command.id);
    assert.equal(admitRepoMode("remote-proxy", command, localSource).ok, false, command.id);
  }
  // Adjudication still runs only at the center. Its edge declaration selects the
  // center-forward ingress so the center can enforce arbiter scope and review
  // independence instead of rejecting the request at the replica.
  assert.deepEqual(arbiterCommands.map(({ id, admission }) => [id, admission["remote-edge"]]).sort(), [
    ["decision-override-review", "via-center-forward"],
    ["decision-reject", "via-center-forward"],
    ["decision-review", "via-center-forward"],
    ["task-review-execution", "via-center-forward"],
  ]);
});

test("Settings CLI read uses the common read topology while update forwards from edge", () => {
  const byId = new Map(daemonProtocolCommands.map((command) => [command.id, command]));
  assert.deepEqual(byId.get("settings-read")?.admission, {
    local: "direct",
    "remote-proxy": "rejected",
    "remote-center": "direct",
    "remote-edge": "edge-replica",
  });
  assert.deepEqual(byId.get("settings-update")?.admission, {
    local: "direct",
    "remote-proxy": "rejected",
    "remote-center": "direct",
    "remote-edge": "via-center-forward",
  });
  assert.equal(byId.get("settings-read")?.commandClass, "repo-read");
  assert.equal(byId.get("settings-update")?.commandClass, "repo-write");
});

test("todo reads use the edge replica like other repository query-only reads", () => {
  const byId = new Map(daemonProtocolCommands.map((command) => [command.id, command]));
  for (const id of ["todo-list", "todo-show"]) {
    const command = byId.get(id);
    assert.equal(command?.commandClass, "repo-read", id);
    assert.equal(command?.admission["remote-edge"], "edge-replica", id);
    assert.equal(command?.repoCellExecution, "query-only", id);
  }
});

test("Artifact import forwards edge observations into the center single-writer queue", () => {
  const command = daemonProtocolCommands.find(({ id }) => id === "entity-import");
  assert.deepEqual(command?.admission, {
    local: "direct",
    "remote-proxy": "rejected",
    "remote-center": "direct",
    "remote-edge": "via-center-forward",
  });
  assert.equal(command?.commandClass, "repo-write");
  const squadMigration = daemonProtocolCommands.find(({ id }) => id === "entity-migrate-squads");
  assert.equal(squadMigration, undefined, "in-place Squad migration has no live command descriptor");
});

test("Settings locale-only updates use local admission while repository fields keep center routing", () => {
  const descriptor = new Map(daemonProtocolCommands.map((command) => [command.id, command])).get("settings-update")!;
  assert.deepEqual(entityActionCommandTopology(descriptor, { kind: "settings-update", locale: "zh-CN" }).admission, {
    local: "direct",
    "remote-proxy": "rejected",
    "remote-center": "direct",
    "remote-edge": "direct",
  });
  assert.deepEqual(
    entityActionCommandTopology(descriptor, { kind: "settings-update", defaultPreset: "strict-task" }).admission,
    descriptor.admission,
  );
  assert.deepEqual(
    entityActionCommandTopology(descriptor, {
      kind: "settings-update",
      locale: "zh-CN",
      defaultPreset: "strict-task",
    }).admission,
    descriptor.admission,
  );
});

test("executor attribution keeps a node-local Settings request on its originating edge", () => {
  const descriptor = commandDescriptorForAction("settings-update"),
    executor = { kind: "agent", id: "test-agent" },
    local = { kind: "settings-update", taskMaterializationPolicy: "in_flight", executor };
  assert.equal(entityActionCommandTopology(descriptor, local).admission["remote-edge"], "direct");
  assert.deepEqual(
    entityActionCommandTopology(descriptor, { ...local, defaultPreset: "docs-task" }).admission,
    descriptor.admission,
  );
});

test("local Agent writes (CLI scope and GUI declaration.scope) are admitted on their originating edge", () => {
  const descriptor = new Map(daemonProtocolCommands.map((command) => [command.id, command])).get("agent-install")!;
  for (const action of [
    { kind: "agent-install", scope: "local" },
    { kind: "agent-install", declaration: { id: "private-helper", scope: "local" } },
  ])
    assert.deepEqual(entityActionCommandTopology(descriptor, action).admission, {
      local: "direct",
      "remote-proxy": "rejected",
      "remote-center": "direct",
      "remote-edge": "direct",
    });
  for (const action of [
    { kind: "agent-install", scope: "shared" },
    { kind: "agent-install", declaration: { id: "team-helper", scope: "shared" } },
  ])
    assert.deepEqual(entityActionCommandTopology(descriptor, action).admission, descriptor.admission);
});

test("Person delegation Actions are admin Actions and forward from an edge", () => {
  const byId = new Map(daemonProtocolCommands.map((command) => [command.id, command]));
  for (const id of ["people-delegate", "people-revoke-delegation"]) {
    assert.deepEqual(byId.get(id)?.admission, {
      local: "direct",
      "remote-proxy": "rejected",
      "remote-center": "direct",
      "remote-edge": "via-center-forward",
    });
    assert.equal(byId.get(id)?.commandClass, "admin");
  }
});

test("all GUI and host RPC declarations have an explicit repository/node route", () => {
  const routes = daemonRpcRoutingDeclarations();
  assertDaemonRpcRouting(routes);
  assert.deepEqual(
    new Set(routes.map((route) => route.method)),
    new Set(allDaemonProtocolMethods.map((method) => method.method)),
  );
});

test("entity channel RPCs route remote-edge writes through the center queue", () => {
  const routes = daemonRpcRoutingDeclarations();
  for (const method of ["repo.channel.deliver", "repo.channel.send"]) {
    const route = routes.find((candidate) => candidate.method === method);
    assert.ok(route, `missing route for ${method}`);
    assert.equal(route.topology.commandClass, "repo-write");
    assert.equal(route.topology.admission["remote-edge"], "via-center-forward");
  }
});

test("the full RPC route gate rejects a missing GUI edge route and an undeclared host method", () => {
  const routes = daemonRpcRoutingDeclarations();
  const missingEdge = routes.map((route) => {
    if (route.method !== "repo.terminal.spawn") return route;
    const { "remote-edge": _edge, ...admission } = route.topology.admission;
    return { ...route, topology: { ...route.topology, admission } };
  });
  assert.throws(() => assertDaemonRpcRouting(missingEdge as typeof routes), /repo\.terminal\.spawn has no declared/u);
  assert.throws(
    () =>
      daemonRpcRoutingDeclarations([
        ...allDaemonProtocolMethods,
        { id: "new-host-write", method: "daemon.new.write", commandClass: "admin" },
      ]),
    /daemon\.new\.write has no declared/u,
  );
});

test("RPC coverage retains every generic action and rejects conflicting aliases", () => {
  const routes = daemonRpcRoutingDeclarations();
  assert.throws(
    () =>
      assertDaemonRpcRouting(
        routes.filter((route) => !(route.method === "repo.task.run" && route.actionKind === "agent-install")),
      ),
    /repo\.task\.run has no declared/u,
  );
  const conflict = routes.map((route) =>
    route.method === "repo.agentRuntime.steer"
      ? {
          ...route,
          topology: {
            ...route.topology,
            admission: { ...route.topology.admission, "remote-edge": "rejected" as const },
          },
        }
      : route,
  );
  assert.throws(() => assertDaemonRpcRouting(conflict), /repo\.agentRuntime\.steer has no declared/u);
  assert.throws(
    () =>
      daemonRpcRoutingDeclarations([
        ...allDaemonProtocolMethods,
        { id: "new-read", method: "daemon.new.read", commandClass: "repo-read" },
      ]),
    /daemon\.new\.read has no declared/u,
  );
});

test("runtime-local repo-write commands including runtime-instance login and logout admit remote-edge local operators", () => {
  const routes = daemonRpcRoutingDeclarations();
  for (const [method, actionKind] of [
    ["repo.runtimeInstance.auth.login", "runtime-instance-login"],
    ["repo.runtimeInstance.auth.logout", "runtime-instance-logout"],
  ] as const) {
    const route = routes.find((candidate) => candidate.method === method);
    assert.ok(route, `missing route for ${method}`);
    assert.equal(route.actionKind, actionKind);
    assert.equal(route.topology.commandClass, "repo-write");
    assert.deepEqual(route.topology.admission, {
      local: "direct",
      "remote-proxy": "rejected",
      "remote-center": "direct",
      "remote-edge": "direct",
    });
    assert.deepEqual(daemonRpcCommandTopology(method).admission, route.topology.admission);
    assert.equal(admitRepoMode("remote-edge", route.topology, localSource).ok, true, method);
    assert.equal(admitRepoMode("remote-edge", route.topology, nodeSource).code, "repo_mode_read_only", method);
    assert.equal(admitRepoMode("remote-proxy", route.topology, localSource).code, "repo_mode_remote_proxy", method);
  }
  const hostPtyAndAuthKinds = new Set(
    actionDeclarations
      .filter(
        (action) =>
          action.residency.scope === "runtime-local" &&
          action.executionClass === "repo-write" &&
          (action.kind.startsWith("runtime-instance-") || action.kind.startsWith("terminal-")),
      )
      .map((action) => action.kind),
  );
  assert.ok(hostPtyAndAuthKinds.size >= 6);
  for (const route of routes) {
    if (route.actionKind && hostPtyAndAuthKinds.has(route.actionKind))
      assert.equal(
        route.topology.admission["remote-edge"],
        "direct",
        `host-local action ${route.actionKind} (${route.method}) must admit remote-edge local operators`,
      );
  }
});

test("runtimeInstanceAuth enforces the declared route topology on remote-edge repositories", async () => {
  const admittedMethods: string[] = [];
  const controller = new AbortController();
  const hostCodedError = (code: string, message: string): Error & { readonly code: string } =>
    Object.assign(new Error(message), { code });
  const api = createDaemonHostRuntimeApi({
    closeSignal: controller.signal,
    requireHostMode: (_repoId, command, auth) => {
      const admission = admitRepoMode("remote-edge", command, auth.nodePrincipal ? nodeSource : localSource);
      if (!admission.ok) throw hostCodedError(admission.code, admission.nextAction);
    },
    attemptHostRecovery: async (repoId) => {
      admittedMethods.push(repoId);
      throw hostCodedError("sentinel_after_admission", "reached past requireHostMode");
    },
    hostCodedError,
  } as unknown as Parameters<typeof createDaemonHostRuntimeApi>[0]);
  try {
    for (const method of ["repo.runtimeInstance.auth.login", "repo.runtimeInstance.auth.logout"] as const) {
      await assert.rejects(
        api.runtimeInstanceAuth(
          "edge-repo",
          method,
          { instanceId: "opencode-2", idempotencyKey: "k-1" },
          { transportKind: "unix-socket" },
        ),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "sentinel_after_admission",
        `${method} should pass remote-edge mode admission for local operators`,
      );
      await assert.rejects(
        api.runtimeInstanceAuth(
          "edge-repo",
          method,
          { instanceId: "opencode-2", idempotencyKey: "k-node" },
          {
            transportKind: "fleet-tls",
            nodePrincipal: { nodeId: "edge-one", personId: "person_zeyu", issuer: "test", subject: "edge-one" },
          },
        ),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "repo_mode_read_only",
        `${method} must still reject remote node callers on remote-edge`,
      );
    }
    assert.deepEqual(admittedMethods, ["edge-repo", "edge-repo"]);
    await assert.rejects(
      api.runtimeInstanceAuth(
        "edge-repo",
        "repo.runtimeInstance.auth.reauth",
        { instanceId: "opencode-2", idempotencyKey: "k-bad" },
        { transportKind: "unix-socket" },
      ),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "unsupported_command",
    );
  } finally {
    controller.abort();
  }
});
