// harness-test-tier: contract
import assert from "node:assert/strict";
import { realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildFlowGraph } from "../authorization-flow-graph.mjs";
import { intrinsicSupport, sourceWitnesses } from "../authorization-source-proof.mjs";
import { scanOntologyText } from "../ontology-closure-scan.mjs";
import { makeRepo } from "./helpers.mjs";
import { baselineAuthorizationInputs, baselineFlowGraph } from "./authorization-baseline.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

test("GUI renderer/preload client calls bind their business action and fail closed under daemon-local-state or server files", async () => {
  const { clientEntryEvidence, guiClientSource, technicalPortEvidence } = await import(
    "../authorization-source-proof.mjs"
  );
  const invokeFile = "packages/gui/src/renderer/api-client-invoke.ts";
  const todosFile = "packages/gui/src/renderer/todos-client.ts";
  const preloadFile = "packages/gui/src/preload/access-admin-preload.ts";
  const domFile = "packages/gui/src/renderer/theme-dom.ts";
  const serverFile = "packages/daemon/src/fake-server.ts";
  const files = {
    [invokeFile]:
      "export async function invoke(method: string, payload: unknown): Promise<unknown> { return [method, payload]; }\n",
    [todosFile]: [
      'import { invoke } from "./api-client-invoke.js";',
      "export const todosClient = {",
      '  add: (rootDir: string, title: string) => invoke("repo.todo.add", { rootDir, title }),',
      "};",
    ].join("\n"),
    [preloadFile]: [
      'const ACCESS_ADMIN_CHANNEL = "harness:access-admin";',
      "export const accessAdminPreloadApi = {",
      "  invoke: (channel: string, payload: unknown) => [channel, payload],",
      "  ask: (rootDir: string) => accessAdminPreloadApi.invoke(ACCESS_ADMIN_CHANNEL, { rootDir }),",
      "};",
    ].join("\n"),
    [domFile]: [
      '/// <reference lib="dom" />',
      'export function clearTheme() { document.documentElement.classList.remove("dark"); }',
    ].join("\n"),
    [serverFile]: [
      "export function serverWrite(method: string) { return invoke(method); }",
      "function invoke(method: string) { return method; }",
    ].join("\n"),
  };
  const { rootDir } = makeRepo(files);
  symlinkSync(realpathSync(path.join(repoRoot, "node_modules")), path.join(rootDir, "node_modules"), "dir");
  const graph = buildFlowGraph(rootDir, { sourceFiles: Object.keys(files) });
  const candidates = Object.entries(files).flatMap(([target, body]) =>
    scanOntologyText(target, body)
      .filter((row) => row.category === "action")
      .map((row) => ({ candidateId: row.id })),
  );
  const witnesses = [...sourceWitnesses(graph, candidates).values()];
  const todoNode = witnesses.find((node) => node.getText().includes('invoke("repo.todo.add"'));
  const preloadNode = witnesses.find((node) =>
    node.getText().includes("accessAdminPreloadApi.invoke(ACCESS_ADMIN_CHANNEL"),
  );
  const domNode = witnesses.find((node) => node.getText().includes('classList.remove("dark")'));
  const serverNode = witnesses.find((node) => node.getText() === "invoke(method)");
  assert.ok(todoNode && preloadNode && domNode && serverNode);

  assert.equal(guiClientSource(graph, todoNode), true);
  assert.equal(guiClientSource(graph, preloadNode), true);
  assert.equal(guiClientSource(graph, domNode), true);
  assert.equal(guiClientSource(graph, serverNode), false);

  const descriptors = [
    {
      id: "todo.add",
      actionKind: "todo-add",
      method: "repo.todo.add",
      guiBridgeMethod: "todoAdd",
      commandClass: "repo-write",
    },
    {
      id: "task.submit",
      actionKind: "task-submit",
      method: "repo.task.submit",
      guiBridgeMethod: "submitTask",
      commandClass: "repo-write",
    },
    {
      id: "node-unregister",
      actionKind: "access-manage",
      method: "daemon.rbac.manage",
      commandClass: "admin",
    },
  ];
  const todoAction = { kind: "todo-add", executionClass: "repo-write", ontology: {} };
  const taskSubmitAction = { kind: "task-submit", executionClass: "repo-write", ontology: {} };
  const accessAction = { kind: "access-manage", executionClass: "admin", ontology: {} };
  const localStateAction = {
    kind: "daemon-local-state",
    residency: { scope: "host-local" },
    ontology: { owner: "daemon", technical: true, authority: "local-process" },
    receiptSettlement: "none",
  };

  const todoPort = `${invokeFile}#invoke`;
  const preloadPort = `${preloadFile}#accessAdminPreloadApi.invoke`;
  const domPort = "node_modules/typescript/lib/lib.dom.d.ts#DOMTokenList.remove";
  const serverPort = `${serverFile}#invoke`;

  assert.ok(
    clientEntryEvidence(
      graph,
      todoNode,
      { role: "client", route: "todo.add", port: todoPort },
      todoAction,
      descriptors,
    ),
  );
  assert.ok(
    clientEntryEvidence(
      graph,
      preloadNode,
      { role: "client", route: "node-unregister", port: preloadPort },
      accessAction,
      descriptors,
    ),
  );
  // Mismatched route, mismatched owning action, or server file claiming role: "client" must fail closed.
  assert.equal(
    clientEntryEvidence(
      graph,
      todoNode,
      { role: "client", route: "task.submit", port: todoPort },
      todoAction,
      descriptors,
    ),
    null,
  );
  assert.equal(
    clientEntryEvidence(
      graph,
      todoNode,
      { role: "client", route: "task.submit", port: todoPort },
      taskSubmitAction,
      descriptors,
    ),
    null,
  );
  assert.equal(
    clientEntryEvidence(
      graph,
      serverNode,
      { role: "client", route: "todo.add", port: serverPort },
      todoAction,
      descriptors,
    ),
    null,
  );
  // Business GUI RPCs and daemon-forwarding IPC channels cannot hide under daemon-local-state.
  assert.equal(
    technicalPortEvidence(
      graph,
      todoNode,
      { role: "technical-port", route: "daemon-local-state", port: todoPort },
      localStateAction,
      descriptors,
    ),
    null,
  );
  assert.equal(
    technicalPortEvidence(
      graph,
      preloadNode,
      { role: "technical-port", route: "daemon-local-state", port: preloadPort },
      localStateAction,
      descriptors,
    ),
    null,
  );
  // Genuine process-local DOM mutations remain valid under daemon-local-state.
  assert.ok(
    technicalPortEvidence(
      graph,
      domNode,
      { role: "technical-port", route: "daemon-local-state", port: domPort },
      localStateAction,
      descriptors,
    ),
  );
});

test("GUI higher-order callback parameters resolve multiplexed business routes and reject unproven callbacks from daemon-local-state", async () => {
  const { clientEntryEvidence, clientEntryRequiredRoutes, resolvedGuiClientBindings, technicalPortEvidence } =
    await import("../authorization-source-proof.mjs");
  const invokeFile = "packages/gui/src/renderer/api-client-invoke.ts";
  const clientFile = "packages/gui/src/renderer/api-client.ts";
  const reviewFile = "packages/gui/src/renderer/decision-review-actions.ts";
  const taskFile = "packages/gui/src/renderer/task-actions.ts";
  const todosFile = "packages/gui/src/renderer/views/TodosView.tsx";
  const unprovenFile = "packages/gui/src/renderer/unproven-runner.ts";
  const files = {
    "packages/gui/package.json": JSON.stringify({ name: "@harness-anything/gui", type: "module" }),
    [invokeFile]: [
      "export async function invoke(method: string, payload?: unknown) {",
      "  return { method, payload };",
      "}",
    ].join("\n"),
    [clientFile]: [
      'import { invoke } from "./api-client-invoke.ts";',
      "export const harnessClient = {",
      '  respondReview: (repoId: string) => invoke("repo.decision.respondReview", { repoId }),',
      '  dispatchReview: (repoId: string) => invoke("repo.decision.dispatchReview", { repoId }),',
      '  async pinTask(repoId: string) { return invoke("repo.task.pin", { repoId }); },',
      '  async unpinTask(repoId: string) { return invoke("repo.task.unpin", { repoId }); },',
      "};",
      "export const todosClient = {",
      '  add: (repoId: string, text: string) => invoke("repo.todo.add", { repoId, text }),',
      '  done: (repoId: string, id: string) => invoke("repo.todo.done", { repoId, id }),',
      "};",
    ].join("\n"),
    [reviewFile]: [
      'import { harnessClient } from "./api-client.ts";',
      "export function useDecisionReviewActions(repoId: string) {",
      "  const exec = async (write: () => Promise<unknown>) => {",
      "    const receipt = await write();",
      "    return receipt;",
      "  };",
      "  return {",
      "    respond: () => exec(() => harnessClient.respondReview(repoId)),",
      "    dispatch: () => exec(() => harnessClient.dispatchReview(repoId)),",
      "  };",
      "}",
    ].join("\n"),
    [taskFile]: [
      'import { useCallback } from "react";',
      'import { harnessClient } from "./api-client.ts";',
      "export function useTaskActions(repoId: string) {",
      "  const once = useCallback((run: () => Promise<unknown>) => run(), []);",
      "  const setTaskPin = (pinned: boolean) =>",
      "    once(() => (pinned ? harnessClient.pinTask : harnessClient.unpinTask)(repoId));",
      "  return { setTaskPin };",
      "}",
    ].join("\n"),
    [todosFile]: [
      'import { useMutation } from "@tanstack/react-query";',
      'import { todosClient } from "../api-client.ts";',
      "export function TodosView({ repoId }: { readonly repoId: string }) {",
      "  const mutation = useMutation({",
      "    mutationFn: (run: () => Promise<unknown>) => run(),",
      "  });",
      '  const addNow = () => mutation.mutate(() => todosClient.add(repoId, "x"));',
      "  return <TodoActions repoId={repoId} run={(run) => mutation.mutate(run)} onAdd={addNow} />;",
      "}",
      "function TodoActions({ repoId, run }: { readonly repoId: string; readonly run: (cb: () => Promise<unknown>) => void; readonly onAdd: () => void }) {",
      '  const completeOne = () => run(() => todosClient.done(repoId, "1"));',
      "  return <div>{String(Boolean(completeOne))}</div>;",
      "}",
    ].join("\n"),
    [unprovenFile]: [
      "export function uncalledRunner(write: () => Promise<void>) {",
      "  return write();",
      "}",
      "export function opaqueRunner(run: () => Promise<void>) {",
      "  return run();",
      "}",
      "export function callOpaque(ext: { readonly next: () => Promise<void> }) {",
      "  return opaqueRunner(ext.next);",
      "}",
      "const applyLocal = (update: (n: number) => number) => update(1);",
      "export const localResult = applyLocal((x) => x + 1);",
    ].join("\n"),
  };
  const { rootDir } = makeRepo(files);
  symlinkSync(realpathSync(path.join(repoRoot, "node_modules")), path.join(rootDir, "node_modules"), "dir");
  const graph = buildFlowGraph(rootDir, { sourceFiles: Object.keys(files).filter((f) => /\.tsx?$/u.test(f)) });
  const candidates = Object.entries(files).flatMap(([target, body]) =>
    scanOntologyText(target, body)
      .filter((row) => row.category === "action")
      .map((row) => ({ candidateId: row.id })),
  );
  const witnesses = sourceWitnesses(graph, candidates);
  const nodeFor = (fileFragment, textFragment) =>
    [...witnesses.entries()].find(([id, node]) => id.includes(fileFragment) && node.getText() === textFragment)?.[1];

  const writeNode = nodeFor("decision-review-actions.ts", "write()");
  const onceRunNode = nodeFor("task-actions.ts", "run()");
  const mutationRunNode = nodeFor("TodosView.tsx#TodosView.mutation.mutationFn", "run()");
  const childDoneNode = [...witnesses.entries()].find(
    ([id, node]) => id.includes("TodosView.tsx#TodoActions") && node.getText().startsWith("run("),
  )?.[1];
  const uncalledNode = nodeFor("unproven-runner.ts#uncalledRunner", "write()");
  const opaqueNode = nodeFor("unproven-runner.ts#opaqueRunner", "run()");
  const localNode = nodeFor("unproven-runner.ts#applyLocal", "update(1)");
  assert.ok(writeNode && onceRunNode && mutationRunNode && childDoneNode && uncalledNode && opaqueNode && localNode);

  const descriptors = [
    {
      id: "decision.respondReview",
      actionKind: "decision-respond-review",
      method: "repo.decision.respondReview",
      commandClass: "repo-write",
    },
    {
      id: "decision.dispatchReview",
      actionKind: "decision-dispatch-review",
      method: "repo.decision.dispatchReview",
      commandClass: "repo-write",
    },
    { id: "task.pin", actionKind: "entity-pin", method: "repo.task.pin", commandClass: "repo-write" },
    { id: "task.unpin", actionKind: "entity-unpin", method: "repo.task.unpin", commandClass: "repo-write" },
    { id: "todo.add", actionKind: "todo-add", method: "repo.todo.add", commandClass: "repo-write" },
    { id: "todo.done", actionKind: "todo-done", method: "repo.todo.done", commandClass: "repo-write" },
  ];
  const localStateAction = {
    kind: "daemon-local-state",
    residency: { scope: "host-local" },
    ontology: { owner: "daemon", technical: true, authority: "local-process" },
    receiptSettlement: "none",
  };
  const respondAction = { kind: "decision-respond-review", executionClass: "repo-write", ontology: {} };
  const pinAction = { kind: "entity-pin", executionClass: "repo-write", ontology: {} };
  const todoAddAction = { kind: "todo-add", executionClass: "repo-write", ontology: {} };
  const todoDoneAction = { kind: "todo-done", executionClass: "repo-write", ontology: {} };

  // 1. Direct callable parameter `write()` resolves both review routes, passes clientEntryEvidence, and rejects daemon-local-state.
  const reviewResolved = resolvedGuiClientBindings(graph, writeNode, descriptors);
  assert.equal(reviewResolved.viaCallbackParam, true);
  assert.equal(reviewResolved.hasUnprovenCallback, false);
  assert.deepEqual(
    reviewResolved.bindings.map((b) => b.route),
    ["decision.dispatchReview", "decision.respondReview"],
  );
  const writePort = `${reviewFile}#useDecisionReviewActions.exec.write`;
  assert.ok(
    clientEntryEvidence(
      graph,
      writeNode,
      { role: "client", route: "decision.respondReview", port: writePort },
      respondAction,
      descriptors,
    ),
  );
  assert.deepEqual(
    clientEntryRequiredRoutes(
      graph,
      writeNode,
      { role: "client", route: "decision.respondReview", port: writePort },
      respondAction,
      descriptors,
    ),
    ["decision.dispatchReview", "decision.respondReview"],
  );
  assert.equal(
    clientEntryEvidence(
      graph,
      writeNode,
      { role: "client", route: "todo.add", port: writePort },
      todoAddAction,
      descriptors,
    ),
    null,
  );
  assert.equal(
    technicalPortEvidence(
      graph,
      writeNode,
      { role: "technical-port", route: "daemon-local-state", port: writePort },
      localStateAction,
      descriptors,
    ),
    null,
  );

  // 2. useCallback-wrapped `once` + conditional callee `(pinned ? pinTask : unpinTask)` resolves both routes and rejects daemon-local-state.
  const taskResolved = resolvedGuiClientBindings(graph, onceRunNode, descriptors);
  assert.deepEqual(
    taskResolved.bindings.map((b) => b.route),
    ["task.pin", "task.unpin"],
  );
  const oncePort = `${taskFile}#useTaskActions.once.run`;
  assert.ok(
    clientEntryEvidence(
      graph,
      onceRunNode,
      { role: "client", route: "task.pin", port: oncePort },
      pinAction,
      descriptors,
    ),
  );
  assert.equal(
    technicalPortEvidence(
      graph,
      onceRunNode,
      { role: "technical-port", route: "daemon-local-state", port: oncePort },
      localStateAction,
      descriptors,
    ),
    null,
  );

  // 3. useMutation({ mutationFn: (run) => run() }) resolves direct mutate() + JSX prop handoffs while keeping child callsite 1:1.
  const mutResolved = resolvedGuiClientBindings(graph, mutationRunNode, descriptors);
  assert.deepEqual(
    mutResolved.bindings.map((b) => b.route),
    ["todo.add", "todo.done"],
  );
  const mutPort = `${todosFile}#TodosView.mutation.mutationFn.run`;
  assert.ok(
    clientEntryEvidence(
      graph,
      mutationRunNode,
      { role: "client", route: "todo.add", port: mutPort },
      todoAddAction,
      descriptors,
    ),
  );
  assert.equal(
    technicalPortEvidence(
      graph,
      mutationRunNode,
      { role: "technical-port", route: "daemon-local-state", port: mutPort },
      localStateAction,
      descriptors,
    ),
    null,
  );
  const childResolved = resolvedGuiClientBindings(graph, childDoneNode, descriptors);
  assert.equal(childResolved.viaCallbackParam, false);
  assert.deepEqual(
    childResolved.bindings.map((b) => b.route),
    ["todo.done"],
  );
  assert.ok(
    clientEntryEvidence(
      graph,
      childDoneNode,
      { role: "client", route: "todo.done", port: `${todosFile}#TodoActions.run` },
      todoDoneAction,
      descriptors,
    ),
  );

  // 4. Unknown callback reachability (0 callers or opaque argument) MUST fail closed on daemon-local-state AND clientEntryEvidence.
  for (const [node, port] of [
    [uncalledNode, `${unprovenFile}#uncalledRunner.write`],
    [opaqueNode, `${unprovenFile}#opaqueRunner.run`],
  ]) {
    const res = resolvedGuiClientBindings(graph, node, descriptors);
    assert.equal(res.hasUnprovenCallback, true);
    assert.equal(
      technicalPortEvidence(
        graph,
        node,
        { role: "technical-port", route: "daemon-local-state", port },
        localStateAction,
        descriptors,
      ),
      null,
    );
    assert.equal(
      clientEntryEvidence(graph, node, { role: "client", route: "todo.add", port }, todoAddAction, descriptors),
      null,
    );
  }

  // 5. Statically proven local-only callback updater still passes daemon-local-state.
  const localPort = `${unprovenFile}#applyLocal.update`;
  const localResolved = resolvedGuiClientBindings(graph, localNode, descriptors);
  assert.equal(localResolved.hasUnprovenCallback, false);
  assert.equal(localResolved.reachesDaemonTransport, false);
  assert.ok(
    technicalPortEvidence(
      graph,
      localNode,
      { role: "technical-port", route: "daemon-local-state", port: localPort },
      localStateAction,
      descriptors,
    ),
  );
});

test("GUI source-proof resolves omitted optional callbacks, concrete class methods on parameters, forwarded hooks, and stream disposer ref maps", async () => {
  const { clientEntryEvidence, resolvedGuiClientBindings, technicalPortEvidence } = await import(
    "../authorization-source-proof.mjs"
  );
  const invokeFile = "packages/gui/src/renderer/api-client-invoke.ts";
  const transportFile = "packages/gui/src/renderer/gui-transport.ts";
  const featureFile = "packages/gui/src/renderer/runtime-feature.tsx";
  const files = {
    "packages/gui/package.json": JSON.stringify({ name: "@harness-anything/gui", type: "module" }),
    [invokeFile]: [
      "export async function invoke(method: string, payload?: unknown) {",
      "  return { method, payload };",
      "}",
    ].join("\n"),
    [transportFile]: [
      "export function guiTransport() {",
      "  return { subscribe: (_method: string, _params: object, _receive: () => void) => () => undefined };",
      "}",
    ].join("\n"),
    [featureFile]: [
      'import { useMemo, useRef } from "react";',
      'import { invoke } from "./api-client-invoke.ts";',
      'import { guiTransport } from "./gui-transport.ts";',
      "class RowLog {",
      "  dropOldest() { return 0; }",
      "}",
      "function appendRow(rows: RowLog) {",
      "  return rows.dropOldest();",
      "}",
      "function useInnerHistory() {",
      '  return { run: () => invoke("repo.todo.add", {}) };',
      "}",
      "function useForwardedHistory() {",
      "  const inner = useInnerHistory();",
      "  return inner;",
      "}",
      "function useOptionalRefresh(refresh?: () => Promise<unknown>) {",
      "  const run = async () => {",
      "    const r = new RowLog();",
      "    appendRow(r);",
      '    await invoke("repo.task.pin", {});',
      "    await refresh?.();",
      "  };",
      "  return useMemo(() => ({ run }), []);",
      "}",
      "export function FeatureView() {",
      "  const omitted = useOptionalRefresh();",
      "  const forwarded = useForwardedHistory();",
      "  const stops = useRef(new Map<string, () => void>());",
      '  const stop = guiTransport().subscribe("repo.terminal.attach", { sessionId: "s1" }, () => undefined);',
      '  stops.current.set("s1", stop);',
      "  const run = (fn: () => void) => fn();",
      '  const closeOne = () => run(stops.current.get("s1") ?? (() => undefined));',
      "  return <div>{String(Boolean(omitted.run()) && Boolean(forwarded.run()) && Boolean(closeOne))}</div>;",
      "}",
    ].join("\n"),
  };
  const { rootDir } = makeRepo(files);
  symlinkSync(realpathSync(path.join(repoRoot, "node_modules")), path.join(rootDir, "node_modules"), "dir");
  const graph = buildFlowGraph(rootDir, { sourceFiles: [invokeFile, transportFile, featureFile] });
  const candidates = scanOntologyText(featureFile, files[featureFile])
    .filter((row) => row.category === "action")
    .map((row) => ({ candidateId: row.id }));
  const witnesses = sourceWitnesses(graph, candidates);
  const execNode = [...witnesses.values()].find((n) => n.getText() === "omitted.run()");
  const forwardedNode = [...witnesses.values()].find((n) => n.getText() === "forwarded.run()");
  const closeNode = [...witnesses.values()].find(
    (n) => n.getText() === 'run(stops.current.get("s1") ?? (() => undefined))',
  );
  assert.ok(execNode && forwardedNode && closeNode);

  const descriptors = [
    { id: "task.pin", actionKind: "entity-pin", method: "repo.task.pin", commandClass: "repo-write" },
    { id: "todo.add", actionKind: "todo-add", method: "repo.todo.add", commandClass: "repo-write" },
  ];
  const pinAction = { kind: "entity-pin", executionClass: "repo-write", ontology: {} };
  const todoAddAction = { kind: "todo-add", executionClass: "repo-write", ontology: {} };
  const localStateAction = {
    kind: "daemon-local-state",
    residency: { scope: "host-local" },
    ontology: { owner: "daemon", technical: true, authority: "local-process" },
    receiptSettlement: "none",
  };

  const execRes = resolvedGuiClientBindings(graph, execNode, descriptors);
  assert.equal(execRes.hasUnprovenCallback, false);
  assert.deepEqual(
    execRes.bindings.map((b) => b.route),
    ["task.pin"],
  );
  assert.ok(
    clientEntryEvidence(
      graph,
      execNode,
      { role: "client", route: "task.pin", port: `${featureFile}#useOptionalRefresh.run` },
      pinAction,
      descriptors,
    ),
  );

  const fwdRes = resolvedGuiClientBindings(graph, forwardedNode, descriptors);
  assert.equal(fwdRes.hasUnprovenCallback, false);
  assert.deepEqual(
    fwdRes.bindings.map((b) => b.route),
    ["todo.add"],
  );
  assert.ok(
    clientEntryEvidence(
      graph,
      forwardedNode,
      { role: "client", route: "todo.add", port: `${featureFile}#useInnerHistory.run` },
      todoAddAction,
      descriptors,
    ),
  );

  const closeRes = resolvedGuiClientBindings(graph, closeNode, descriptors);
  assert.equal(closeRes.hasUnprovenCallback, false);
  assert.equal(closeRes.reachesDaemonTransport, false);
  assert.ok(
    technicalPortEvidence(
      graph,
      closeNode,
      { role: "technical-port", route: "daemon-local-state", port: `${featureFile}#FeatureView.run` },
      localStateAction,
      descriptors,
    ),
  );
});

test("React.lazy named-export routes preserve GUI client source evidence", async () => {
  const { clientEntryEvidence, resolvedGuiClientBindings } = await import("../authorization-source-proof.mjs");
  const inputs = await baselineAuthorizationInputs();
  const handoffSources = inputs.constants.actionDeclarations.flatMap((action) =>
    (action.ontology?.sources ?? [])
      .filter((source) => source.candidateId.includes("RuntimeHandoff.tsx#RuntimeHandoff"))
      .map((source) => ({ action, source })),
  );
  assert.equal(handoffSources.length, 3);

  const graph = baselineFlowGraph();
  const witnesses = sourceWitnesses(
    graph,
    handoffSources.map(({ source }) => source),
  );
  for (const { action, source } of handoffSources) {
    const node = witnesses.get(source.candidateId);
    assert.ok(node, `missing witness for ${source.candidateId}`);
    const resolved = resolvedGuiClientBindings(graph, node, inputs.descriptors);
    assert.equal(resolved.reachesDaemonTransport, true, source.candidateId);
    assert.equal(resolved.hasUnprovenCallback, false, source.candidateId);
    assert.ok(
      clientEntryEvidence(graph, node, source, action, inputs.descriptors),
      `expected clientEntryEvidence for ${source.candidateId}`,
    );
  }
});

test("all live non-main GUI client and daemon-local-state sources pass source proof and reject local evasion", async () => {
  const { clientEntryEvidence, clientEntryRequiredRoutes, resolvedGuiClientBindings, technicalPortEvidence } =
    await import("../authorization-source-proof.mjs");
  const inputs = await baselineAuthorizationInputs();
  const isNonMainGui = (candidateId) =>
    candidateId.startsWith("action:packages/gui:") &&
    !candidateId.startsWith("action:packages/gui:packages/gui/src/main/");

  const guiClientPairs = inputs.constants.actionDeclarations.flatMap((action) =>
    (action.ontology?.sources ?? [])
      .filter((source) => source.role === "client" && isNonMainGui(source.candidateId))
      .map((source) => ({ action, source })),
  );
  const localState = inputs.constants.actionDeclarations.find((action) => action.kind === "daemon-local-state");
  const guiLocalSources = (localState?.ontology?.sources ?? []).filter((source) => isNonMainGui(source.candidateId));
  // dec_89D06D7360CBEC09795F7B12EC/CH3 binds renderer clients directly to the declared routes.
  // dec_4276A0CEACD4D402F122295925/CH1 adds 4 living-dossier client callsites (+1 action kind: dossier-synthesize).
  // dec_AAEC26DBB6F23BDF80876ABB2C/CH5 adds 3 center-settings preload callsites (+2 action kinds: fleet-center-switchover, fleet-center-relocate).
  // dec_166C5D2EAB57F8BCA3F15107E2/CH2,CH4 adds 3 channel/peer client callsites (+2 action kinds: peer-reply, peer-promote).
  // task_211789c20aee8c48a40535b9ac (dec_166C5D2EAB57F8BCA3F15107E2/CH1,CH4) adds 5 resident CEO renderer callsites (+4 action kinds: ceo-config, ceo-start, ceo-stop, ceo-chat; status binds repository-read).
  // task_0c21f32136a93ca9edd13b16e5 adds 4 resident CEO renderer callsites (+2 action kinds: ceo-approve, ceo-reject; history and proposals bind repository-read).
  // task_c5938d66941e48971d1d112178 adds 1 archived submission artifact read callsite (harnessClient.getSubmissionArtifacts -> repository-read).
  assert.equal(guiClientPairs.length, 264);
  assert.equal(new Set(guiClientPairs.map(({ action }) => action.kind)).size, 97);
  // Stream cancellation adds two local support sites, with source proof for every entry.
  // task_4b278f23905b1cb00ab2c6d2fd adds 4 host-local edge-upgrade callsites (3 preload IPC channels + UpdatesSettingsPanel.executeEdgeAction).
  assert.equal(guiLocalSources.length, 117);

  const allSources = [...guiClientPairs.map(({ source }) => source), ...guiLocalSources];
  const graph = baselineFlowGraph();
  const witnesses = sourceWitnesses(graph, allSources);
  const durableIds = new Set(inputs.descriptors.filter((d) => d.commandClass !== "repo-read").map((d) => d.id));

  for (const { action, source } of guiClientPairs) {
    const node = witnesses.get(source.candidateId);
    assert.ok(node, `missing witness for ${source.candidateId}`);
    assert.ok(
      clientEntryEvidence(graph, node, source, action, inputs.descriptors),
      `expected clientEntryEvidence for ${source.candidateId} (${action.kind})`,
    );
    const routes = clientEntryRequiredRoutes(graph, node, source, action, inputs.descriptors);
    if (action.executionClass !== "repo-read") {
      assert.ok(routes.length >= 1, `expected required routes for ${source.candidateId}`);
      for (const route of routes) {
        assert.ok(durableIds.has(route), `missing durable server descriptor ${route} for ${source.candidateId}`);
      }
    }
    assert.equal(
      technicalPortEvidence(
        graph,
        node,
        { ...source, role: "technical-port", route: "daemon-local-state" },
        localState,
        inputs.descriptors,
      ),
      null,
      `expected technicalPortEvidence to reject GUI client ${source.candidateId}`,
    );
  }

  for (const source of guiLocalSources) {
    const node = witnesses.get(source.candidateId);
    assert.ok(node, `missing witness for local GUI source ${source.candidateId}`);
    if (source.role === "support") {
      assert.ok(intrinsicSupport(graph, node), `expected intrinsicSupport for ${source.candidateId}`);
    } else {
      assert.ok(
        technicalPortEvidence(graph, node, source, localState, inputs.descriptors),
        `expected technicalPortEvidence for ${source.candidateId}`,
      );
    }
  }

  // Unmapped non-read RPC in a callback runner branch must fail closed (hasUnprovenCallback = true) rather than silently dropping the route.
  const reviewPair = guiClientPairs.find(({ source }) =>
    source.candidateId.includes("decision-review-actions.ts#useDecisionReviewActions.run.receipt"),
  );
  assert.ok(reviewPair);
  const reviewNode = witnesses.get(reviewPair.source.candidateId);
  const droppedDispatchDescriptors = inputs.descriptors.filter((d) => d.id !== "decision.dispatchReview");
  const droppedResolved = resolvedGuiClientBindings(graph, reviewNode, droppedDispatchDescriptors);
  assert.equal(droppedResolved.hasUnprovenCallback, true);
  assert.equal(
    clientEntryEvidence(graph, reviewNode, reviewPair.source, reviewPair.action, droppedDispatchDescriptors),
    null,
  );
});
