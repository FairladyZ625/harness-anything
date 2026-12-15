import { spawnKeycloak, signInAt } from "../../daemon/test/keycloak.fixtures.ts";
import { deriveBasePolicyGroups, effectivePolicyGroupScopes } from "@harness-anything/kernel";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, type TestContext } from "node:test";
import { writeProviderExecutable } from "../../daemon/test/fixtures/runtime-stub.ts";
import { unattendedRulingContract } from "@harness-anything/daemon/internal/runtime-spawn-mission";
import { renderDispatchPrompt } from "@harness-anything/daemon/internal/runtime-spawn-prompt";
import { makeTaskEventReader } from "@harness-anything/storage";
import { localUserDaemonEndpoint } from "../src/daemon/client.ts";
import { realizedTaskPlan as realizedPlan } from "../../../tools/fixtures/task-plan.mjs";
import { waitForValue } from "../../../tools/fixtures/wait-for-condition.ts";
import { ownDaemonFixture } from "./daemon-cleanup.fixture.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";
import { readDaemonLifecycleGeneration } from "@harness-anything/daemon/internal/lifecycle-log";

const realm = await spawnKeycloak();
after(() => realm.close());
await realm.control({ op: "account", personId: "owner" });
await realm.control({
  op: "permit",
  personId: "owner",
  resource: "runtime-cli",
  actions: effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"),
});

export const cli = path.resolve("packages/cli/src/index.ts");

const DEFAULT_CLI_SYNC_TIMEOUT_MS = 60_000;

export async function run(
  root: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  timeoutMs = DEFAULT_CLI_SYNC_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const result = await runMaybe(root, env, args, timeoutMs);
  assert.equal(result.status, 0, `${result.stderr}\n${JSON.stringify(result.receipt)}`);
  return result.receipt;
}
// Writes return at durable acceptance; a test that reads Git or the worktree waits for both followers explicitly.
export async function published(
  root: string,
  env: NodeJS.ProcessEnv,
  receipt: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const wait = ["--wait", "git_verified,worktree_visible", "--timeout-ms", "5000"];
  return run(root, env, ["receipt", "show", String(receipt.opId), ...wait]);
}
export async function runMaybe(
  root: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  timeoutMs = DEFAULT_CLI_SYNC_TIMEOUT_MS,
): Promise<{
  readonly status: number | null;
  readonly pid: number | undefined;
  readonly receipt: Record<string, unknown>;
  readonly stderr: string;
}> {
  const result = await runCliInProcessWithOptions({
    argv: ["--root", root, "--json", ...args],
    env,
    replaceEnv: true,
    timeoutMs,
  });
  let receipt: Record<string, unknown> = {};
  if (result.stdout.trim()) {
    try {
      receipt = JSON.parse(result.stdout) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `CLI command ${JSON.stringify(args)} returned invalid JSON (status=${String(result.status)}): ${error instanceof Error ? error.message : String(error)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        { cause: error },
      );
    }
  }
  return {
    status: result.status,
    pid: undefined,
    receipt,
    stderr: result.stderr,
  };
}
export function runSpawnMaybe(
  root: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  timeoutMs = DEFAULT_CLI_SYNC_TIMEOUT_MS,
): {
  readonly status: number | null;
  readonly pid: number | undefined;
  readonly receipt: Record<string, unknown>;
  readonly stderr: string;
} {
  const result = spawnSync(process.execPath, [cli, "--root", root, "--json", ...args], {
    encoding: "utf8",
    env,
    timeout: timeoutMs,
  });
  if (result.error) {
    throw new Error(
      `CLI command ${JSON.stringify(args)} failed before exit (timeoutMs=${timeoutMs}, status=${String(result.status)}, signal=${String(result.signal)}): ${result.error.message}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      { cause: result.error },
    );
  }
  let receipt: Record<string, unknown> = {};
  if (result.stdout.trim()) {
    try {
      receipt = JSON.parse(result.stdout) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `CLI command ${JSON.stringify(args)} returned invalid JSON (status=${String(result.status)}, signal=${String(result.signal)}): ${error instanceof Error ? error.message : String(error)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        { cause: error },
      );
    }
  }
  return {
    status: result.status,
    pid: result.pid,
    receipt,
    stderr: result.stderr,
  };
}
export function runAsync(
  root: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
): Promise<{
  readonly status: number | null;
  readonly pid: number | undefined;
  readonly receipt: Record<string, unknown>;
  readonly stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "--root", root, "--json", ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (status) =>
      resolve({
        status,
        pid: child.pid,
        receipt: stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {},
        stderr,
      }),
    );
  });
}

function writeProvider(target: string, version: string): void {
  writeProviderExecutable(
    target,
    `const fs = require("node:fs");\nconst args = process.argv.slice(2);\nif (args[0] === "--version") { console.log("codex ${version}"); process.exit(0); }\nif (args[0] === "login" && args[1] === "status") process.exit(0);\nif (args[0] === "app-server") process.exit(0);\nconst prompt = fs.readFileSync(0, "utf8"), assignment = "\\n# Assigned Mission\\n", assignmentOffset = prompt.indexOf(assignment), mission = assignmentOffset < 0 ? prompt : prompt.slice(assignmentOffset + assignment.length), taskMission = mission.split("\\n\\n# Previous runtime continuation context\\n")[0], body = taskMission.includes("# 台账查询引导") ? taskMission.split("\\n\\n").at(-1) : taskMission, secret = "sk-runtime-secret-1234567890";\nif (prompt.includes("failure:empty")) process.exit(1);\nif (prompt.includes("failure:secret")) process.stderr.write("OPENAI_API_KEY=" + secret + "\\n", () => process.exit(1));\nelse if (prompt.includes("failure:structured")) process.stdout.write([JSON.stringify({ type: "thread.started", thread_id: "provider-cli-session" }), JSON.stringify({ type: "turn.failed", error: { message: "structured provider failure", apiToken: secret } })].join("\\n") + "\\n", () => process.exit(1));\nelse { const resumed = args[0] === "exec" && args[1] === "resume", readOnly = body === "read-only", noAction = body === "no-action";\nif (readOnly && !args.includes("read-only")) process.exit(9);\nconst session = resumed ? args.at(-2) : "provider-cli-session";\nconst batch = body.includes("batch hold"), mark = (event) => { if (batch) fs.appendFileSync(".batch-tracker", event + "\\n"); };\nconst emit = () => { mark("start"); console.log(JSON.stringify({ type: "thread.started", thread_id: session })); if (readOnly) console.log(JSON.stringify({ type: "item.completed", item: { id: "inspect", type: "command_execution", command: "ls packages", aggregated_output: "cli daemon kernel", exit_code: 0, status: "completed" } })); console.log(JSON.stringify({ type: "item.completed", item: { id: "live", type: "agent_message", text: "live:" + prompt } })); if (body === "hold") setInterval(() => {}, 1000); else { if (!readOnly && !noAction) console.log(JSON.stringify({ type: "item.completed", item: { id: "write", type: "file_change", changes: [{ path: "result.txt", kind: "add" }], status: "completed" } })); console.log(JSON.stringify({ type: "item.completed", item: { id: "final", type: "agent_message", text: resumed ? "resumed:" + session + ":" + prompt : "final:" + prompt } })); console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })); mark("end"); } };\nif (body === "stream prompt") setTimeout(emit, 3000); else if (batch) setTimeout(emit, 250); else emit(); }\n`,
  );
}
export function writeProgressProvider(target: string, version: string): void {
  writeProvider(target, version);
  const source = readFileSync(target, "utf8"),
    batchMarker =
      'const batch = body.includes("batch hold"), mark = (event) => { if (batch) fs.appendFileSync(".batch-tracker", event + "\\n"); };\n',
    threadMarker = 'console.log(JSON.stringify({ type: "thread.started", thread_id: session })); if (readOnly)',
    quotaMarker = "else { const resumed",
    quotaFailure =
      'else if (body === "failure:429") process.stdout.write([JSON.stringify({ type: "thread.started", thread_id: "provider-cli-session" }), JSON.stringify({ type: "turn.failed", error: { http_status: 429, code: "insufficient_quota", message: "credit balance exhausted", reset_at: "2026-09-06T05:06:07Z" } })].join("\\n") + "\\n", () => process.exit(1));\nelse { const resumed',
    progressSetup =
      `${batchMarker}const progressTask = body.startsWith("progress-middle:") ? body.slice("progress-middle:".length) : null;\n` +
      'const submitTask = body.startsWith("submit-before-exit:") ? body.slice("submit-before-exit:".length).split(":")[0] : null;\n',
    progressWrite =
      `console.log(JSON.stringify({ type: "thread.started", thread_id: session })); if (progressTask) { for (const text of ["Provider checkpoint one.", "Provider checkpoint two."]) { const result = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(cli)}, "--root", process.cwd(), "--json", "task", "progress", "append", progressTask, "--text", text, "--evidence", "test:reports/runtime-progress.txt:provider checkpoint"], { encoding: "utf8", env: process.env, timeout: 60_000 }); if (result.error || result.status !== 0) { process.stderr.write("progress append failed: " + (result.error ? result.error.message + "\\n" : "") + result.stdout + result.stderr); process.exit(8); } } } ` +
      `if (submitTask) { const packageRoot = prompt.split("Task package root: ")[1].split("\\n")[0]; fs.writeFileSync(require("node:path").join(packageRoot, "closeout.md"), "# Closeout\\n\\n## Summary\\n\\nRuntime worker submitted before exit at " + mission.split(":").at(-1) + ".\\n\\n## Verification\\n\\nIntegration runtime submission.\\n\\n## Residual Risk\\n\\nNone.\\n\\n## Same Mechanism Elsewhere\\n\\nRuntime archive lifecycle.\\n"); const result = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(cli)}, "--root", process.cwd(), "--json", "task", "submit", submitTask], { encoding: "utf8", env: process.env, timeout: 60_000 }); if (result.error || result.status !== 0) { process.stderr.write("task submit failed: " + (result.error ? result.error.message + "\\n" : "") + result.stdout + result.stderr); process.exit(8); } } if (readOnly)`,
    next = source
      .replace(batchMarker, progressSetup)
      .replace(threadMarker, progressWrite)
      .replace(quotaMarker, quotaFailure);
  if (next === source) throw new Error("runtime progress provider marker changed");
  writeFileSync(target, next);
}

export async function createRuntimeFixture(context: TestContext) {
  const parent = mkdtempSync(
      path.join(process.platform === "win32" ? realpathSync.native(tmpdir()) : "/tmp", "ha-runtime-cli-"),
    ),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    daemonId = `runtime-cli-test-${randomUUID()}`,
    binRoot = path.join(parent, "bin"),
    version = "0.0.0-runtime-cli-fixture",
    {
      HARNESS_DAEMON_ENDPOINT: _endpoint,
      HARNESS_DAEMON_REPO_ID: _repoId,
      HARNESS_DAEMON_ID: _daemonId,
      // The calling agent session would otherwise stand in for the fixture's person principal.
      CLAUDE_CODE_SESSION_ID: _claudeSession,
      CODEX_THREAD_ID: _codexThread,
      CODEX_SESSION_ID: _codexSession,
      ...baseEnv
    } = process.env;
  mkdirSync(root, { recursive: true });
  mkdirSync(binRoot, { recursive: true });
  writeProgressProvider(path.join(binRoot, "codex"), version);
  writeProgressProvider(path.join(binRoot, "claude"), version);
  writeProviderExecutable(
    path.join(binRoot, "gh"),
    'if (process.argv[2] !== "run" || process.argv[3] !== "list") process.exit(1); console.log("[]");\n',
  );
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    HOME: path.join(parent, "home"),
    TMPDIR: process.platform === "win32" ? baseEnv.TMPDIR : "/tmp",
    PATH: [
      binRoot,
      ...(process.env.PATH ?? "")
        .split(path.delimiter)
        .filter((entry) =>
          ["codex", "codex.cmd", "codex.exe", "claude", "claude.cmd", "claude.exe"].every(
            (name) => !existsSync(path.join(entry, name)),
          ),
        ),
    ].join(path.delimiter),
    OPENAI_API_KEY: "sk-must-not-reach-notifier",
    HARNESS_NOTIFY_TEST_SECRET: "must-not-reach-notifier",
    HARNESS_DAEMON_USER_ROOT: userRoot,
    HARNESS_DAEMON_ID: daemonId,
    HARNESS_DAEMON_ENDPOINT: localUserDaemonEndpoint(userRoot, daemonId),
    HARNESS_ACTOR: "agent:runtime-cli-test",
  };
  ownDaemonFixture({ parent, userRoot, daemonId, env }, context);
  realm.bind(userRoot);
  signInAt(userRoot, "owner");
  const started = await runMaybe(root, env, ["daemon", "start", "--service"]);
  if (started.status !== 0) {
    assert.equal(started.receipt.code, "daemon_starting", `${started.stderr}\n${JSON.stringify(started.receipt)}`);
  }
  await waitForRuntimeDaemonIdentity(userRoot, daemonId);
  await run(root, env, [
    "runtime",
    "instance",
    "create",
    "--id",
    "cli-worker",
    "--name",
    "CLI Worker",
    "--kind",
    "codex",
    "--provider",
    "openai",
    "--model",
    "runtime-test-model",
    "--auth",
    "subscription",
  ]);
  await run(root, env, [
    "runtime",
    "instance",
    "create",
    "--id",
    "claude-worker",
    "--name",
    "Claude Worker",
    "--kind",
    "claude",
    "--provider",
    "anthropic",
    "--model",
    "runtime-test-model",
    "--auth",
    "subscription",
  ]);
  await run(root, env, ["init", "--repo-id", "runtime-cli", "--person-id", "owner", "--display-name", "Owner"]);
  return { parent, root, userRoot, daemonId, env, version };
}

async function waitForRuntimeDaemonIdentity(userRoot: string, daemonId: string): Promise<void> {
  await waitForValue(() => {
    const generation = readDaemonLifecycleGeneration(userRoot, daemonId);
    const failure = generation.find((record) => record.event === "rbac_resume_failed");
    if (failure) throw new Error(`runtime fixture daemon identity resume failed: ${failure.error ?? "unknown error"}`);
    return generation.find((record) => record.event === "identity_ready") ?? null;
  }, "runtime fixture daemon identity readiness");
}

export async function seedTask(root: string, env: NodeJS.ProcessEnv, scenario: string) {
  const taskId = `task-runtime-${scenario}`,
    executionId = `exec-runtime-${scenario}`,
    created = await run(root, env, ["task", "create", "--id", taskId, "--admin", "--title", scenario]),
    packagePath = String(created.workspacePackagePath),
    artifactRoot = path.join(root, packagePath, "artifacts");
  await published(root, env, created);
  writeFileSync(path.join(root, packagePath, "task_plan.md"), realizedPlan(scenario));
  await run(root, env, ["doc", "sync", "--submit", "--path", `${packagePath}/task_plan.md`]);
  return { taskId, executionId, packagePath, artifactRoot };
}

export async function installIdentities(parent: string, root: string, env: NodeJS.ProcessEnv) {
  mkdirSync(path.join(root, "harness", "skills", "review"), { recursive: true });
  writeFileSync(
    path.join(root, "harness", "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Review\n---\nReview fixture.\n",
  );
  const identities = [
      {
        id: "fable",
        name: "Fable",
        instructions: "Lead precisely.",
        runtimes: [{ type: "codex" }],
        localInstance: "cli-worker",
        role: "commander",
      },
      {
        id: "terra",
        name: "Terra",
        instructions: "Review precisely.",
        runtimes: [{ type: "codex" }],
        localInstance: "cli-worker",
        role: "worker",
      },
      {
        id: "outsider",
        name: "Outsider",
        instructions: "Work outside the squad.",
        runtimes: [{ type: "codex" }],
        localInstance: "cli-worker",
        role: "worker",
      },
      {
        id: "opencode-worker",
        name: "OpenCode Worker",
        instructions: "Use OpenCode.",
        runtimes: [{ type: "claude" }],
        localInstance: "claude-worker",
        role: "worker",
      },
      {
        id: "any-worker",
        name: "Any Worker",
        instructions: "Use any compatible runtime.",
        runtimes: [],
        localInstance: "cli-worker",
        role: "worker",
      },
    ],
    squadSource = path.join(parent, "core-squad");
  for (const identity of identities) {
    const agentSource = path.join(parent, identity.id);
    const { localInstance: _localInstance, ...declaration } = identity;
    writeIdentity(agentSource, {
      id: identity.id,
      title: identity.name,
      kind: "agent",
      agent: {
        ...declaration,
        skills: [{ id: "review", path: "skills/review" }],
        prompts: ["prompt://review"],
        preset: "standard-task",
      },
    });
    await run(root, env, ["agent", "install", "--source", agentSource]);
  }
  const settingsLocalPath = path.join(root, ".harness", "settings.local.json"),
    settingsLocal = JSON.parse(readFileSync(settingsLocalPath, "utf8")) as Record<string, unknown>;
  settingsLocal.runtimeAgentBindings = identities.map(({ id: agentId, localInstance }) => ({
    agentId,
    instance: localInstance,
  }));
  writeFileSync(settingsLocalPath, `${JSON.stringify(settingsLocal, null, 2)}\n`);
  writeIdentity(squadSource, {
    id: "core-squad",
    title: "Core Squad",
    kind: "squad",
    squad: {
      id: "core-squad",
      name: "Core Squad",
      leader: "fable",
      workers: ["terra", "opencode-worker"],
      leaderTurnBudget: 8,
      roster: "# Core Squad\n\nFable delegates to Terra and OpenCode Worker.",
    },
  });
  await run(root, env, ["squad", "install", "--source", squadSource]);
  return { squadSource };
}

export function writeIdentity(
  target: string,
  identity: Record<string, unknown> & { agent?: Record<string, unknown>; squad?: Record<string, unknown> },
): void {
  const kind = String(identity.kind) as "agent" | "squad",
    declaration = kind === "agent" ? identity.agent : identity.squad;
  mkdirSync(target, { recursive: true });
  writeFileSync(
    path.join(target, kind === "agent" ? "agent.json" : "squad.json"),
    `${JSON.stringify({ schema: `${kind}-declaration/v1`, ...declaration }, null, 2)}\n`,
  );
}

export async function runtimeInvariantEvidence(
  root: string,
  artifactRoot: string,
  spawned: Record<string, unknown>,
  settled: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const dispatchId = String(spawned.dispatchId),
    runtimeSessionId = String(spawned.runtimeSessionId),
    archivePath = path.join(artifactRoot, "dispatches", `${dispatchId}.json`),
    reportPath = path.join(artifactRoot, "reports", `${dispatchId}.md`),
    archive = JSON.parse(await readPublishedDispatch(archivePath)) as Record<string, unknown>,
    events = makeTaskEventReader({ repoId: "runtime-cli", rootDir: root })
      .read()
      .events.filter(
        (event) => "runtimeSessionId" in event.payload && event.payload.runtimeSessionId === runtimeSessionId,
      ),
    observed = events.filter((event) => event.type === "runtime_session_outcome_observed");
  await eventuallyFile(reportPath);
  return {
    outcome: settled.outcome,
    exitCode: ((settled.session as Record<string, unknown>).activity as Record<string, unknown>).exitCode,
    archiveExists: existsSync(archivePath),
    archiveOutcome: archive.outcome,
    archiveExitCode: archive.exitCode,
    reportExists: existsSync(reportPath),
    exitedEvents: events.filter((event) => event.type === "runtime_session_exited").length,
    observedEvents: observed.length,
    observedOutcome: observed[0]?.type === "runtime_session_outcome_observed" ? observed[0].payload.outcome : null,
    observedExitCode: observed[0]?.type === "runtime_session_outcome_observed" ? observed[0].payload.exitCode : null,
  };
}
export function readDispatchRecords(root: string, dispatchId: string): Record<string, unknown>[] {
  const live = path.join(root, ".harness", "runtime", "dispatches", `${dispatchId}.jsonl`),
    archived = path.join(root, ".harness", "runtime", "dispatches", "archive", `${dispatchId}.jsonl`),
    contents = readFileSync(existsSync(live) ? live : archived, "utf8"),
    lines = contents.split(/\r?\n/u);
  if (!contents.endsWith("\n")) lines.pop();
  return lines.filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}
export async function eventuallyNotification(
  root: string,
  dispatchId: string,
): Promise<{ readonly started: Record<string, unknown> | undefined; readonly finished: Record<string, unknown> }> {
  let lastRecords: Record<string, unknown>[] = [];
  const notification = await waitForValue(
    () => {
      lastRecords = readDispatchRecords(root, dispatchId).filter((record) => record.kind === "exit_notification");
      const finished = lastRecords.find((record) => record.phase === "finished");
      return finished ? { records: lastRecords, finished } : null;
    },
    `dispatch ${dispatchId} notification to finish`,
    {
      timeoutMs: 60_000,
      describeLast: () => JSON.stringify(lastRecords),
    },
  );
  return {
    started: notification.records.find((record) => record.phase === "started"),
    finished: notification.finished,
  };
}
export async function readPublishedDispatch(target: string): Promise<string> {
  await eventuallyFile(target);
  return readFileSync(target, "utf8");
}
export async function eventuallyFile(target: string): Promise<void> {
  await waitForValue(() => (existsSync(target) ? target : null), `file ${target} to appear`, { timeoutMs: 60_000 });
}
export async function eventuallyMaterializationSettled(
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  return waitForValue(
    async () => {
      const mat = ((await run(root, env, ["daemon", "status"])).repos as Array<Record<string, unknown>>)[0]
        ?.materialization as Record<string, unknown>;
      last = mat;
      return mat.state === "retrying" ? null : mat;
    },
    "materialization to settle out of retrying",
    { timeoutMs: 10_000, describeLast: () => JSON.stringify(last) },
  );
}
export async function eventually<T>(read: () => T): Promise<T> {
  return waitForValue(
    () => {
      const last = read(),
        rows = (last as Record<string, unknown>).dispatches;
      return Array.isArray(rows) && rows.some((row) => (row as Record<string, unknown>).status === "cancelled")
        ? last
        : null;
    },
    "dispatch to reach cancelled state",
    { timeoutMs: 60_000 },
  );
}
export async function eventuallyTerminal(
  root: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  return waitForValue(
    async () => {
      last = (await runMaybe(root, env, args)).receipt;
      const rows = last.dispatches;
      return Array.isArray(rows) && rows.some((row) => (row as Record<string, unknown>).status === "cancelled")
        ? last
        : null;
    },
    "dispatch to reach cancelled state",
    { timeoutMs: 60_000, describeLast: () => JSON.stringify(last) },
  );
}
export async function eventuallyRuntimeStatus(
  root: string,
  env: NodeJS.ProcessEnv,
  runtimeSessionId: string,
  liveness: string,
): Promise<{ readonly session: Record<string, unknown> & { readonly activity: Record<string, unknown> } }> {
  let last: Record<string, unknown> = {};
  return waitForValue(
    async () => {
      last = await run(root, env, ["runtime", "status", runtimeSessionId]);
      const session = last.session as Record<string, unknown> & { readonly activity: Record<string, unknown> };
      return session.liveness === liveness ? { session } : null;
    },
    `runtime ${runtimeSessionId} liveness ${liveness}`,
    {
      timeoutMs: 60_000,
      describeLast: () => JSON.stringify(last),
    },
  );
}
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
export async function eventuallyRuntimeReaderReuse(
  userRoot: string,
  daemonId: string,
): Promise<{ readonly conn: string; readonly helloCount: number; readonly statusReads: number }> {
  let observed: Record<string, string[]> = {};
  return waitForValue(
    () => {
      observed = {};
      const logRoot = path.join(userRoot, "logs"),
        names = existsSync(logRoot)
          ? readdirSync(logRoot).filter(
              (name) => name.startsWith(`daemon-${daemonId}-conn-`) && name.endsWith(".jsonl"),
            )
          : [];
      for (const name of names)
        for (const line of readFileSync(path.join(logRoot, name), "utf8").trim().split("\n").filter(Boolean)) {
          const record = JSON.parse(line) as Record<string, unknown>;
          if (record.event !== "request" || typeof record.conn !== "string" || typeof record.method !== "string")
            continue;
          const key = `${String(record.pid)}:${record.conn}`;
          (observed[key] ??= []).push(record.method);
        }
      // The wait is one parked sessions.await on one connection; the retired sessions.read polling
      // pattern (2+ reads on a single connection) must not appear anywhere.
      const parked = Object.entries(observed).find(
          ([, methods]) =>
            methods.filter((method) => method === "repo.agentRuntime.sessions.await").length === 1 &&
            methods.filter((method) => method === "protocol.hello").length === 1,
        ),
        polled = Object.entries(observed).find(
          ([, methods]) => methods.filter((method) => method === "repo.agentRuntime.sessions.read").length >= 2,
        );
      if (parked && !polled)
        return {
          conn: parked[0],
          helloCount: 1,
          awaits: parked[1].filter((method) => method === "repo.agentRuntime.sessions.await").length,
        };
      return null;
    },
    "runtime status wait to park one daemon await",
    {
      timeoutMs: 60_000,
      describeLast: () => JSON.stringify(observed),
    },
  );
}
/** The archived mission is the prompt as the worker received it, so the ruling artifact path's
 * dispatch token is already rendered to the dispatch id (runtime-spawn-prompt renders at launch). */
export function renderedRulingContract(dispatchId: string): string {
  return [
    renderDispatchPrompt(unattendedRulingContract, dispatchId, false),
    "# 时间与节奏契约\n时间是一等约束：独立的检索与读写优先并行；内循环用秒级快校验，重验证留到提交前集中跑一次。参考时间只作建议，不得因此跳过必要验证或提前结束。",
  ].join("\n\n");
}
export function assertTaskMissionPrompt(
  prompt: string,
  expected: {
    readonly repoId: string;
    readonly taskId: string;
    readonly workerRoot: string;
    readonly taskPackageRoot: string;
    readonly daemonUserRoot: string;
    readonly daemonId: string;
    readonly runtimeSessionId: string;
    readonly mission: string;
    readonly continuationContext?: boolean;
  },
): void {
  assert.ok(
    prompt.includes(
      `# Dispatch Preconditions\nRepository id: ${expected.repoId}\nRepository registration: enabled\nWorker repository root: ${expected.workerRoot}\nCanonical Task ID: ${expected.taskId}\nTask package root: ${expected.taskPackageRoot}\nDaemon user root: ${expected.daemonUserRoot}\nDaemon id: ${expected.daemonId}\nDaemon endpoint: `,
    ),
    prompt,
  );
  assert.ok(prompt.includes(`\nRuntime actor: agent:runtime-session:${expected.runtimeSessionId}\n`), prompt);
  const assignment = "# Assigned Mission\n",
    assignmentOffset = prompt.indexOf(assignment);
  assert.notEqual(assignmentOffset, -1, prompt);
  const assembledMission = prompt.slice(assignmentOffset + assignment.length);
  assert.equal(assembledMission, expected.mission, prompt);
  if (expected.continuationContext) {
    // dec_B9B5BF3C86195DF4186D01668D/CH1: bounded progress belongs to the dispatch
    // context, preserving the caller's Assigned Mission bytes.
    const snapshot = prompt.match(/<runtime-progress>[\s\S]*?<\/runtime-progress>/u)?.[0];
    assert.ok(snapshot, prompt);
    assert.ok(Buffer.byteLength(snapshot, "utf8") <= 2048);
    assert.match(snapshot, /HEAD: .+\nChanged files: .+\nTask lifecycle node: .+\nLast attempt: .+\nReason: /u);
    assert.ok(prompt.indexOf(snapshot) < assignmentOffset);
  }
}

/**
 * `ha agent run --recover-dispatch` arguments naming the task's latest implementation dispatch on
 * its current execution, or none for the execution's first dispatch. A stopped worker is replaced
 * only through this fence (#4376); call it after any `task start`, which advances the revision.
 */
export async function recoverLatest(root: string, env: NodeJS.ProcessEnv, taskId: string): Promise<string[]> {
  const shown = JSON.parse(String((await run(root, env, ["task", "show", taskId])).evidence)) as {
      readonly revision: number;
      readonly task: { readonly iteration: number };
      readonly executions: readonly {
        readonly executionId: string;
        readonly state: string;
        readonly iteration: number;
      }[];
    },
    executionId = shown.executions.find(
      (execution) => execution.state === "active" && execution.iteration === shown.task.iteration,
    )?.executionId,
    // `task dispatches` exits 1 when its latest dispatch stopped: that is exactly the state to recover.
    latest = (
      (await runMaybe(root, env, ["task", "dispatches", taskId])).receipt.dispatches as Array<Record<string, unknown>>
    )
      .filter((row) => row.executionId === executionId && row.role !== "reviewer")
      .sort((left, right) => String(left.startedAt).localeCompare(String(right.startedAt)))
      .at(-1);
  if (!executionId || !latest) return [];
  return [
    "--recover-dispatch",
    String(latest.dispatchId),
    "--execution-id",
    executionId,
    "--expected-version",
    String(shown.revision),
    "--idempotency-key",
    `test-recovery-${String(latest.dispatchId)}-${String(shown.revision)}`,
  ];
}

// The write-boundary section every non-reviewer task-bound mission carries, immediately after the
// ruling contract and before the reviewer note (see taskMissionSections).
export const workerWorktreeBoundary = "# 写入边界\n只写自己的 worktree，不改主分支；主分支现有环境可读，可用于对比。";

export function killProcessIfAlive(pid: number): void {
  if (!processAlive(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ESRCH")) throw error;
  }
}
