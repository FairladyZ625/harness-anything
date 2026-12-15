// harness-test-tier: integration
import { after } from "node:test";
import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import assert from "node:assert/strict";
import { ownDaemonFixture } from "./daemon-cleanup.fixture.ts";

import { execFileSync, spawn, spawnSync } from "node:child_process";

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { createServer } from "node:net";

import { tmpdir } from "node:os";

import path from "node:path";

import {
  JsonRpcLineClient,
  connectSocket,
  requestDaemonJsonRpcAt,
} from "@harness-anything/daemon/internal/client/local-json-rpc-client";

import { streamAgentRuntimeAt } from "@harness-anything/daemon/internal/client/local-json-rpc-stream";

import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";

import { clearDaemonStoppedMarker } from "@harness-anything/daemon/internal/client/daemon-autostart";

import { openDaemonLifecycleLog, readDaemonLifecycleRecords } from "@harness-anything/daemon/internal/lifecycle-log";

import { currentDaemonProtocolVersion } from "@harness-anything/daemon/internal/protocol/version";

import { readDaemonPid } from "@harness-anything/daemon/internal/runtime";

import { openPersistentWriterEpoch } from "@harness-anything/storage";

import { cliDaemonServeLaunch } from "../src/daemon/client.ts";

import { seedSettingsEvent } from "../../daemon/test/repo-settings.fixture.ts";

import {
  canonicalEventWritePlan,
  REPLAY_TASK_GRAPH,
  taskLifecycleWritePlan,
  type AgentDefinitionSnapshot,
  type AgentRuntimeEventV1,
  type TaskEventV1,
} from "@harness-anything/kernel";
import {
  activateEmptyCanonicalGeneration,
  closeSqliteEventStoresUnder,
  makeTaskEventStore,
} from "@harness-anything/storage";
import { registerDaemonRepo } from "@harness-anything/storage";

import { WRITE_RECEIPT_SCHEMA } from "@harness-anything/kernel/internal/domain/receipt-domain-registry";

import { validateWriteReceipt } from "../../kernel/test/contracts/receipt-acceptance.fixtures.ts";

import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

const realm = await spawnKeycloak();
after(() => realm.close());
await realm.control({ op: "account", personId: "owner" });
for (const resource of [
  "autostart",
  "clean-autostart",
  "relay-admin",
  "relay-conflict",
  "relay-read",
  "runtime-bootstrap",
  "vertical-wedge",
  "runtime-attach-live",
  "vertical-disconnect",
  "vertical-unaffected",
  "diagnostic",
  "receipt-wait",
  "slow-warming",
  "executor-axis",
  "reinstate",
  "contract-receipt",
  "contract-lifecycle",
  "fact-supersedes-cli",
  "autostart-fail",
])
  await realm.control({
    op: "permit",
    personId: "owner",
    resource,
    actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
  });

const cli = path.resolve("packages/cli/src/index.ts");

function assertValidWriteReceipt(value: unknown): void {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  const allowed = new Set([...WRITE_RECEIPT_SCHEMA.required, ...WRITE_RECEIPT_SCHEMA.optional]),
    receipt = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => allowed.has(key)));
  assert.deepEqual(validateWriteReceipt(receipt), []);
}

function cliEnv(root: string, userRoot: string, actor?: string): NodeJS.ProcessEnv {
  const {
    HARNESS_ACTOR: _actor,
    HARNESS_DAEMON_ENDPOINT: _endpoint,
    HARNESS_DAEMON_REPO_ID: _repoId,
    HARNESS_DAEMON_ID: _daemonId,
    ...base
  } = process.env;
  return {
    ...base,
    HOME: path.join(root, ".home"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    HARNESS_DAEMON_USER_ROOT: userRoot,
    ...(actor ? { HARNESS_ACTOR: actor } : {}),
  };
}

function setup(authenticated = true): { parent: string; root: string; userRoot: string } {
  const parent = mkdtempSync(path.join(realpathSync.native(tmpdir()), "ha-autostart-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user");
  ownDaemonFixture({ parent, userRoot, daemonId: "default", env: cliEnv(root, userRoot) });
  setupRepository(parent, "repo");
  if (authenticated) {
    realm.bind(userRoot);
    signInAt(userRoot, "owner");
  }
  return { parent, root, userRoot };
}

function setupRepository(parent: string, name: string): string {
  const root = path.join(parent, name);
  cloneGoldenGitRepo(root, { variant: "basic" });
  mkdirSync(path.join(root, "harness"), { recursive: true });
  writeFileSync(path.join(root, "harness/harness.yaml"), "layout:\n  authoredRoot: harness\n", "utf8");
  git(root, "add", "harness/harness.yaml");
  git(root, "commit", "--quiet", "-m", "fixture");
  return root;
}

function register(root: string, userRoot: string, repoId: string): void {
  assert.equal(
    run(root, userRoot, ["init", "--repo-id", repoId, "--person-id", "owner", "--display-name", "Owner"]).ok,
    true,
  );
}

function registerSeeded(root: string, userRoot: string, repoId: string): void {
  assert.equal(
    run(root, userRoot, ["daemon", "repo", "register", "--repo-id", repoId, "--root", root, "--no-link"]).ok,
    true,
  );
}

function run(root: string, userRoot: string, args: readonly string[], actor?: string): Record<string, unknown> {
  const result = spawnSync(process.execPath, [cli, "--root", root, "--json", ...args], {
    encoding: "utf8",
    env: cliEnv(root, userRoot, actor),
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function runMaybeInProcess(
  root: string,
  userRoot: string,
  args: readonly string[],
  options: { readonly actor?: string; readonly json?: boolean; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  const json = options.json ?? true;
  return runCliInProcessWithOptions({
    argv: ["--root", root, ...(json ? ["--json"] : []), ...args],
    env: options.env ?? cliEnv(root, userRoot, options.actor),
    replaceEnv: true,
  });
}

async function runInProcess(
  root: string,
  userRoot: string,
  args: readonly string[],
  actor?: string,
): Promise<Record<string, unknown>> {
  const result = await runMaybeInProcess(root, userRoot, args, { actor, json: true });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function registerInProcess(root: string, userRoot: string, repoId: string): Promise<void> {
  assert.equal(
    (
      await runInProcess(root, userRoot, [
        "init",
        "--repo-id",
        repoId,
        "--person-id",
        "owner",
        "--display-name",
        "Owner",
      ])
    ).ok,
    true,
  );
}

async function publishedInProcess(
  root: string,
  userRoot: string,
  receipt: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const wait = ["--wait", "git_verified,worktree_visible", "--timeout-ms", "5000"];
  return runInProcess(root, userRoot, ["receipt", "show", String(receipt.opId), ...wait]);
}

async function statusOfInProcess(root: string, userRoot: string, taskId: string): Promise<string> {
  const shown = await runInProcess(root, userRoot, ["task", "show", taskId]);
  return (JSON.parse(String(shown.evidence)) as { task: { status: string } }).task.status;
}

async function stopInProcess(root: string, userRoot: string): Promise<void> {
  const pid = readDaemonPid(userRoot, "default");
  if (pid !== null) {
    await runMaybeInProcess(root, userRoot, ["daemon", "stop", "--daemon-id", "default"]);
    await waitForProcessExit(pid, 10_000).catch(() => undefined);
  }
}

// Writes return at durable acceptance; a test that reads Git or the worktree waits for both followers explicitly.
function published(root: string, userRoot: string, receipt: Record<string, unknown>): Record<string, unknown> {
  const wait = ["--wait", "git_verified,worktree_visible", "--timeout-ms", "5000"];
  return run(root, userRoot, ["receipt", "show", String(receipt.opId), ...wait]);
}

function waitForDaemonDown(userRoot: string): void {
  const socketPath = localUserDaemonEndpoint(userRoot, "default");
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (readDaemonPid(userRoot, "default") === null && !existsSync(socketPath)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  throw new Error("previous daemon did not drain before the autostart probe");
}

async function waitForFileContent(target: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const content = existsSync(target) ? readFileSync(target, "utf8").trim() : "";
    if (content) return content;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for content in ${target}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForProcessExit(pid: number, budgetMs = 2_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (processAlive(pid)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for process ${pid} to exit`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function delay<T>(milliseconds: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), milliseconds));
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function coded(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code: unknown }).code)
    : null;
}

function stop(root: string, userRoot: string): void {
  if (readDaemonPid(userRoot, "default") !== null)
    spawnSync(process.execPath, [cli, "--root", root, "--json", "daemon", "stop", "--daemon-id", "default"], {
      encoding: "utf8",
      env: cliEnv(root, userRoot),
    });
}

function statusOf(root: string, userRoot: string, taskId: string): string {
  const shown = run(root, userRoot, ["task", "show", taskId]);
  return (JSON.parse(String(shown.evidence)) as { task: { status: string } }).task.status;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function seedLegacyTask(root: string, userRoot: string, repoId: string, taskId: string): Promise<void> {
  const actor = { principal: { personId: "owner" }, executor: null } as const,
    event: TaskEventV1 = {
      schema: "task-event/v1",
      eventId: "event-contract-receipt",
      workspaceRevision: 1,
      opId: "op-contract-receipt",
      taskId,
      type: "task_created",
      actor,
      source: "local",
      occurredAt: "2026-08-18T00:00:00.000Z",
      payload: {
        task: {
          schema: "task/v2",
          taskId,
          title: "Legacy contract receipt",
          taskClass: "standard",
          status: "planned",
          graph: REPLAY_TASK_GRAPH,
          currentNode: "implementation",
          iteration: 0,
          createdBy: actor,
          completionGateIds: [],
          presetSnapshotDigest: null,
          pinned: false,
        },
      },
    };
  const authority = openPersistentWriterEpoch({ stateRoot: path.join(userRoot, "fleet"), holderId: "direct-store" }),
    lease = authority.acquire(repoId),
    store = makeTaskEventStore({
      repoId,
      rootDir: root,
      activationPreflight: activateEmptyCanonicalGeneration,
      writerFence: () => ({ repoId, holderId: lease.holderId, epoch: lease.epoch }),
    });
  try {
    store.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
    await store.drain();
  } finally {
    closeSqliteEventStoresUnder(root);
    authority.close();
  }
}

async function seedAttachableRuntime(
  root: string,
  userRoot: string,
  repoId: string,
  runtimeSessionId: string,
): Promise<void> {
  const actor = { principal: { personId: "owner" }, executor: null } as const,
    definition: AgentDefinitionSnapshot = {
      schema: "agent-definition-snapshot/v1",
      configVersion: 1,
      instanceId: "runtime-instance-attach-live",
      installationId: "runtime-installation-attach-live",
      kindId: "codex",
      providerId: "openai",
      model: "runtime-test-model",
      reasoningEffort: null,
      endpointKind: "official",
      baseUrlHash: null,
      authMode: "subscription",
    },
    at = (revision: number) => `2026-08-23T00:00:0${revision}.000Z`,
    authority = openPersistentWriterEpoch({ stateRoot: path.join(userRoot, "fleet"), holderId: "direct-store" }),
    lease = authority.acquire(repoId),
    store = makeTaskEventStore({
      repoId,
      rootDir: root,
      activationPreflight: activateEmptyCanonicalGeneration,
      writerFence: () => ({ repoId, holderId: lease.holderId, epoch: lease.epoch }),
    }),
    firstRevision = store.read().revision + 1;
  const events: AgentRuntimeEventV1[] = [
    {
      schema: "agent-runtime-event/v1",
      eventId: "event-runtime-installation-attach-live",
      workspaceRevision: firstRevision,
      opId: "op-runtime-installation-attach-live",
      type: "runtime_installation_observed",
      actor,
      source: "local",
      occurredAt: at(1),
      payload: {
        installationId: definition.installationId,
        kindId: definition.kindId,
        protocolFamily: "codex",
        hostRef: "host:local",
        version: "runtime-test",
        discoverySource: "wrapper",
        capabilities: ["structured_witness", "attach"],
      },
    },
    {
      schema: "agent-runtime-event/v1",
      eventId: "event-runtime-dispatch-attach-live",
      workspaceRevision: firstRevision + 1,
      opId: "op-runtime-dispatch-attach-live",
      type: "runtime_dispatch_requested",
      actor,
      source: "local",
      occurredAt: at(2),
      payload: {
        dispatchId: "dispatch_0123456789abcdef01234567",
        runtimeSessionId,
        instanceId: definition.instanceId,
        installationId: definition.installationId,
        kindId: definition.kindId,
        dispatchKey: "runtime-attach-live",
        definitionSnapshotRef: "artifact:runtime-definition/attach-live",
        definitionSnapshot: definition,
      },
    },
    {
      schema: "agent-runtime-event/v1",
      eventId: "event-runtime-started-attach-live",
      workspaceRevision: firstRevision + 2,
      opId: "op-runtime-started-attach-live",
      type: "runtime_session_started",
      actor,
      source: "local",
      occurredAt: at(3),
      payload: {
        runtimeSessionId,
        instanceId: definition.instanceId,
        installationId: definition.installationId,
        kindId: definition.kindId,
        definitionSnapshotRef: "artifact:runtime-definition/attach-live",
        launchGeneration: 1,
        attachable: true,
      },
    },
  ];
  try {
    for (const event of events)
      store.append({ event, plan: canonicalEventWritePlan(event, "agent-runtime/v1", event.opId), blobs: [] });
    await store.drain();
  } finally {
    closeSqliteEventStoresUnder(root);
    authority.close();
  }
}

async function probeRuntimeAttach(
  endpoint: string,
  repoId: string,
  runtimeSessionId: string,
): Promise<{ readonly status: string; readonly elapsedMs: number; readonly initialValues: number }> {
  const started = performance.now();
  let initialValues = 0;
  try {
    const detach = await streamAgentRuntimeAt({
      socketPath: endpoint,
      repoId,
      payload: { runtimeSessionId },
      onValue: () => {
        initialValues += 1;
      },
      timeoutMs: 2_000,
    });
    detach();
    return { status: "attached", elapsedMs: Math.round(performance.now() - started), initialValues };
  } catch (error) {
    return {
      status: error instanceof Error ? error.message : String(error),
      elapsedMs: Math.round(performance.now() - started),
      initialValues,
    };
  }
}

function spawnCli(
  root: string,
  userRoot: string,
  args: readonly string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "--root", root, "--json", ...args], {
      env: cliEnv(root, userRoot),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => resolve({ status, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

export {
  assert,
  execFileSync,
  spawn,
  spawnSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  createServer,
  tmpdir,
  path,
  JsonRpcLineClient,
  connectSocket,
  requestDaemonJsonRpcAt,
  streamAgentRuntimeAt,
  localUserDaemonEndpoint,
  clearDaemonStoppedMarker,
  openDaemonLifecycleLog,
  readDaemonLifecycleRecords,
  currentDaemonProtocolVersion,
  readDaemonPid,
  openPersistentWriterEpoch,
  cliDaemonServeLaunch,
  seedSettingsEvent,
  canonicalEventWritePlan,
  makeTaskEventStore,
  activateEmptyCanonicalGeneration,
  registerDaemonRepo,
  REPLAY_TASK_GRAPH,
  taskLifecycleWritePlan,
  WRITE_RECEIPT_SCHEMA,
  validateWriteReceipt,
  realizedTaskPlan,
  cli,
  assertValidWriteReceipt,
  cliEnv,
  setup,
  setupRepository,
  register,
  registerInProcess,
  registerSeeded,
  run,
  runInProcess,
  runMaybeInProcess,
  published,
  publishedInProcess,
  waitForDaemonDown,
  waitForFileContent,
  waitForProcessExit,
  delay,
  processAlive,
  coded,
  stop,
  stopInProcess,
  statusOf,
  statusOfInProcess,
  git,
  escapeRegExp,
  seedLegacyTask,
  seedAttachableRuntime,
  probeRuntimeAttach,
  spawnCli,
};
