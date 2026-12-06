// harness-test-tier: contract
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { testOrdinalInPartition } from "../../node-test-runner-lib.mjs";
import { buildFlowGraph } from "../authorization-flow-graph.mjs";
import { kindRewriteViolations, loadAuthorizationInputs } from "../ontology-durable-action-authorization.mjs";
import {
  auditWithBaseline as auditDurableActionAuthorization,
  baselineAuthorizationInputs,
  baselineFlowGraph,
} from "./authorization-baseline.mjs";
import { replaceSourceOnce, runGit } from "./helpers.mjs";
import { sourceWitness } from "./authorization-source-fixture.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const tracedPackages = ["daemon", "authorization", "application"];
const inputs = await baselineAuthorizationInputs();

const partitionValue = process.env.HARNESS_TEST_PARTITION;
let partitionTestOrdinal = 0;
// Four partitions are still used by CRLF and isolated tests. The six- and eight-partition
// assignments balance the 47 measured mutation cases while keeping light slices on partition 1.
const assignmentsByCount = {
  4: [
    2, 1, 2, 4, 4, 1, 4, 4, 1, 2, 4, 2, 2, 1, 4, 1, 4, 1, 3, 3, 3, 1, 2, 2, 2, 2, 2, 1, 2, 2, 1, 2, 3, 2, 1, 2, 1, 4, 2,
    4, 3, 3, 3, 2, 3, 3, 2,
  ],
  6: [
    4, 3, 5, 6, 3, 5, 2, 1, 3, 2, 3, 4, 1, 1, 2, 4, 5, 6, 4, 3, 5, 5, 6, 4, 4, 4, 5, 5, 4, 4, 4, 6, 4, 1, 4, 1, 2, 3, 3,
    1, 5, 6, 4, 6, 4, 2, 5,
  ],
  8: [
    1, 5, 6, 7, 8, 5, 2, 5, 3, 2, 4, 6, 7, 8, 3, 4, 5, 6, 7, 8, 5, 6, 7, 8, 5, 6, 7, 8, 5, 6, 7, 8, 5, 6, 7, 8, 5, 6, 7,
    8, 5, 6, 7, 8, 6, 7, 8,
  ],
};
const partitionAssignments = assignmentsByCount[partitionValue?.split("/")[1]];
function partitionedTest(name, testFn) {
  const ordinal = partitionTestOrdinal++;
  if (!testOrdinalInPartition(ordinal, partitionValue, partitionAssignments)) return;
  test(name, testFn);
}

const dirSymlinkType = process.platform === "win32" ? "junction" : "dir";

// Every control mutates a copy of the real sources on disk; the other packages and node_modules are
// linked read-only so imports resolve exactly as they do in the checkout.
function sourceCopy(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "durable-authorization-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "packages"));
  for (const entry of readdirSync(path.join(repoRoot, "packages"))) {
    const target = path.join(dir, "packages", entry);
    if (tracedPackages.includes(entry)) {
      cpSync(path.join(repoRoot, "packages", entry, "src"), path.join(target, "src"), { recursive: true });
      cpSync(path.join(repoRoot, "packages", entry, "package.json"), path.join(target, "package.json"));
      if (entry === "daemon")
        cpSync(path.join(repoRoot, "packages/daemon/scripts"), path.join(target, "scripts"), { recursive: true });
    } else {
      symlinkSync(path.join(repoRoot, "packages", entry), target, dirSymlinkType);
    }
  }
  symlinkSync(path.join(repoRoot, "node_modules"), path.join(dir, "node_modules"), dirSymlinkType);
  symlinkSync(path.join(repoRoot, "tools"), path.join(dir, "tools"), dirSymlinkType);
  // The gate enumerates sources through git; the excludesFile pin keeps host ignores out.
  runGit(dir, ["init", "--quiet"]);
  runGit(dir, ["config", "core.excludesFile", "/dev/null"]);
  return dir;
}

// A checkout shaped like a task worktree: its own workspace sources plus a node_modules tree
// shared with the canonical install, which is where a linked worktree's workspace links point.
function worktreeCopy(t) {
  const dir = sourceCopy(t),
    kernel = path.join(dir, "packages", "kernel");
  if (process.platform === "win32") rmdirSync(kernel);
  else unlinkSync(kernel);
  cpSync(path.join(repoRoot, "packages/kernel/src"), path.join(kernel, "src"), { recursive: true });
  cpSync(path.join(repoRoot, "packages/kernel/schemas"), path.join(kernel, "schemas"), { recursive: true });
  cpSync(path.join(repoRoot, "packages/kernel/package.json"), path.join(kernel, "package.json"));
  writeFileSync(
    path.join(dir, "package.json"),
    `${JSON.stringify({ name: "durable-authorization-worktree", private: true, workspaces: ["packages/*"] }, null, 2)}\n`,
  );
  return dir;
}

function edit(dir, file, from, to) {
  const target = path.join(dir, file),
    text = readFileSync(target, "utf8");
  writeFileSync(target, replaceSourceOnce(text, from, to, file));
  return () => writeFileSync(target, text);
}

partitionedTest("source mutation fragments match LF and CRLF checkouts alike", () => {
  const lf = "alpha\nbeta\ngamma\n",
    crlf = lf.replaceAll("\n", "\r\n");
  assert.equal(replaceSourceOnce(lf, "alpha\nbeta", "alpha\nX\nY", "sample.ts"), "alpha\nX\nY\ngamma\n");
  assert.equal(replaceSourceOnce(crlf, "alpha\nbeta", "alpha\nX\nY", "sample.ts"), "alpha\r\nX\r\nY\r\ngamma\r\n");
  // A fragment authored with CRLF matches an LF checkout too, and a single-line fragment adopts the file's EOL.
  assert.equal(replaceSourceOnce(lf, "alpha\r\nbeta", "alpha\nZ", "sample.ts"), "alpha\nZ\ngamma\n");
  assert.equal(replaceSourceOnce(crlf, "beta", "Z\nW", "sample.ts"), "alpha\r\nZ\r\nW\r\ngamma\r\n");
  // The exactly-once requirement is not weakened: zero and multiple matches still fail.
  assert.throws(() => replaceSourceOnce(crlf, "missing", "x", "sample.ts"), /exactly once/u);
  assert.throws(() => replaceSourceOnce("repeat\r\nrepeat\r\n", "repeat", "x", "sample.ts"), /exactly once/u);
});

function rows(dir, only, descriptors = inputs.descriptors, options = {}) {
  const graph = baselineFlowGraph(dir);
  let sourceIds = options.sourceIds;
  if (only !== undefined && sourceIds === undefined) {
    const selected = new Set(only);
    // `rows()` inspects `result.rows` only; `sourceTargets` in `auditAuthorization` traces only
    // non-support, non-technical-port, non-client, non-script sources whose route is in `only`.
    sourceIds = inputs.constants.actionDeclarations.flatMap((action) =>
      (action.ontology?.sources ?? [])
        .filter(
          (source) =>
            source.role !== "support" &&
            source.role !== "technical-port" &&
            source.role !== "client" &&
            source.role !== "script" &&
            selected.has(source.route),
        )
        .map((source) => source.candidateId),
    );
  }
  const result = auditDurableActionAuthorization(
    repoRoot,
    { ...inputs, descriptors },
    { sourceRoot: dir, only, ...options, graph, sourceIds },
  );
  return Object.fromEntries(result.rows.map((row) => [row.id, row]));
}

/** Copied sources green, mutation red, genuinely restored copy green with fresh proof state. */
function threeStage(t, ids, mutate, { dir = sourceCopy(t), reason } = {}) {
  const before = rows(dir, ids);
  for (const id of ids) assert.ok(before[id].ok, `${id}: real sources must be green`);
  const restore = mutate(dir);
  const mutated = rows(dir, ids);
  for (const id of ids) {
    assert.equal(mutated[id].ok, false, `${id}: the mutation must turn the row red`);
    if (reason) assert.match(mutated[id].violations.join("; "), reason, `${id}: ${mutated[id].violations}`);
  }
  restore();
  const restored = rows(dir, ids);
  for (const id of ids) assert.ok(restored[id].ok, `${id}: restoring the source must return to green`);
  return mutated;
}

const queuedRoute = "packages/daemon/src/daemon-host/repo-cell-command-run.ts";

partitionedTest("removing the queued RepoCell authorization call turns its durable commands red", (t) => {
  threeStage(t, ["task-create", "todo-add"], (dir) =>
    edit(dir, queuedRoute, "queuedDecision = await authorizeAtCurrentCut()!;", "queuedDecision = undefined!;"),
  );
});

partitionedTest("a denial branch that no longer exits is a bypass, not an authorization", (t) => {
  threeStage(t, ["task-create"], (dir) =>
    edit(
      dir,
      queuedRoute,
      'if (queuedDecision.outcome === "denied")\n              return withAuthorizationDecision(',
      'if (queuedDecision.outcome === "denied")\n              void withAuthorizationDecision(',
    ),
  );
});

partitionedTest("extracting the authorization helper under different names stays green", (t) => {
  const dir = sourceCopy(t);
  const file = path.join(dir, queuedRoute),
    text = readFileSync(file, "utf8");
  assert.ok(text.includes("return evaluateRepoCellAction({"));
  writeFileSync(
    file,
    text
      .replaceAll("authorizeAtCurrentCut", "policyVerdictAtHead")
      .replace("return evaluateRepoCellAction({", "return readPolicyVerdict({") +
      "\nfunction readPolicyVerdict(input: Parameters<typeof evaluateRepoCellAction>[0]): Promise<AuthorizationDecision> {\n" +
      "  const verdict = evaluateRepoCellAction(input);\n  return verdict;\n}\n",
  );
  const traced = rows(dir, ["task-create", "todo-add"]);
  assert.ok(traced["task-create"].ok, traced["task-create"].evidence.join("; "));
  assert.ok(traced["todo-add"].ok, traced["todo-add"].evidence.join("; "));
});

partitionedTest("a declared local-transport route is red once its transport exit is removed", (t) => {
  const stop = threeStage(t, ["daemon-stop"], (dir) =>
    edit(
      dir,
      "packages/daemon/src/daemon-host/protocol/json-rpc-dispatch-support.ts",
      'if (authContext.transportKind !== "unix-socket" || authContext.nodePrincipal)',
      "if (authContext.nodePrincipal)",
    ),
  );
  assert.deepEqual(stop["daemon-stop"].evidence, []);
  threeStage(t, ["daemon-fleet-edge-sync"], (dir) =>
    edit(
      dir,
      "packages/daemon/src/daemon-host/daemon-host-runtime-api.ts",
      '            repoint\n              ? "Fleet edge repoint requires the matching enabled remote-edge registration."\n              : "Fleet edge sync requires the matching enabled remote-edge registration.",\n          );\n        context.localOnly(auth);',
      '            repoint\n              ? "Fleet edge repoint requires the matching enabled remote-edge registration."\n              : "Fleet edge sync requires the matching enabled remote-edge registration.",\n          );',
    ),
  );
  threeStage(t, ["repo-bootstrap"], (dir) =>
    edit(
      dir,
      "packages/daemon/src/daemon-host/daemon-host-repository-api.ts",
      "      context.localOnly(auth);\n      const requestedRoot",
      "      const requestedRoot",
    ),
  );
});

partitionedTest("a local-process command must send the daemon only a read", () => {
  const dir = repoRoot;
  const start = inputs.descriptors.find((descriptor) => descriptor.id === "daemon-start");
  assert.equal(start.hostAuthority, "local-process");
  assert.ok(rows(dir, ["daemon-start"])["daemon-start"].ok);
  const writing = inputs.descriptors.map((descriptor) =>
    descriptor === start ? { ...descriptor, method: "daemon.stop" } : descriptor,
  );
  assert.equal(rows(dir, ["daemon-start"], writing)["daemon-start"].ok, false);
});

const accessAdmin = "packages/daemon/src/daemon-host/access-admin-service.ts";

partitionedTest("an own-session route is red once the account it changes no longer comes from the session", (t) => {
  // The person named by the request, not the signed-in person, would receive the new password.
  const changed = threeStage(t, ["access-password-change"], (dir) =>
    edit(
      dir,
      accessAdmin,
      "return this.#writePasswordCredential(request, actor, false);",
      'return this.#writePasswordCredential(request, text(request.personId, "personId"), false);',
    ),
  );
  assert.deepEqual(changed["access-password-change"].evidence, []);
  // The session requirement replaced by request data: the identity is whatever the caller claims.
  threeStage(t, ["access-password-change"], (dir) =>
    edit(
      dir,
      accessAdmin,
      "? this.#oidc.requireSession(request.rootDir)",
      '? Promise.resolve({ personId: text(request.personId, "personId"), accessToken: "" })',
    ),
  );
});

partitionedTest("an own-session route through a differently named session helper stays green", (t) => {
  const dir = sourceCopy(t);
  const file = path.join(dir, accessAdmin),
    text = readFileSync(file, "utf8");
  assert.equal(text.split("? this.#oidc.requireSession(request.rootDir)").length, 2);
  writeFileSync(
    file,
    text
      .replace("? this.#oidc.requireSession(request.rootDir)", "? this.#signedInAccount(request.rootDir)")
      .replace(
        "  close(): Promise<void> {",
        "  #signedInAccount(target?: string) {\n    return this.#oidc.requireSession(target);\n  }\n\n  close(): Promise<void> {",
      ),
  );
  const traced = rows(dir, ["access-password-change"])["access-password-change"];
  assert.ok(traced.ok, traced.violations.join("; "));
});

partitionedTest("an AuthorizationPort decision for another action does not authorize this one", (t) => {
  // The permission-request route evaluates its own policy action; folding the request onto
  // another action's spelling must not borrow that decision.
  threeStage(t, ["permission-request-decide"], (dir) =>
    edit(
      dir,
      "packages/daemon/src/daemon-host/access-admin-service.ts",
      'action: "permission-request-decide",',
      'action: "permission-request-create",',
    ),
  );
});

const canonicalAliasRows = ["agent-run", "runtime-batch", "edge-join"];

partitionedTest("former kindRewrite routes authorize without rewrite debt", (t) => {
  const descriptors = new Map(inputs.descriptors.map((descriptor) => [descriptor.id, descriptor]));
  assert.equal(descriptors.get("agent-run")?.actionKind, "runtime-run");
  assert.equal(descriptors.get("runtime-batch")?.actionKind, undefined);
  assert.equal(descriptors.get("edge-join")?.actionKind, "rbac-bootstrap");
  for (const id of canonicalAliasRows)
    assert.equal(descriptors.get(id)?.kindRewrite, undefined, `${id}: rewrite removed`);
  const dir = repoRoot,
    mutation = sourceCopy(t);
  const restoreRuntime = edit(
    mutation,
    "packages/daemon/src/daemon-host/repo-cell-authorization.ts",
    'if (authorizationDecision.outcome === "denied")\n    throw cellCodedError(\n      "authorization_denied",\n      authorizationDecision.nextActions.join(" ") || `${input.action.kind} requires repository write authority.`,',
    'if (authorizationDecision.outcome === "denied")\n    void cellCodedError(\n      "authorization_denied",\n      authorizationDecision.nextActions.join(" ") || `${input.action.kind} requires repository write authority.`,',
  );
  const restoreBatch = edit(
    mutation,
    "packages/daemon/src/daemon-host/host-action-authorization.ts",
    'if (decision.outcome === "denied")\n    throw Object.assign(',
    'if (decision.outcome === "denied")\n    void Object.assign(',
  );
  const mutated = rows(mutation, ["agent-run", "runtime-batch"]);
  assert.equal(mutated["agent-run"].ok, false);
  assert.equal(mutated["runtime-batch"].ok, false);
  restoreBatch();
  restoreRuntime();
  const restored = rows(dir, canonicalAliasRows);
  for (const id of canonicalAliasRows) assert.ok(restored[id].ok, `${id}: restored green`);
});

partitionedTest("the expired rewrite debt is absent from all three routes", () => {
  for (const id of canonicalAliasRows)
    assert.equal(inputs.descriptors.find((descriptor) => descriptor.id === id)?.kindRewrite, undefined, id);
});

partitionedTest("a kind-rewrite declaration must cite an indexed decision and owner task", () => {
  const valid = {
    authorizedKind: "runtime-run",
    sourceDecision: "dec_2BF45FF7E52020380F5F35CE2D/CH6",
    ownerTask: "task_0db67484d039c6f44bb815ba7c",
    expires: "2026-12-07",
  };
  assert.deepEqual(kindRewriteViolations(valid, "2026-11-07"), []);
  assert.match(
    kindRewriteViolations({ ...valid, sourceDecision: "dec_00000000000000000000000000/CH1" }, "2026-11-07").join(),
    /source decision .* is not in the evidence index/,
  );
  assert.match(
    kindRewriteViolations({ ...valid, ownerTask: "task_00000000000000000000000000" }, "2026-11-07").join(),
    /owner task .* is not in the evidence index/,
  );
  assert.match(kindRewriteViolations({ ...valid, expires: "soon" }, "2026-11-07").join(), /not a YYYY-MM-DD date/);
});

// Each link of the queued route is its own failure class: the effect must run after the denial
// exit, receive the decision, and the decision must be evaluated at the current canonical cut.
partitionedTest("an effect callback that runs before the authorization denial exit is red", (t) => {
  threeStage(
    t,
    ["task-create"],
    (dir) => {
      const first = edit(
          dir,
          queuedRoute,
          "if (durable) {\n            queuedDecision = await authorizeAtCurrentCut()!;",
          "const alreadyExecuted = await execute(queuedDecision);\n          if (durable) {\n            queuedDecision = await authorizeAtCurrentCut()!;",
        ),
        second = edit(
          dir,
          queuedRoute,
          "context.withHumanSummary(await execute(queuedDecision))",
          "context.withHumanSummary(alreadyExecuted)",
        );
      return () => {
        second();
        first();
      };
    },
    { reason: /effect callback runs before the authorization denial exit/ },
  );
});

partitionedTest("an effect callback called without the authorization decision is red", (t) => {
  threeStage(t, ["task-create"], (dir) => edit(dir, queuedRoute, "await execute(queuedDecision)", "await execute()"), {
    reason: /effect callback runs without the authorization decision/,
  });
});

partitionedTest("a canonical decision evaluated at a fixed revision instead of the current cut is red", (t) => {
  threeStage(
    t,
    ["task-create", "task-push"],
    (dir) =>
      edit(
        dir,
        queuedRoute,
        "const revision = context.store.readHead()?.revision ?? 0,\n          actionId",
        "const revision = 0,\n          actionId",
      ),
    { reason: /decision is evaluated at the fixed cut "canonical:0"/ },
  );
});

partitionedTest("a durable action that skips the queued authorization is red", (t) => {
  threeStage(
    t,
    ["task-create"],
    (dir) => edit(dir, queuedRoute, "(durableActionKinds as readonly string[]).includes(action.kind)", "false"),
    { reason: /effect callback runs before the authorization denial exit/ },
  );
});

partitionedTest("a prepared publication must run the real handler and hand it the decision", (t) => {
  const dir = sourceCopy(t);
  threeStage(
    t,
    ["task-push"],
    (copy) =>
      edit(
        copy,
        queuedRoute,
        "readBeforeWriteQueue(context, action, binding)",
        "unrelatedPreparation(context, action, binding)",
      ),
    { dir, reason: /the authorized effect does not resolve/ },
  );
  threeStage(
    t,
    ["task-push"],
    (copy) =>
      edit(
        copy,
        queuedRoute,
        "publish(action, authorizationDecision ? { ...binding, authorizationDecision } : binding)",
        "publish(action, binding)",
      ),
    { dir, reason: /the authorization decision does not reach the effect/ },
  );
});

partitionedTest("a same-named prepared handler in an unrelated file does not stand in for the real one", (t) => {
  const dir = sourceCopy(t);
  threeStage(
    t,
    ["task-push"],
    (copy) => {
      const restore = edit(
          copy,
          "packages/daemon/src/daemon-host/write-queue-external-reads.ts",
          "export function readBeforeWriteQueue(",
          "export function disconnectedPreparation(",
        ),
        unrelated = path.join(copy, "packages/daemon/src/unrelated-preparation.ts");
      writeFileSync(unrelated, "export function readBeforeWriteQueue() {\n  return null;\n}\n");
      return () => {
        rmSync(unrelated);
        restore();
      };
    },
    { dir },
  );
});

partitionedTest("an equivalent prepared publication written as a function expression stays green", (t) => {
  const dir = sourceCopy(t);
  edit(
    dir,
    "packages/daemon/src/daemon-host/write-queue-external-reads.ts",
    "return async (_action: RepoTaskAction, executionBinding: RepoCellBinding) => {",
    "return async function (_action: RepoTaskAction, executionBinding: RepoCellBinding) {",
  );
  const traced = rows(dir, ["task-push"])["task-push"];
  assert.ok(traced.ok, traced.violations.join("; "));
});

partitionedTest("edge-join is red once its rbac-bootstrap denial no longer exits", (t) => {
  threeStage(t, ["edge-join"], (dir) =>
    edit(
      dir,
      "packages/daemon/src/daemon-host/host-action-authorization.ts",
      'if (decision.outcome === "denied")\n    throw Object.assign(',
      'if (decision.outcome === "denied")\n    void Object.assign(',
    ),
  );
});

// Dominance is per path: an enforcer on one branch of a test must not lend its evidence to the
// branch that skips it and reaches the same effect.
partitionedTest("an authorization on only one branch of a test does not authorize the branch that skips it", (t) => {
  threeStage(
    t,
    ["runtime-instance-create"],
    (dir) =>
      edit(
        dir,
        "packages/daemon/src/daemon-host/daemon-host-runtime-api.ts",
        "const authorizationDecision = await requireAuthorizedFleetAction({\n        kind: actionKind,",
        "let authorizationDecision: AuthorizationDecision | undefined;\n      if (payload.probe !== true)\n        authorizationDecision = await requireAuthorizedFleetAction({\n        kind: actionKind,",
      ),
    { reason: /reaches the code after it without the runtime-instance-create authorization/ },
  );
  threeStage(
    t,
    ["task-create"],
    (dir) =>
      edit(
        dir,
        queuedRoute,
        "if (durable) {\n            queuedDecision = await authorizeAtCurrentCut()!;",
        'if (durable && binding.source !== "local") {\n            queuedDecision = await authorizeAtCurrentCut()!;',
      ),
    { reason: /without the task-create authorization|effect callback runs before the authorization denial exit/ },
  );
});

partitionedTest("a branch skips authorization only when the authorization port itself chose it", (t) => {
  // D1: access configuration stays open until the port reports that someone holds access-manage.
  // The same skip chosen by request data instead of the port is a bypass.
  threeStage(
    t,
    ["node-unregister"],
    (dir) =>
      edit(
        dir,
        "packages/authorization/src/keycloak/oidc-session-service.ts",
        "!(await this.#bootstrapRequired(await this.#centerToken()))",
        "loginTarget !== undefined",
      ),
    { reason: /reaches the code after it without the access-manage authorization/ },
  );
});

partitionedTest("a worktree root anchors on its own kernel sources instead of the shared install", (t) => {
  const dir = worktreeCopy(t),
    file = "packages/kernel/src/ports/authorization-port.ts",
    members = buildFlowGraph(dir).interfaceMembers(file, "AuthorizationPort");

  // The anchor resolves (the pre-fix lookup reported the interface missing) and it is the local
  // copy: a program that followed the shared node_modules links would hand back the canonical file.
  assert.ok(members.has("authorize"));
  assert.equal(realpathSync(members.get("authorize").getSourceFile().fileName), realpathSync(path.join(dir, file)));
});

partitionedTest("effect sources name their owner descriptor or a declared native entry", () => {
  const nativeEntryRoutes = new Set(
    inputs.constants.actionDeclarations.flatMap((action) =>
      action.ontology?.authority ? Object.keys(action.ontology.entries ?? {}) : [],
    ),
  );
  for (const action of inputs.constants.actionDeclarations) {
    if (action.ontology?.authority) continue;
    for (const source of action.ontology?.sources ?? []) {
      if (source.role === "support" || action.executionClass === "repo-read") continue;
      if (source.role === "effect" && nativeEntryRoutes.has(source.route)) continue;
      const descriptor = inputs.descriptors.find((row) => row.id === source.route);
      assert.equal(descriptor?.actionKind ?? descriptor?.id, action.kind);
    }
  }
});

partitionedTest("an undeclared native effect route cannot bypass descriptor ownership", async (t) => {
  const { writeRepoFile } = await import("./helpers.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "native-route-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeRepoFile(
    root,
    "packages/kernel/src/index.ts",
    `export const actionDeclarations = [{kind:'task-delete', executionClass:'repo-write', ontology:{sources:[{candidateId:'action:native',route:'daemon:bin',role:'effect'}]}}];`,
  );
  writeRepoFile(
    root,
    "packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts",
    `export const daemonProtocolCommands = []; export const daemonActionRoutes = [];`,
  );
  writeRepoFile(
    root,
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts",
    `export const daemonProtocolMethods = [];`,
  );
  await assert.rejects(loadAuthorizationInputs(root), /does not resolve to its owning authorization descriptor/u);
});

partitionedTest("a source cannot borrow another action's authorization route", async (t) => {
  const { writeRepoFile } = await import("./helpers.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "source-route-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeRepoFile(
    root,
    "packages/kernel/src/index.ts",
    `export const actionDeclarations = [{kind:'task-delete', executionClass:'repo-write', ontology:{sources:[{candidateId:'action:foreign',route:'task-start'}]}}];`,
  );
  writeRepoFile(
    root,
    "packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts",
    `export const daemonProtocolCommands = [{id:'task-start',method:'repo.task.run',commandClass:'repo-write'}]; export const daemonActionRoutes = [];`,
  );
  writeRepoFile(
    root,
    "packages/daemon/src/daemon-host/protocol/daemon-protocol-commands.ts",
    `export const daemonProtocolMethods = [];`,
  );
  await assert.rejects(loadAuthorizationInputs(root), /does not resolve to its owning authorization descriptor/u);
});

partitionedTest("a declared source after its actual owner denial exit has authority evidence", (t) => {
  assert.equal(sourceWitness(t, "after")?.ok, true);
});

partitionedTest("a valid descriptor cannot authorize a detached source", (t) => {
  assert.equal(sourceWitness(t, "detached")?.ok, false);
});

partitionedTest("a declared source before its owner's denial exit is rejected", (t) => {
  assert.equal(sourceWitness(t, "before")?.ok, false);
});

partitionedTest("caller-owned CLI output and cleanup cannot claim a canonical ledger cut", () => {
  const constants = {
    ...inputs.constants,
    actionDeclarations: inputs.constants.actionDeclarations.map((action) =>
      action.kind === "cli-local-effects"
        ? { ...action, residency: { scope: "canonical", writer: "center-repo-cell" } }
        : action,
    ),
  };
  const result = auditDurableActionAuthorization(repoRoot, { ...inputs, constants }, { only: ["cli-local-effects"] });
  assert.ok(result.sourceRows.length > 0);
  assert.ok(result.sourceRows.every((source) => !source.ok));
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1 S4: root tools/ technical sources are owned by
// package-assets-build only through exact typed ports or intrinsic support, while concrete
// business CLI/RPC client calls in tools/ bind their owning business ActionDeclaration via client
// ports and cannot hide under package-assets-build or spoof a mismatched route.
const build = inputs.constants.actionDeclarations.find((action) => action.kind === "package-assets-build");
const audit = (sources, target = build) =>
  auditDurableActionAuthorization(
    repoRoot,
    {
      ...inputs,
      constants: {
        ...inputs.constants,
        actionDeclarations: inputs.constants.actionDeclarations.map((action) =>
          action === target ? { ...action, ontology: { ...action.ontology, sources } } : action,
        ),
      },
    },
    { only: [target.kind] },
  ).sourceRows.map(({ id, ok, violations }) => ({ id, ok, violations }));

partitionedTest("root tools sources require exact typed build ports", () => {
  const tools = build.ontology.sources.filter((source) => source.candidateId.startsWith("action:tools:"));
  assert.ok(tools.some((source) => source.role === "technical-port"));
  assert.ok(tools.some((source) => source.role === "support"));
  assert.deepEqual(
    audit(build.ontology.sources).filter((row) => !row.ok),
    [],
  );
  const { port: _port, ...unported } = tools.find((source) => source.role === "technical-port");
  assert.deepEqual(
    audit([{ ...unported, role: "effect" }]).map(({ ok, violations }) => ({ ok, violations })),
    [{ ok: false, violations: ["root tooling source needs a typed technical port or intrinsic support"] }],
  );
  const packaged = build.ontology.sources.find((source) => source.candidateId.startsWith("action:packages/"));
  assert.deepEqual(
    audit([{ ...packaged, role: "technical-port", port: "node_modules/@types/node/fs.d.ts#fs.rmSync" }]).map(
      ({ ok, violations }) => ({ ok, violations }),
    ),
    [{ ok: false, violations: ["source has no verified owner/authority chain"] }],
  );
});

partitionedTest("root tools clients preserve their business command routes", () => {
  const clientKinds = ["task-create", "task-start", "runtime-run", "agent-install"];
  const witnesses = inputs.constants.actionDeclarations
    .filter((action) => clientKinds.includes(action.kind))
    .flatMap((action) =>
      (action.ontology?.sources ?? [])
        .filter((source) => source.candidateId.startsWith("action:tools:"))
        .map((source) => source.candidateId),
    );
  const clientAudit = auditDurableActionAuthorization(repoRoot, inputs, {
    only: clientKinds,
    sourceIds: witnesses,
  });
  const clientRows = clientAudit.sourceRows.filter((row) => row.id.startsWith("action:tools:"));
  assert.equal(clientRows.length, 15);
  assert.deepEqual(
    clientRows.filter((row) => !row.ok),
    [],
  );

  const taskCreate = inputs.constants.actionDeclarations.find((action) => action.kind === "task-create");
  const dispatchCreateClient = taskCreate.ontology.sources.find(
    (source) => source.role === "client" && source.candidateId.includes("tools/dispatch-task.mjs#runDispatch.created:"),
  );
  assert.ok(dispatchCreateClient);
  assert.deepEqual(
    audit([{ ...dispatchCreateClient, route: "task-start" }], taskCreate).map(({ ok, violations }) => ({
      ok,
      violations,
    })),
    [
      {
        ok: false,
        violations: [
          "root tooling client source needs a typed client port whose command/action argument matches its declared route",
        ],
      },
    ],
  );
  assert.deepEqual(
    audit([{ ...dispatchCreateClient, role: "technical-port", route: build.kind }], build).map(
      ({ ok, violations }) => ({ ok, violations }),
    ),
    [{ ok: false, violations: ["root tooling source needs a typed technical port or intrinsic support"] }],
  );
});

partitionedTest("document upload clients cannot hide in the build bucket", () => {
  const docSubmit = inputs.constants.actionDeclarations.find((action) => action.kind === "doc-submit");
  const uploadClients = docSubmit.ontology.sources.filter(
    (source) => source.role === "client" && source.candidateId.includes("tools/stress/fleet/upload-boundary.mjs#"),
  );
  assert.equal(uploadClients.length, 2);
  assert.deepEqual(
    auditDurableActionAuthorization(repoRoot, inputs, { only: ["doc-submit"] }).sourceRows.filter((row) => !row.ok),
    [],
  );
  assert.deepEqual(
    audit(
      uploadClients.map((source) => ({ ...source, role: "technical-port", route: build.kind })),
      build,
    ).map(({ ok, violations }) => ({ ok, violations })),
    uploadClients.map(() => ({
      ok: false,
      violations: ["root tooling source needs a typed technical port or intrinsic support"],
    })),
  );
});

partitionedTest("fact timing clients cannot hide in the build bucket", () => {
  const factRecord = inputs.constants.actionDeclarations.find((action) => action.kind === "fact-record");
  const measureFactClient = factRecord.ontology.sources.find(
    (source) =>
      source.role === "client" &&
      source.candidateId.includes("tools/measure-cli-command-timing.mjs#invokeMeasuredCommand:"),
  );
  assert.ok(measureFactClient);
  assert.deepEqual(
    auditDurableActionAuthorization(repoRoot, inputs, { only: ["fact-record"] }).sourceRows.filter((row) => !row.ok),
    [],
  );
  assert.deepEqual(
    audit([{ ...measureFactClient, role: "technical-port", route: build.kind }], build).map(({ ok, violations }) => ({
      ok,
      violations,
    })),
    [{ ok: false, violations: ["root tooling source needs a typed technical port or intrinsic support"] }],
  );
});

partitionedTest("entity benchmarks bind their declared write and read actions", () => {
  const benchEntityImport = inputs.constants.actionDeclarations
    .find((action) => action.kind === "entity-import")
    ?.ontology.sources.find(
      (source) =>
        source.role === "client" &&
        source.candidateId.includes("tools/scale/cli-entity-bench.mjs#main.invokeBenchCommand:"),
    );
  assert.ok(benchEntityImport);
  const benchRead = inputs.constants.actionDeclarations
    .find((action) => action.kind === "repository-read")
    ?.ontology.sources.find(
      (source) =>
        source.role === "client" &&
        source.candidateId.includes("tools/scale/cli-entity-bench.mjs#main.invokeReadBenchCommand.runRead:"),
    );
  assert.ok(benchRead);
  const benchKinds = ["entity-import", "task-create", "ledger-backup", "repository-read"];
  const benchWitnesses = inputs.constants.actionDeclarations
    .filter((action) => benchKinds.includes(action.kind))
    .flatMap((action) =>
      (action.ontology?.sources ?? [])
        .filter((source) => source.candidateId.startsWith("action:tools:tools/scale/"))
        .map((source) => source.candidateId),
    );
  const benchAudit = auditDurableActionAuthorization(repoRoot, inputs, {
    only: benchKinds,
    sourceIds: benchWitnesses,
  });
  assert.ok(benchAudit.sourceRows.length >= 2);
  assert.deepEqual(
    benchAudit.sourceRows.filter((row) => !row.ok),
    [],
  );
  assert.deepEqual(
    audit([{ ...benchEntityImport, role: "technical-port", route: build.kind }], build).map(({ ok, violations }) => ({
      ok,
      violations,
    })),
    [{ ok: false, violations: ["root tooling source needs a typed technical port or intrinsic support"] }],
  );
  assert.equal(
    build.ontology.sources.some((source) =>
      source.candidateId.includes("tools/scale/cli-entity-bench.mjs#main.receipt:"),
    ),
    false,
  );
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1 F1: non-main GUI renderer/preload/browser RPC, IPC, and
// higher-order callback callsites bind their owning business ActionDeclaration via role: "client"
// and cannot hide under daemon-local-state, spoof a mismatched route, or pass when server authorization breaks.
partitionedTest(
  "non-main GUI client and higher-order callback sources prove business ActionDeclaration ownership and server AuthorizationPort dominance",
  (t) => {
    const localState = inputs.constants.actionDeclarations.find((action) => action.kind === "daemon-local-state");
    const decisionAccept = inputs.constants.actionDeclarations.find((action) => action.kind === "decision-accept");
    const decisionPropose = inputs.constants.actionDeclarations.find((action) => action.kind === "decision-propose");
    const decisionRespondReview = inputs.constants.actionDeclarations.find(
      (action) => action.kind === "decision-respond-review",
    );
    const taskStart = inputs.constants.actionDeclarations.find((action) => action.kind === "task-start");
    const todoAdd = inputs.constants.actionDeclarations.find((action) => action.kind === "todo-add");
    const accessManage = inputs.constants.actionDeclarations.find((action) => action.kind === "access-manage");
    const runtimeCancel = inputs.constants.actionDeclarations.find((action) => action.kind === "runtime-cancel");

    const isNonMainGui = (candidateId) =>
      candidateId.startsWith("action:packages/gui:") &&
      !candidateId.startsWith("action:packages/gui:packages/gui/src/main/");

    const allGuiClientActions = inputs.constants.actionDeclarations.filter((action) =>
      (action.ontology?.sources ?? []).some((source) => source.role === "client" && isNonMainGui(source.candidateId)),
    );
    // dec_89D06D7360CBEC09795F7B12EC adds four existing routes to the non-main GUI client census:
    // runtime-instance-list, provider-list, provider-show, and provider-probe.
    // dec_4276A0CEACD4D402F122295925/CH1 adds 4 dossier-client routes (+1 action kind: dossier-synthesize).
    // dec_AAEC26DBB6F23BDF80876ABB2C/CH5 adds 3 center-settings preload callsites (+2 action kinds: fleet-center-switchover, fleet-center-relocate).
    // dec_166C5D2EAB57F8BCA3F15107E2/CH2,CH4 adds 3 channel/peer client routes (+2 action kinds: peer-reply, peer-promote).
    // task_211789c20aee8c48a40535b9ac (dec_166C5D2EAB57F8BCA3F15107E2/CH1,CH4) adds 5 resident CEO renderer callsites (+4 action kinds: ceo-config, ceo-start, ceo-stop, ceo-chat; status binds repository-read).
    // task_0c21f32136a93ca9edd13b16e5 adds 4 resident CEO renderer callsites (+2 action kinds: ceo-approve, ceo-reject; history and proposals bind repository-read).
    // task_c5938d66941e48971d1d112178 adds 1 archived submission artifact read callsite (harnessClient.getSubmissionArtifacts -> repository-read).
    assert.equal(allGuiClientActions.length, 97);
    const expectedGuiClientCount = allGuiClientActions
      .flatMap((action) => action.ontology?.sources ?? [])
      .filter((source) => source.role === "client" && isNonMainGui(source.candidateId)).length;
    assert.equal(expectedGuiClientCount, 264);
    // dec_89D06D7360CBEC09795F7B12EC/CH3. The transport keeps a typed host-local cancellation port.
    // task_4b278f23905b1cb00ab2c6d2fd adds 4 host-local edge-upgrade callsites (113 -> 117).
    assert.equal((localState.ontology.sources ?? []).filter((source) => isNonMainGui(source.candidateId)).length, 117);

    const guiAcceptClient = decisionAccept.ontology.sources.find(
      (source) =>
        source.role === "client" && source.candidateId.includes("api-client.ts#harnessClient.acceptDecision:"),
    );
    const guiTodoClient = todoAdd.ontology.sources.find(
      (source) => source.role === "client" && source.candidateId.includes("todos-client.ts#todosClient.add:"),
    );
    const guiAccessClient = accessManage.ontology.sources.find(
      (source) =>
        source.role === "client" && source.candidateId.includes("access-admin-preload.ts#accessAdminPreloadApi.ask:"),
    );
    const guiReviewCallback = decisionRespondReview.ontology.sources.find((source) =>
      source.candidateId.includes("decision-review-actions.ts#useDecisionReviewActions.run.receipt:"),
    );
    const guiDecisionCallback = decisionPropose.ontology.sources.find((source) =>
      source.candidateId.includes("decision-actions.ts#useDecisionActions.once.promise:973c6c96"),
    );
    const guiTaskCallback = taskStart.ontology.sources.find((source) =>
      source.candidateId.includes("task-actions.ts#useTaskActions.once.promise:973c6c96"),
    );
    const guiTodoCallback = todoAdd.ontology.sources.find((source) =>
      source.candidateId.includes("TodosView.tsx#TodosView.mutation.mutationFn:973c6c96"),
    );
    assert.ok(
      guiAcceptClient &&
        guiTodoClient &&
        guiAccessClient &&
        guiReviewCallback &&
        guiDecisionCallback &&
        guiTaskCallback &&
        guiTodoCallback,
    );

    const positiveOnly = [
      "doc-materialize",
      "decision-accept",
      "decision-propose",
      "decision-respond-review",
      "task-start",
      "todo-add",
      "access-manage",
      "schedule-create",
      "runtime-instance-logout",
      "entity-update",
      "repository-read",
      "daemon-local-state",
      "decision.accept",
      "decision.propose",
      "decision.respondReview",
      "decision.dispatchReview",
      "decision.overrideReview",
    ];
    const guiWitnesses = inputs.constants.actionDeclarations.flatMap((action) =>
      (action.ontology?.sources ?? [])
        .filter((source) => isNonMainGui(source.candidateId))
        .map((source) => source.candidateId),
    );
    const positiveAudit = auditDurableActionAuthorization(repoRoot, inputs, {
      only: positiveOnly,
      sourceIds: guiWitnesses,
    });
    const nonMainGuiRows = positiveAudit.sourceRows.filter((row) => isNonMainGui(row.id));
    assert.ok(nonMainGuiRows.length >= 135);
    assert.deepEqual(
      nonMainGuiRows.filter((row) => !row.ok),
      [],
    );
    assert.equal(nonMainGuiRows.filter((row) => row.kind === "daemon-local-state").length, 117);
    assert.deepEqual(nonMainGuiRows.find((row) => row.id === guiReviewCallback.candidateId)?.clientRoutes, [
      "decision.dispatchReview",
      "decision.overrideReview",
      "decision.respondReview",
    ]);
    assert.deepEqual(nonMainGuiRows.find((row) => row.id === guiDecisionCallback.candidateId)?.clientRoutes, [
      "decision.accept",
      "decision.defer",
      "decision.propose",
      "decision.reject",
    ]);
    assert.equal(nonMainGuiRows.find((row) => row.id === guiTaskCallback.candidateId)?.clientRoutes.length, 9);
    assert.equal(nonMainGuiRows.find((row) => row.id === guiTodoCallback.candidateId)?.clientRoutes.length, 6);

    // F1 negatives 1–3: rebinding GUI RPC/IPC/callback runners to daemon-local-state, spoofing a mismatched route, or claiming role: "client" from a server file all fail closed.
    const daemonEffectSource = runtimeCancel.ontology.sources.find(
      (source) => source.role === "effect" && source.candidateId.startsWith("action:packages/daemon:"),
    );
    assert.ok(daemonEffectSource);
    const reboundSources = [
      guiAcceptClient,
      guiTodoClient,
      guiAccessClient,
      guiReviewCallback,
      guiDecisionCallback,
      guiTaskCallback,
      guiTodoCallback,
    ].map((source) => ({ ...source, role: "technical-port", route: localState.kind }));
    const negativeAudit = auditDurableActionAuthorization(
      repoRoot,
      {
        ...inputs,
        constants: {
          ...inputs.constants,
          actionDeclarations: inputs.constants.actionDeclarations.map((action) => {
            if (action === localState) return { ...action, ontology: { ...action.ontology, sources: reboundSources } };
            if (action === decisionAccept)
              return {
                ...action,
                ontology: { ...action.ontology, sources: [{ ...guiAcceptClient, route: "task.submit" }] },
              };
            if (action === runtimeCancel)
              return {
                ...action,
                ontology: {
                  ...action.ontology,
                  sources: [
                    {
                      candidateId: daemonEffectSource.candidateId,
                      role: "client",
                      route: "runtime.cancel",
                      port: "packages/gui/src/renderer/api-client-invoke.ts#invoke",
                    },
                  ],
                },
              };
            return action;
          }),
        },
      },
      { only: ["daemon-local-state", "decision-accept", "runtime-cancel"] },
    );
    assert.deepEqual(
      negativeAudit.sourceRows
        .filter((row) => row.kind === "daemon-local-state")
        .map(({ ok, violations }) => ({ ok, violations })),
      Array.from({ length: 7 }, () => ({ ok: false, violations: ["source has no verified owner/authority chain"] })),
    );
    assert.deepEqual(
      negativeAudit.sourceRows
        .filter((row) => row.kind === "decision-accept")
        .map(({ ok, violations }) => ({ ok, violations })),
      [
        {
          ok: false,
          violations: ["GUI client source needs a typed client port whose RPC/IPC route matches its declared action"],
        },
      ],
    );
    assert.deepEqual(
      negativeAudit.sourceRows
        .filter((row) => row.kind === "runtime-cancel")
        .map(({ ok, violations }) => ({ ok, violations })),
      [
        {
          ok: false,
          violations: [
            "root tooling client source needs a typed client port whose command/action argument matches its declared route",
          ],
        },
      ],
    );

    // F1 negative 4: breaking server AuthorizationPort dominance on decision.accept flips the GUI client source red too.
    const dir = sourceCopy(t);
    {
      const restoreServer = edit(dir, queuedRoute, "await execute(queuedDecision)", "await execute()");
      const brokenAudit = auditDurableActionAuthorization(repoRoot, inputs, {
        sourceRoot: dir,
        only: ["decision-accept", "decision.accept"],
      });
      const brokenServerRow = brokenAudit.rows.find((row) => row.id === "decision.accept");
      const brokenClientRow = brokenAudit.sourceRows.find((row) => row.id === guiAcceptClient.candidateId);
      assert.equal(brokenServerRow?.ok, false);
      assert.deepEqual(brokenClientRow && { ok: brokenClientRow.ok, violations: brokenClientRow.violations }, {
        ok: false,
        violations: ["client source route decision.accept targets an unverified server authorization descriptor"],
      });
      restoreServer();
    }

    // F1 negative 5: breaking server AuthorizationPort dominance on a secondary multiplexed callback route flips the callback runner red even when its primary declared route remains green.
    {
      const secondaryBrokenAudit = auditDurableActionAuthorization(
        repoRoot,
        {
          ...inputs,
          constants: {
            ...inputs.constants,
            durableActionKinds: inputs.constants.durableActionKinds.filter(
              (kind) => kind !== "decision-dispatch-review",
            ),
          },
        },
        {
          only: ["decision-respond-review", "decision.respondReview", "decision.dispatchReview"],
        },
      );
      assert.equal(secondaryBrokenAudit.rows.find((row) => row.id === "decision.respondReview")?.ok, true);
      assert.equal(secondaryBrokenAudit.rows.find((row) => row.id === "decision.dispatchReview")?.ok, false);
      const brokenCallbackRow = secondaryBrokenAudit.sourceRows.find((row) => row.id === guiReviewCallback.candidateId);
      assert.deepEqual(brokenCallbackRow && { ok: brokenCallbackRow.ok, violations: brokenCallbackRow.violations }, {
        ok: false,
        violations: [
          "client source route decision.dispatchReview targets an unverified server authorization descriptor",
        ],
      });
    }

    {
      const restoredAudit = auditDurableActionAuthorization(repoRoot, inputs, {
        sourceRoot: dir,
        only: ["decision-accept", "decision.accept"],
      });
      assert.equal(restoredAudit.rows.find((row) => row.id === "decision.accept")?.ok, true);
      assert.equal(restoredAudit.sourceRows.find((row) => row.id === guiAcceptClient.candidateId)?.ok, true);
    }
  },
);

function selectedSourceWitnesses(witnesses) {
  const constants = {
    ...inputs.constants,
    actionDeclarations: inputs.constants.actionDeclarations.map((action) => ({
      ...action,
      ontology: {
        ...action.ontology,
        sources: (action.ontology?.sources ?? []).filter((source) =>
          witnesses.some((id) => source.candidateId.endsWith(`:${id}`)),
        ),
      },
    })),
  };
  const only = constants.actionDeclarations.flatMap((action) =>
    action.ontology.sources.length ? [action.kind, ...action.ontology.sources.map((source) => source.route)] : [],
  );
  return { selectedInputs: { ...inputs, constants }, only };
}

// dec_7E44897ECDCAEF2B92EC66A260/CH1: registration must retain the real business authority.
partitionedTest("host migration and observation sources retain verified business and local authority", (t) => {
  const witnesses = [
    "053357f862e586963fdcff86efcf4395",
    "1950b6d7d109682e53f67218cfc6d731",
    "f68abf5f098fbd135b616c70ef93c661",
    "87c6fe90a713fc3ebb2c99fc3b53de3c",
    "5d4b654eeb40831ab2116e6b60b4aacc",
    "2b8047b354430909dfe3b369f1ef375a",
    "e4658bef15e769118f6f44bbdb3feb35",
    "bc516d54284b5c97aee57079bf7491bd",
    "85833909ab835513f6a37d3d00ce0f77",
    "033286848d57f3b00203615ef676d2c8",
    "85833909ab835513f6a37d3d00ce0f77:2",
    "97ac26b82a689aef98ce00ee87bc497b",
  ];
  const { selectedInputs, only } = selectedSourceWitnesses(witnesses);
  const result = auditDurableActionAuthorization(repoRoot, selectedInputs, { only });
  assert.equal(result.sourceRows.length, witnesses.length);
  for (const source of result.sourceRows.filter((row) => !row.ok)) t.diagnostic(JSON.stringify(source));
  for (const id of witnesses) {
    const source = result.sourceRows.find((row) => row.id.endsWith(`:${id}`));
    assert.ok(source, id);
    assert.ok(source.ok, `${source.id}: ${source.violations.join("; ")}; ${source.evidence.join("; ")}`);
  }
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1: edge-join rewrites rbac-bootstrap, but cannot own bootstrap sources.
partitionedTest(
  "a shared action source is sharded with its actual route rather than another descriptor of that action",
  () => {
    const { selectedInputs, only } = selectedSourceWitnesses(["97ac26b82a689aef98ce00ee87bc497b"]),
      durable = selectedInputs.descriptors.filter((descriptor) => descriptor.commandClass !== "repo-read"),
      count = 4,
      routeIndex = durable.findIndex((descriptor) => descriptor.id === "rbac-bootstrap"),
      otherIndex = durable.findIndex((descriptor) => descriptor.id === "edge-join");
    assert.notEqual(routeIndex % count, otherIndex % count);
    const owner = auditDurableActionAuthorization(repoRoot, selectedInputs, {
      only,
      shard: { index: routeIndex % count, count },
    });
    assert.equal(owner.sourceRows.length, 1);
    assert.ok(owner.sourceRows[0].ok, JSON.stringify(owner.sourceRows[0]));
    const other = auditDurableActionAuthorization(repoRoot, selectedInputs, {
      only,
      shard: { index: otherIndex % count, count },
    });
    assert.deepEqual(other.sourceRows, []);
  },
);

// dec_7E44897ECDCAEF2B92EC66A260/CH1: omitted generic tracking cannot replace host authority.
partitionedTest("host source validation remains mandatory after generic tracking is omitted", (t) => {
  const { selectedInputs, only } = selectedSourceWitnesses(["e4658bef15e769118f6f44bbdb3feb35"]);
  const inspect = (root) => {
    const result = auditDurableActionAuthorization(repoRoot, selectedInputs, { sourceRoot: root, only });
    assert.equal(result.rows.find((row) => row.id === "runtime-run").ok, true);
    assert.equal(result.sourceRows.length, 1);
    assert.equal(result.sourceRows[0].authority, "host-service-entry");
    return result.sourceRows[0];
  };
  assert.equal(inspect(repoRoot).ok, true);
  const dir = sourceCopy(t);
  const restore = edit(
    dir,
    "packages/daemon/src/daemon-host/daemon-host-runtime-api.ts",
    'runtimeIngress: async (repoId, action, auth) => {\n      context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);',
    'runtimeIngress: async (repoId, action, auth) => {\n      if (false) context.requireHostMode(repoId, commandDescriptorForAction("runtime-run"), auth);',
  );
  assert.equal(inspect(dir).ok, false);
  restore();
  assert.equal(inspect(dir).ok, true);
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1: callback shape never supplies the route's authorization.
partitionedTest("an independently proven migration callback still requires its owning route authorization", (t) => {
  const { selectedInputs, only } = selectedSourceWitnesses(["f68abf5f098fbd135b616c70ef93c661"]);
  const inspect = (root) => {
    const result = auditDurableActionAuthorization(repoRoot, selectedInputs, { sourceRoot: root, only });
    assert.equal(result.rows.length, 1);
    assert.equal(result.sourceRows.length, 1);
    return result;
  };
  assert.equal(inspect(repoRoot).sourceRows[0].ok, true);
  const dir = sourceCopy(t);
  const restore = edit(
    dir,
    queuedRoute,
    "queuedDecision = await authorizeAtCurrentCut()!;",
    "queuedDecision = undefined!;",
  );
  const rejected = inspect(dir);
  assert.equal(rejected.rows[0].ok, false);
  assert.equal(rejected.sourceRows[0].ok, false);
  assert.ok(rejected.findings.some((finding) => finding.includes(rejected.sourceRows[0].id)));
  restore();
  assert.equal(inspect(dir).sourceRows[0].ok, true);
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1: a green descriptor cannot repair a mismatched host scope.
function assertHostAdmissionScope(t, file, topology) {
  const { selectedInputs, only } = selectedSourceWitnesses([
    "e4658bef15e769118f6f44bbdb3feb35",
    "5d4b654eeb40831ab2116e6b60b4aacc",
  ]);
  const inspect = (root) => {
    const result = auditDurableActionAuthorization(repoRoot, selectedInputs, { sourceRoot: root, only });
    assert.equal(result.rows.find((row) => row.id === "runtime-run").ok, true);
    assert.equal(result.sourceRows.length, 2);
    return result.sourceRows;
  };
  assert.ok(inspect(repoRoot).every((row) => row.ok));
  const dir = sourceCopy(t);
  for (const replacement of [
    `"another-repository", ${topology}, auth`,
    `repoId, ${topology}, { ...auth, nodePrincipal: undefined }`,
  ]) {
    const member =
        file === "daemon-host-runtime-api.ts"
          ? "runtimeIngress: async (repoId, action, auth)"
          : "issueRuntimeWitness: async (repoId, runtimeSessionId, auth)",
      prefix = `${member} => {\n      `;
    const restore = edit(
      dir,
      `packages/daemon/src/daemon-host/${file}`,
      prefix + `context.requireHostMode(repoId, ${topology}, auth);`,
      prefix + `context.requireHostMode(${replacement});`,
    );
    assert.equal(inspect(dir).filter((row) => !row.ok).length, 1);
    restore();
  }
  assert.ok(inspect(dir).every((row) => row.ok));
}
partitionedTest("runtime ingress rejects another repository or authentication context", (t) => {
  assertHostAdmissionScope(t, "daemon-host-runtime-api.ts", 'commandDescriptorForAction("runtime-run")');
});
partitionedTest("runtime witness issuer rejects another repository or authentication context", (t) => {
  assertHostAdmissionScope(t, "daemon-host-control-api.ts", "ledgerWriteCommandTopology");
});

// dec_7E44897ECDCAEF2B92EC66A260/CH1: entry callback arguments must actually reach the source.
partitionedTest("migration sources fail when both entry paths replace addFact with an unused callback", (t) => {
  const { selectedInputs, only } = selectedSourceWitnesses(["87c6fe90a713fc3ebb2c99fc3b53de3c"]);
  const inspect = (root) => {
    const result = auditDurableActionAuthorization(repoRoot, selectedInputs, { sourceRoot: root, only });
    assert.equal(result.rows.find((row) => row.id === "migrate-import").ok, true);
    assert.equal(result.sourceRows.length, 1);
    return result.sourceRows[0];
  };
  assert.equal(inspect(repoRoot).ok, true);
  const dir = sourceCopy(t),
    file = "packages/daemon/src/daemon-host/migration-import.ts";
  const first = edit(dir, file, "}, addFact);", "}, () => undefined);");
  const second = edit(dir, file, "        addFact,\n      );", "        () => undefined,\n      );");
  assert.equal(inspect(dir).ok, false);
  second();
  first();
  assert.equal(inspect(dir).ok, true);
});

partitionedTest(
  "options.only narrows descriptor id, actionKind, and kindRewrite without unrelated baseline noise",
  () => {
    const byDescriptorId = auditDurableActionAuthorization(repoRoot, inputs, { only: ["settings.update"] });
    assert.deepEqual(
      byDescriptorId.rows.map((row) => [row.id, row.ok]),
      [["settings.update", true]],
    );
    assert.equal(byDescriptorId.sourceRows.length, 1);
    assert.equal(byDescriptorId.sourceRows[0]?.route, "settings.update");
    assert.equal(byDescriptorId.sourceRows[0]?.ok, true);
    assert.deepEqual(byDescriptorId.findings, []);

    const byActionKind = auditDurableActionAuthorization(repoRoot, inputs, { only: ["settings-update"] });
    assert.deepEqual(
      byActionKind.rows.map((row) => [row.id, row.ok]).sort((a, b) => a[0].localeCompare(b[0])),
      [
        ["settings-update", true],
        ["settings.update", true],
      ],
    );
    assert.equal(byActionKind.sourceRows.length, 5);
    assert.ok(byActionKind.sourceRows.every((row) => row.ok));
    assert.deepEqual(byActionKind.findings, []);

    const byRewriteId = auditDurableActionAuthorization(repoRoot, inputs, { only: ["edge-join"] });
    assert.deepEqual(
      byRewriteId.rows.map((row) => [row.id, row.kind, row.ok]),
      [["edge-join", "rbac-bootstrap", true]],
    );
    assert.ok(byRewriteId.sourceRows.length > 0);
    assert.ok(byRewriteId.sourceRows.every((row) => row.route === "edge-join" && row.ok));
    assert.deepEqual(byRewriteId.findings, []);

    const byRewriteAuthorizedKind = auditDurableActionAuthorization(repoRoot, inputs, {
      only: ["daemon-repo-register"],
    });
    assert.deepEqual(
      byRewriteAuthorizedKind.rows.map((row) => [row.id, row.kind, row.ok]).sort((a, b) => a[0].localeCompare(b[0])),
      [["daemon-repo-register", "daemon-repo-register", true]],
    );
    assert.ok(byRewriteAuthorizedKind.sourceRows.length > 0);
    assert.ok(byRewriteAuthorizedKind.sourceRows.every((row) => row.route === "daemon-repo-register" && row.ok));
    assert.deepEqual(byRewriteAuthorizedKind.findings, []);

    // Unrelated broken descriptors and unbacked sources do not leak into a narrowed selection.
    const unrelatedBrokenInputs = {
      ...inputs,
      constants: {
        ...inputs.constants,
        durableActionKinds: inputs.constants.durableActionKinds.filter((kind) => kind !== "task-create"),
        actionDeclarations: inputs.constants.actionDeclarations.map((action) =>
          action.kind === "task-create"
            ? {
                ...action,
                ontology: {
                  ...action.ontology,
                  sources: [
                    ...(action.ontology?.sources ?? []),
                    {
                      candidateId:
                        "action:packages/daemon:packages/daemon/src/daemon-host/task-action-catalog-runtime.ts#leakProbe:00000000",
                      route: "task-create",
                      role: "effect",
                    },
                  ],
                },
              }
            : action,
        ),
      },
    };
    const narrowedStillClean = auditDurableActionAuthorization(repoRoot, unrelatedBrokenInputs, {
      only: ["settings.update"],
    });
    assert.deepEqual(
      narrowedStillClean.rows.map((row) => [row.id, row.ok]),
      [["settings.update", true]],
    );
    assert.equal(narrowedStillClean.sourceRows.length, 1);
    assert.deepEqual(narrowedStillClean.findings, []);
    const narrowedToBroken = auditDurableActionAuthorization(repoRoot, unrelatedBrokenInputs, {
      only: ["task-create"],
    });
    assert.equal(narrowedToBroken.rows.find((row) => row.id === "task-create")?.ok, false);
    assert.ok(narrowedToBroken.findings.length > 0);

    // Conversely, breaking the selected action turns the narrowed audit red immediately.
    const selectedBrokenInputs = {
      ...inputs,
      constants: {
        ...inputs.constants,
        durableActionKinds: inputs.constants.durableActionKinds.filter((kind) => kind !== "settings-update"),
      },
    };
    const selectedBroken = auditDurableActionAuthorization(repoRoot, selectedBrokenInputs, {
      only: ["settings.update"],
    });
    assert.deepEqual(
      selectedBroken.rows.map((row) => [row.id, row.ok]),
      [["settings.update", false]],
    );
    assert.ok(selectedBroken.findings.some((finding) => finding.includes("settings.update")));
  },
);

// dec_88CAA23DE4907261D7ECB107ED/CH1: reusing ASTs must never reuse a proof.
partitionedTest("shared source graph rejects a changed authority after repeated green audits in either order", () => {
  const graph = baselineFlowGraph(),
    only = ["task-create"],
    current = { ...inputs, constants: { ...inputs.constants } },
    allowedKinds = inputs.constants.durableActionKinds,
    deniedKinds = allowedKinds.filter((kind) => kind !== "task-create");
  assert.equal(baselineFlowGraph().modules, graph.modules, "source analysis is constructed only once");
  // Keep the constants object's identity while changing the authority input. A fact
  // scope retained from the preceding audit would still fold the previous array.
  for (const sequence of [
    [true, true, false, true],
    [false, true, false],
  ]) {
    for (const allowed of sequence) {
      current.constants.durableActionKinds = allowed ? allowedKinds : deniedKinds;
      const result = auditDurableActionAuthorization(repoRoot, current, { graph, only, sourceIds: [] }),
        row = result.rows.find((row) => row.id === "task-create");
      assert.equal(row?.ok, allowed, JSON.stringify(row));
      if (!allowed) assert.ok(result.findings.length > 0);
    }
  }
  // Source reachability is unchanged by these authority facts. Check projection parity
  // once for each input; the sequence above exercises fresh owner proofs on every call.
  for (const allowed of [true, false]) {
    current.constants.durableActionKinds = allowed ? allowedKinds : deniedKinds;
    const full = auditDurableActionAuthorization(repoRoot, current, { graph, only });
    const descriptors = auditDurableActionAuthorization(repoRoot, current, { graph, only, sourceIds: [] });
    assert.deepEqual(descriptors.rows, full.rows, "descriptor proofs agree with the full source audit");
    assert.deepEqual(descriptors.sourceRows, []);
  }
});

partitionedTest("descriptor rows reject a source service whose allowed-decision enforcer is bypassed", (t) => {
  threeStage(t, ["task-transition"], (dir) =>
    edit(
      dir,
      "packages/daemon/src/daemon-host/repo-cell-proof.ts",
      'if (!binding.authorizationDecision || binding.authorizationDecision.outcome !== "allowed")',
      "if (false)",
    ),
  );
});

partitionedTest("authorization rejects a foreign route in a runtime action bundle", async (t) => {
  const root = worktreeCopy(t);
  const file = path.join(root, "packages/kernel/src/domain/action-source-facets/runtime-gui.generated.json");
  const bundles = JSON.parse(readFileSync(file, "utf8"));
  const baseline = inputs.constants.actionDeclarations.find(({ kind }) => kind === "task-submit");
  const expectedSource = baseline.ontology.sources.find(({ route }) => route === "task.submit");
  const [source] = bundles
    .flatMap(({ sources }) => sources["task-submit"] ?? [])
    .filter(({ candidateId }) => candidateId === expectedSource.candidateId);
  assert.equal(
    baseline.ontology.sources.find(({ candidateId }) => candidateId === source.candidateId).route,
    source.route,
  );

  source.route = "task-start";
  writeFileSync(file, JSON.stringify(bundles));
  await assert.rejects(loadAuthorizationInputs(root), (error) => {
    assert.equal(
      error.message,
      "task-submit: ontology source route task-start does not resolve to its owning authorization descriptor",
    );
    t.diagnostic(error.message);
    return true;
  });
});

for (const [count, assignments] of Object.entries(assignmentsByCount)) {
  assert.equal(partitionTestOrdinal, assignments.length, `every durable case has one of ${count} CI partitions`);
  assert.deepEqual(
    [...new Set(assignments)].sort((left, right) => left - right),
    Array.from({ length: Number(count) }, (_, index) => index + 1),
    "each CI partition runs durable cases",
  );
}
