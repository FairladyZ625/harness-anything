// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync, readdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { writeProviderExecutable } from "../../daemon/test/fixtures/runtime-stub.ts";
import {
  cli,
  createRuntimeFixture,
  installIdentities,
  readPublishedDispatch,
  runMaybe,
  seedTask,
  eventuallyFile,
  eventuallyRuntimeStatus,
  killProcessIfAlive,
  readDispatchRecords,
  run,
  runAsync,
  eventuallyRuntimeReaderReuse,
  eventuallyTerminal,
  runSpawnMaybe,
} from "./runtime-cli.fixtures.ts";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { workspaceId } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import { waitForPromise, waitForValue } from "../../../tools/fixtures/wait-for-condition.ts";
import { eventuallyValue } from "../../daemon/test/fixtures/runtime-ingress.ts";
import { fixtureDaemonHello } from "../../daemon/test/fixtures/daemon-hello.ts";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { localUserDaemonEndpoint } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

// F-3AC0AFF0: a worker handed ledger paths that resolve only under the canonical checkout takes that checkout for
// its repository root and edits source there. A task-worktree dispatch names one root, and every path resolves in it.
test("a task-worktree dispatch hands the worker only paths under its own root, ledger included", async (context) => {
  const fixture = await createRuntimeFixture(context),
    { parent, root, env } = fixture;
  gitRepository(root);
  await installIdentities(parent, root, env);
  // The worker reads its plan and writes into its task package through the package root the mission names.
  writeProviderExecutable(
    path.join(parent, "bin", "codex"),
    [
      'const fs = require("node:fs"), path = require("node:path");',
      "const args = process.argv.slice(2);",
      `if (args[0] === "--version") { console.log("codex ${fixture.version}"); process.exit(0); }`,
      'if (args[0] === "login" && args[1] === "status") process.exit(0);',
      'const prompt = fs.readFileSync(0, "utf8");',
      'const packageRoot = prompt.split("Task package root: ")[1].split("\\n")[0];',
      'const taskId = prompt.split("Canonical Task ID: ")[1].split("\\n")[0];',
      'const destination = "artifacts/worker-probe.json";',
      'const plan = fs.readFileSync(path.join(packageRoot, "task_plan.md"), "utf8");',
      // The CLI run from the worker root still reaches the registered repository, not the worktree as a repository.
      `const shown = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(cli)}, "--root", process.cwd(), "--json", "task", "show", taskId], { encoding: "utf8", env: process.env });`,
      "const probe = { cwd: process.cwd(), packageRoot, plan, prompt, shown: { status: shown.status, stdout: shown.stdout, stderr: shown.stderr } };",
      // New files in a worker-local task package are published through the artifact command. The command transcript
      // is the canonical artifact; its stdout carries the probe bytes without reaching into the canonical checkout.
      `const publish = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(cli)}, "--root", process.cwd(), "--json", "task", "artifact", "add", taskId, "--run", "--destination", destination, "--", process.execPath, "-e", "process.stdout.write(process.env.WORKER_PROBE)"], { encoding: "utf8", env: { ...process.env, WORKER_PROBE: JSON.stringify(probe) } });`,
      'if (publish.status !== 0) { process.stderr.write("artifact publish failed: " + publish.stdout + publish.stderr); process.exit(8); }',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "provider-cli-session" }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { id: "final", type: "agent_message", text: "final" } }));',
      'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));',
      "",
    ].join("\n"),
  );
  const task = await seedTask(root, env, "wt-worker-root"),
    canonical = realpathSync(root),
    worktree = path.join(canonical, ".worktrees", task.taskId);
  // The probe worker writes its artifact but commits nothing and submits nothing, so the dispatch
  // stops without a submitted delivery and exits 1; the path scoping below is what this case verifies.
  const probeRun = await runMaybe(root, env, ["agent", "run", "terra", "--task", task.taskId, "--no-stream"]);
  assert.equal(probeRun.status, 1, `${probeRun.stderr}\n${JSON.stringify(probeRun.receipt)}`);
  assert.equal(probeRun.receipt.outcome, "stopped", `${probeRun.stderr}\n${JSON.stringify(probeRun.receipt)}`);
  // The probe was written through the worker root and is read here from the canonical ledger: one ledger.
  const transcript = JSON.parse(await readPublishedDispatch(path.join(task.artifactRoot, "worker-probe.json"))) as {
    readonly stdout: string;
  };
  const probe = JSON.parse(transcript.stdout) as {
    readonly cwd: string;
    readonly packageRoot: string;
    readonly plan: string;
    readonly prompt: string;
    readonly shown: { readonly status: number | null; readonly stdout: string; readonly stderr: string };
  };

  assert.equal(probe.cwd, worktree, "the worker process runs in its task worktree");
  assert.equal(probe.packageRoot, path.join(worktree, task.packagePath));
  assert.equal(probe.plan, readFileSync(path.join(root, task.packagePath, "task_plan.md"), "utf8"));
  assert.equal(probe.shown.status, 0, probe.shown.stdout + probe.shown.stderr);
  assert.ok(probe.shown.stdout.includes(task.taskId), probe.shown.stdout);
  assert.match(probe.prompt, new RegExp(`^Worker repository root: ${escapeRegExp(worktree)}$`, "mu"));
  const reviewSkillLine = probe.prompt.split("\n").find((line) => line.startsWith("- review: "));
  assert.ok(reviewSkillLine, probe.prompt);
  assert.match(reviewSkillLine!, /runtime[/\\]sealed-skills[/\\][^/\\]+[/\\]review[/\\]SKILL\.md$/u);
  assert.doesNotMatch(probe.prompt, /Canonical repository root/u);
  assert.deepEqual(
    probe.prompt
      .replaceAll(worktree, "<worker-root>")
      .split("\n")
      .filter((line) => line.includes(canonical)),
    [],
    "outside its own root the worker is never told where the canonical checkout is",
  );
  // Static entry files may retain canonical ledger references for owner guidance. Runtime path consumers receive
  // worker-local paths above; the only ledger content materialized in the checkout is this task's package.
  assert.equal(existsSync(path.join(worktree, task.packagePath, "task_plan.md")), true);
  // The link is invisible to git in the worktree, and nothing was written into the canonical checkout's source.
  assert.equal(git(worktree, "status", "--short"), "");
  assert.equal(git(root, "diff", "--name-only"), "");
});

function gitRepository(root: string): void {
  const remote = path.join(path.dirname(root), "origin.git"),
    ignore = path.join(root, ".gitignore");
  git(path.dirname(root), "init", "--bare", "-q", remote);
  git(root, "config", "user.name", "Worktree Demo");
  git(root, "config", "user.email", "worktree@example.invalid");
  writeFileSync(ignore, `${readFileSync(ignore, "utf8")}node_modules/\n`);
  writeFileSync(path.join(root, "README.md"), "demo\n");
  git(root, "add", ".gitignore", "README.md", "AGENTS.md", "CLAUDE.md");
  git(root, "commit", "-qm", "base");
  git(root, "branch", "-M", "main");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "-u", "origin", "main");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

for (const afterResult of [false, true])
  test(
    `runtime status --wait settles a killed native host (result=${afterResult})`,
    {
      skip: process.platform === "win32" ? "requires POSIX SIGKILL kill point semantics" : false,
    },
    async (context) => {
      const { parent, root, env, version } = await createRuntimeFixture(context);
      await installIdentities(parent, root, env);
      const pidPath = path.join(parent, "lost-provider.pid");
      writeProviderExecutable(
        path.join(parent, "bin", "codex"),
        `
      const fs = require("node:fs");
      if (process.argv[2] === "--version") { console.log("codex ${version}"); process.exit(0); }
      if (process.argv[2] === "login") process.exit(0);
      fs.readFileSync(0, "utf8");
      fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "lost-provider-session" }));
      if (${afterResult}) console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
      setInterval(() => {}, 1000);
    `,
      );
      const { taskId } = await seedTask(root, env, `host-loss-${afterResult}`);
      const spawned = await run(root, env, [
        "agent",
        "run",
        "terra",
        "--prompt",
        "host loss",
        "--cwd",
        ".",
        "--task",
        taskId,
        "--detach",
      ]);
      const sessionId = String(spawned.runtimeSessionId),
        dispatchId = String(spawned.dispatchId);
      await eventuallyFile(pidPath);
      await eventuallyRuntimeStatus(root, env, sessionId, "live");
      if (afterResult) {
        await waitForValue(
          () =>
            readDispatchRecords(root, dispatchId).some(
              (record) =>
                record.kind === "provider_event" && (record.event as Record<string, unknown>).type === "turn.completed",
            )
              ? true
              : null,
          `dispatch ${dispatchId} provider result to be durable before killing the host`,
          { describeLast: () => JSON.stringify(readDispatchRecords(root, dispatchId)) },
        );
      }
      const hostPid = Number(
        readDispatchRecords(root, dispatchId).find((record) => record.kind === "process_started")!.pid,
      );
      try {
        const wait = runAsync(root, env, ["runtime", "status", sessionId, "--wait", "--no-stream"]);
        process.kill(hostPid, "SIGKILL");
        const result = await waitForPromise(wait, "runtime status --wait to settle after host loss");
        context.diagnostic(`native host loss invocation: ${JSON.stringify(result)}`);
        // dec_614F7BBB18C8687E7EFC72173D/CH3: a lost host has no process-exit evidence.
        assert.equal(result.receipt.outcome, "unknown", JSON.stringify(result));
        assert.equal(result.status, 1, JSON.stringify(result));
        assert.equal(typeof result.receipt.nextAction, "string", JSON.stringify(result));
        assert.ok(String(result.receipt.nextAction).includes(taskId));
        const settledSession = result.receipt.session as {
          associations?: readonly { taskId?: string; lease?: { phase?: string } }[];
        };
        assert.equal(
          settledSession.associations?.find((association) => association.taskId === taskId)?.lease?.phase,
          "released",
          "the stopped provider must release its task lease before the terminal outcome",
        );
        const reader = makeTaskEventReader({ repoId: workspaceId("runtime-cli"), rootDir: root }),
          projection = makeTaskProjection({ rootDir: root, eventStore: reader });
        try {
          const lifecycle = projection.readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
          assert.equal(lifecycle.status, "ready");
          assert.equal(lifecycle.rows[0]?.attempt.stopProof, "proven_stopped");
          assert.equal(lifecycle.rows[0]?.attempt.task?.leaseReleased, true);
          assert.equal(lifecycle.rows[0]?.groupPhase, "closed");
          const events = reader.read().events,
            exitIndex = events.findIndex(
              (event) => event.type === "runtime_session_exited" && event.payload.runtimeSessionId === sessionId,
            ),
            releaseIndexes = events.flatMap((event, index) =>
              event.type === "lease_released" && event.taskId === taskId ? [index] : [],
            ),
            outcomeIndex = events.findIndex(
              (event) =>
                event.type === "runtime_session_outcome_observed" && event.payload.runtimeSessionId === sessionId,
            );
          assert.equal(releaseIndexes.length, 1, "the matching lease is released exactly once");
          assert.ok(exitIndex >= 0 && exitIndex < releaseIndexes[0]! && releaseIndexes[0]! < outcomeIndex);
        } finally {
          projection.close();
          await reader.drain();
        }
        const dispatches = (await runMaybe(root, env, ["task", "dispatches", taskId])).receipt.dispatches as Record<
          string,
          unknown
        >[];
        const row = dispatches.find((candidate) => candidate.dispatchId === dispatchId)!;
        // Public dispatch status is the accepted outcome; process loss remains in the owner's stream below.
        assert.deepEqual({ status: row.status, outcome: row.outcome }, { status: "unknown", outcome: "unknown" });
        assert.match(JSON.stringify(result.receipt), /no longer alive/u);
        const records = readDispatchRecords(root, dispatchId);
        assert.ok(records.some((record) => record.kind === "process_lost"));
        assert.equal(
          records.some((record) => record.kind === "process_exit"),
          false,
        );
        if (afterResult)
          assert.ok(
            records.some(
              (record) =>
                record.kind === "provider_event" && (record.event as Record<string, unknown>).type === "turn.completed",
            ),
          );
        context.diagnostic(`native host loss: ${JSON.stringify(result.receipt)}`);
      } finally {
        killProcessIfAlive(Number(readFileSync(pidPath, "utf8")));
      }
    },
  );

describe("runtime-cli-dispatch-recovery", () => {
  test(
    "rejected task resume stream cleanup follows the observed lease stop proof",
    { timeout: 300_000 },
    async (context) => {
      const fixture = await createRuntimeFixture(context);
      await installIdentities(fixture.parent, fixture.root, fixture.env);
      const { root, env } = fixture,
        { taskId, executionId } = await seedTask(root, env, "rejected-resume-stop-proof");
      await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const detached = await run(root, env, [
        "agent",
        "run",
        "terra",
        "--prompt",
        "hold",
        "--cwd",
        ".",
        "--task",
        taskId,
        "--detach",
      ]);
      const sourceDispatchId = String(detached.dispatchId),
        sourceSessionId = String(detached.runtimeSessionId);
      await eventuallyValue(
        () =>
          readDispatchRecords(root, sourceDispatchId).find((record) => {
            const event = record.event as { item?: { id?: string } } | undefined;
            return record.kind === "provider_event" && event?.item?.id === "live";
          }) ?? null,
        `dispatch ${sourceDispatchId} provider live event`,
      );
      assert.equal((await run(root, env, ["runtime", "cancel", sourceSessionId])).detail, "cancelled");
      await eventuallyTerminal(root, env, ["task", "dispatches", taskId]);
      await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);

      const streamRoot = path.join(root, ".harness", "runtime", "dispatches"),
        streamsBeforeRejectedResume = readdirSync(streamRoot).sort(),
        leaseBeforeRejectedResume = (
          JSON.parse(String((await run(root, env, ["task", "show", taskId])).evidence)) as {
            lease: { phase: string } | null;
          }
        ).lease?.phase;
      assert.equal(leaseBeforeRejectedResume, "held", "the task must hold its lease before retry admission");
      const rejectedResume = await runMaybe(root, env, [
        "runtime",
        "run",
        "--resume-dispatch",
        sourceDispatchId,
        "--prompt",
        "failure:empty",
        "--detach",
      ]);
      assert.equal(rejectedResume.status, 1);
      assert.equal(rejectedResume.receipt.code, "runtime_resume_failed", JSON.stringify(rejectedResume.receipt));

      const streamsAfterRejectedResume = readdirSync(streamRoot).sort(),
        leasePhase =
          (
            JSON.parse(String((await run(root, env, ["task", "show", taskId])).evidence)) as {
              lease: { phase: string } | null;
            }
          ).lease?.phase ?? null,
        addedStreams = streamsAfterRejectedResume.filter((stream) => !streamsBeforeRejectedResume.includes(stream));
      context.diagnostic(`rejected resume settlement: ${JSON.stringify({ leasePhase, addedStreams })}`);
      // The persisted lease is the settlement's stop-proof result; unresolved proof leaves it held,
      // while a proven stop releases it. The stream assertion follows that observed state.
      if (leasePhase === "held") {
        assert.equal(addedStreams.length, 1, "an unproven process-group stop must retain the rejected resume stream");
      } else {
        assert.ok(leasePhase === null || leasePhase === "released", `unexpected task lease state: ${leasePhase}`);
        assert.deepEqual(
          streamsAfterRejectedResume,
          streamsBeforeRejectedResume,
          "a proven process-group stop must clean up the rejected resume stream",
        );
      }
    },
  );

  test(
    "Detached runtime results are retrieved from another CLI process over a reused connection",
    { timeout: 300_000 },
    async (context) => {
      const fixture = await createRuntimeFixture(context);
      const { root, env, userRoot, daemonId } = fixture;
      const detachedProcess = runSpawnMaybe(root, env, [
          "runtime",
          "run",
          "cli-worker",
          "--prompt",
          "stream prompt",
          "--detach",
        ]),
        detachedReceipt = detachedProcess.receipt,
        detachedRuntimeSessionId = String(detachedReceipt.runtimeSessionId);
      assert.equal(detachedProcess.status, 0, detachedProcess.stderr);
      assert.equal(detachedReceipt.nextAction, `ha runtime status ${detachedRuntimeSessionId} --wait`);
      assert.match(
        String(detachedReceipt.summary),
        new RegExp(`^wait: ha runtime status ${detachedRuntimeSessionId} --wait blocks until settlement`, "mu"),
      );
      const retrievalProcess = runSpawnMaybe(root, env, [
          "runtime",
          "status",
          detachedRuntimeSessionId,
          "--wait",
          "--no-stream",
        ]),
        retrievedText = String((retrievalProcess.receipt.result as Record<string, unknown>).text);
      assert.equal(retrievalProcess.status, 0, retrievalProcess.stderr);
      assert.equal(retrievalProcess.receipt.outcome, "succeeded");
      assert.equal(retrievedText, "final:stream prompt");
      assert.equal(Number.isInteger(detachedProcess.pid) && Number.isInteger(retrievalProcess.pid), true);
      assert.notEqual(
        detachedProcess.pid,
        retrievalProcess.pid,
        "detach and status --wait must execute in different CLI processes",
      );
      const readerReuse = await eventuallyRuntimeReaderReuse(userRoot, daemonId);
      context.diagnostic(
        `detach cross-process retrieval: ${JSON.stringify({ launcherPid: detachedProcess.pid, retrievalPid: retrievalProcess.pid, runtimeSessionId: detachedRuntimeSessionId, outcome: retrievalProcess.receipt.outcome, resultText: retrievedText, readerReuse })}`,
      );
    },
  );

  test(
    "ha agent run with CLAUDE_CODE_SESSION_ID hands off a bare-person lease and supports --recover-dispatch and --resume-dispatch",
    { timeout: 300_000 },
    async (context) => {
      const fixture = await createRuntimeFixture(context);
      await installIdentities(fixture.parent, fixture.root, fixture.env);
      const { root, env } = fixture,
        { taskId, executionId } = await seedTask(root, env, "claude-session-executor-recovery"),
        workerRelative = ".worktrees/worker-claude",
        humanEnv: NodeJS.ProcessEnv = { ...env },
        claudeEnv: NodeJS.ProcessEnv = {
          ...env,
          CLAUDE_CODE_SESSION_ID: "claude-session-e2e-1",
        };
      delete humanEnv.HARNESS_ACTOR;
      delete claudeEnv.HARNESS_ACTOR;
      mkdirSync(path.join(root, workerRelative), { recursive: true });
      await run(root, humanEnv, ["task", "start", taskId, "--execution-id", executionId]);
      const initialRun = await runMaybe(root, claudeEnv, [
        "agent",
        "run",
        "terra",
        "--task",
        taskId,
        "--cwd",
        workerRelative,
        "--prompt",
        "first claude session run",
        "--no-stream",
      ]);
      assert.equal(initialRun.status, 1, `${initialRun.stderr}\n${JSON.stringify(initialRun.receipt)}`);
      assert.notEqual(initialRun.receipt.code, "invalid_runtime_spawn", JSON.stringify(initialRun.receipt));
      assert.notEqual(initialRun.receipt.code, "lease_conflict", JSON.stringify(initialRun.receipt));
      assert.ok(initialRun.receipt.spawn, JSON.stringify(initialRun.receipt));
      const firstDispatchId = String((initialRun.receipt.spawn as Record<string, unknown>).dispatchId),
        firstSessionId = String(initialRun.receipt.runtimeSessionId);
      assert.ok(firstDispatchId.length > 0 && firstSessionId.length > 0, JSON.stringify(initialRun.receipt));
      assert.equal(initialRun.receipt.outcome, "stopped", JSON.stringify(initialRun.receipt));
      const shownBeforeRecover = JSON.parse(String((await run(root, humanEnv, ["task", "show", taskId])).evidence)) as {
          readonly revision: number;
        },
        revisionBeforeRecover = Number(shownBeforeRecover.revision);
      assert.equal(Number.isInteger(revisionBeforeRecover), true, JSON.stringify(shownBeforeRecover));
      const dispatchesAfterInitial = (await runMaybe(root, humanEnv, ["task", "dispatches", taskId])).receipt
        .dispatches as Array<Record<string, unknown>>;
      assert.equal(
        dispatchesAfterInitial.find((row) => row.dispatchId === firstDispatchId)?.status,
        "stopped",
        JSON.stringify(dispatchesAfterInitial),
      );
      const recoveredRun = await runMaybe(root, claudeEnv, [
        "agent",
        "run",
        "terra",
        "--task",
        taskId,
        "--cwd",
        workerRelative,
        "--recover-dispatch",
        firstDispatchId,
        "--execution-id",
        executionId,
        "--expected-version",
        String(revisionBeforeRecover),
        "--idempotency-key",
        "e2e-recover-1",
        "--prompt",
        "recover stopped claude worker",
        "--no-stream",
      ]);
      assert.equal(recoveredRun.status, 1, `${recoveredRun.stderr}\n${JSON.stringify(recoveredRun.receipt)}`);
      assert.notEqual(recoveredRun.receipt.code, "invalid_runtime_spawn", JSON.stringify(recoveredRun.receipt));
      assert.ok(recoveredRun.receipt.spawn, JSON.stringify(recoveredRun.receipt));
      const recoveredDispatchId = String((recoveredRun.receipt.spawn as Record<string, unknown>).dispatchId);
      assert.notEqual(recoveredDispatchId, firstDispatchId);
      assert.equal(recoveredRun.receipt.outcome, "stopped", JSON.stringify(recoveredRun.receipt));
      const recoveredHeader = readDispatchRecords(root, recoveredDispatchId)[0];
      assert.equal(recoveredHeader?.resumedFromDispatchId, undefined);
      const resumedRun = await runMaybe(root, claudeEnv, [
        "agent",
        "run",
        "terra",
        "--resume-dispatch",
        recoveredDispatchId,
        "--prompt",
        "continue after recovery",
        "--no-stream",
      ]);
      assert.equal(resumedRun.status, 1, `${resumedRun.stderr}\n${JSON.stringify(resumedRun.receipt)}`);
      assert.notEqual(resumedRun.receipt.code, "invalid_runtime_spawn", JSON.stringify(resumedRun.receipt));
      assert.ok(resumedRun.receipt.spawn, JSON.stringify(resumedRun.receipt));
      const resumedDispatchId = String((resumedRun.receipt.spawn as Record<string, unknown>).dispatchId),
        resumedHeader = readDispatchRecords(root, resumedDispatchId)[0];
      assert.equal(resumedHeader?.resumedFromDispatchId, recoveredDispatchId);
      context.diagnostic(
        `claude session e2e: ${JSON.stringify({ firstDispatchId, firstSessionId, recoveredDispatchId, resumedDispatchId })}`,
      );
    },
  );
});

describe("rbac-bootstrap-rpc", () => {
  test("bootstrap CLI sends the password file contents only in transient local RPC params", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-bootstrap-rpc-")),
      userRoot = path.join(root, "user"),
      endpoint = localUserDaemonEndpoint(userRoot, "default"),
      passwordFile = path.join(root, "password"),
      password = "test-only administrator password",
      requests: Array<{ method: string; params: Record<string, unknown> }> = [],
      server = createServer((socket) => {
        const lines = createInterface({ input: socket });
        lines.on("line", (line) => {
          const request = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
          requests.push(request);
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result:
                request.method === "protocol.hello"
                  ? fixtureDaemonHello()
                  : { ok: true, command: "rbac-bootstrap", outcome: "applied", summary: "Administrator created." },
            })}\n`,
          );
        });
        socket.on("close", () => lines.close());
      });
    try {
      mkdirSync(path.dirname(endpoint), { recursive: true });
      writeFileSync(passwordFile, `${password}\r\n`, { mode: 0o600 });
      server.listen(endpoint);
      await once(server, "listening");
      const argv = [
          "--root",
          root,
          "--json",
          "bootstrap",
          "--operation",
          "bootstrap-admin",
          "--username",
          "owner",
          "--email",
          "owner@example.invalid",
          "--display-name",
          "Owner",
          "--person-id",
          "person-owner",
          "--password-file",
          passwordFile,
        ],
        bootstrapResult = await runCliInProcessWithOptions({
          argv,
          env: { ...process.env, HOME: path.join(root, "home"), HARNESS_DAEMON_USER_ROOT: userRoot },
          replaceEnv: true,
          timeoutMs: 10_000,
        });
      const output = `${bootstrapResult.stdout}${bootstrapResult.stderr}`;
      assert.equal(bootstrapResult.status, 0, output);
      assert.deepEqual(
        requests.map(({ method }) => method),
        ["protocol.hello", "daemon.rbac.manage"],
      );
      assert.deepEqual(requests[1]!.params, {
        operation: "bootstrap-admin",
        username: "owner",
        email: "owner@example.invalid",
        displayName: "Owner",
        personId: "person-owner",
        password,
      });
      const retirementResult = await runCliInProcessWithOptions({
        argv: [
          "--root",
          root,
          "--json",
          "access",
          "node",
          "unregister",
          "--node-id",
          "retired-node",
          "--confirm",
          "--force",
          "--expected-version",
          "1",
        ],
        env: { ...process.env, HOME: path.join(root, "home"), HARNESS_DAEMON_USER_ROOT: userRoot },
        replaceEnv: true,
        timeoutMs: 10_000,
      });
      const retirementOutput = `${retirementResult.stdout}${retirementResult.stderr}`;
      assert.equal(retirementResult.status, 0, retirementOutput);
      assert.equal(requests.at(-1)?.method, "daemon.rbac.manage");
      assert.deepEqual(requests.at(-1)?.params, {
        operation: "node-unregister",
        nodeId: "retired-node",
        expectedVersion: "1",
        confirm: true,
        force: true,
      });
      assert.equal(argv.includes(password), false, "credentials stay off argv");
      assert.equal(output.includes(password), false, "credentials stay out of CLI receipts and diagnostics");
      assert.equal(output.includes(passwordFile), false, "the file path is local input, not a receipt field");
    } finally {
      if (server.listening) {
        const closed = once(server, "close", { signal: AbortSignal.timeout(5_000) });
        server.close();
        await closed;
      }
      removeTempRepository(root);
    }
  });

  test("access password CLI sends file and stdin contents only in transient local RPC params", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-access-password-rpc-")),
      userRoot = path.join(root, "user"),
      endpoint = localUserDaemonEndpoint(userRoot, "default"),
      passwordFile = path.join(root, "password"),
      filePassword = "test-only file password",
      stdinPassword = "test-only stdin password",
      requests: Array<{ method: string; params: Record<string, unknown> }> = [],
      server = createServer((socket) => {
        const lines = createInterface({ input: socket });
        lines.on("line", (line) => {
          const request = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
          requests.push(request);
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result:
                request.method === "protocol.hello"
                  ? fixtureDaemonHello()
                  : { ok: true, command: request.params.operation, changed: true },
            })}\n`,
          );
        });
        socket.on("close", () => lines.close());
      });

    const run = async (
      args: string[],
      input: string | undefined,
    ): Promise<{ readonly output: string; readonly argv: string[] }> => {
      const cliArgs = ["--root", root, "--json", ...args];
      if (input === undefined) {
        const result = await runCliInProcessWithOptions({
          argv: cliArgs,
          env: { ...process.env, HOME: path.join(root, "home"), HARNESS_DAEMON_USER_ROOT: userRoot },
          replaceEnv: true,
          timeoutMs: 10_000,
        });
        const output = `${result.stdout}${result.stderr}`;
        assert.equal(result.status, 0, output);
        return { output, argv: cliArgs };
      }
      const argv = [path.resolve("packages/cli/src/index.ts"), ...cliArgs],
        child = spawn(process.execPath, argv, {
          env: { ...process.env, HOME: path.join(root, "home"), HARNESS_DAEMON_USER_ROOT: userRoot },
          stdio: ["pipe", "pipe", "pipe"],
        });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += String(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += String(chunk);
      });
      child.stdin?.end(input);
      try {
        const [status] = await once(child, "close", { signal: AbortSignal.timeout(10_000) });
        assert.equal(status, 0, output);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, "close", { signal: AbortSignal.timeout(5_000) });
          child.kill("SIGKILL");
          await closed;
        }
      }
      return { output, argv };
    };

    try {
      mkdirSync(path.dirname(endpoint), { recursive: true });
      writeFileSync(passwordFile, `${filePassword}\n`, { mode: 0o600 });
      server.listen(endpoint);
      await once(server, "listening");
      const fromFile = await run(["access", "password", "change", "--password-file", passwordFile], undefined),
        fromStdin = await run(
          ["access", "password", "reset", "--person-id", "person-target", "--password-stdin"],
          `${stdinPassword}\n`,
        );

      assert.deepEqual(
        requests.filter(({ method }) => method === "daemon.rbac.manage").map(({ params }) => params),
        [
          { operation: "access-password-change", password: filePassword },
          { operation: "access-password-reset", personId: "person-target", password: stdinPassword },
        ],
      );
      for (const { output, argv } of [fromFile, fromStdin]) {
        assert.equal(argv.includes(filePassword), false);
        assert.equal(argv.includes(stdinPassword), false);
        assert.equal(output.includes(filePassword), false);
        assert.equal(output.includes(stdinPassword), false);
        assert.equal(output.includes(passwordFile), false);
      }
    } finally {
      if (server.listening) {
        const closed = once(server, "close", { signal: AbortSignal.timeout(5_000) });
        server.close();
        await closed;
      }
      removeTempRepository(root);
    }
  });

  for (const memberDevice of [false, true])
    test(`bootstrap CLI preserves the daemon-issued ${memberDevice ? "member device" : "invitation"} link as a string`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-edge-bootstrap-rpc-")),
        userRoot = path.join(root, "user"),
        endpoint = localUserDaemonEndpoint(userRoot, "default"),
        link = "harness-edge://join/eyJ2ZXJzaW9uIjoxLCJqb2luSWQiOiJqb2luLTEifQ",
        requests: Array<{ method: string; params: Record<string, unknown> }> = [],
        server = createServer((socket) => {
          const lines = createInterface({ input: socket });
          lines.on("line", (line) => {
            const request = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
            requests.push(request);
            const result =
              request.method === "protocol.hello"
                ? fixtureDaemonHello()
                : {
                    ok: true,
                    command: "rbac-bootstrap",
                    outcome: "applied",
                    link,
                    joinId: "join-1",
                    state: "pending",
                  };
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
          });
          socket.on("close", () => lines.close());
        });
      try {
        mkdirSync(path.dirname(endpoint), { recursive: true });
        server.listen(endpoint);
        await once(server, "listening");
        const result = await runCliInProcessWithOptions({
          argv: [
            "--root",
            root,
            "--json",
            "bootstrap",
            "--operation",
            "edge-join-create",
            ...(memberDevice
              ? ["--join-mode", "member-device"]
              : [
                  "--username",
                  "edge.operator",
                  "--email",
                  "edge@example.invalid",
                  "--display-name",
                  "Edge Operator",
                  "--person-id",
                  "person-edge",
                ]),
            "--join-repo",
            "repo-a",
            ...(memberDevice ? [] : ["--join-group", "viewer"]),
          ],
          env: { ...process.env, HOME: path.join(root, "home"), HARNESS_DAEMON_USER_ROOT: userRoot },
          replaceEnv: true,
          timeoutMs: 10_000,
        });
        const output = `${result.stdout}${result.stderr}`;
        assert.equal(result.status, 0, output);
        const receipt = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
        assert.equal(typeof receipt.link, "string");
        assert.match(String(receipt.link), /^harness-edge:\/\/join\/[A-Za-z0-9_-]+$/u);
        assert.equal(receipt.link, link);
        assert.equal(requests[1]?.params.operation, "edge-join-create");
        if (memberDevice) {
          assert.equal(requests[1]?.params.joinMode, "member-device");
          assert.equal(requests[1]?.params.rootDir, root);
          assert.equal(Object.hasOwn(requests[1]!.params, "personId"), false);
        }
      } finally {
        if (server.listening) {
          const closed = once(server, "close", { signal: AbortSignal.timeout(5_000) });
          server.close();
          await closed;
        }
        removeTempRepository(root);
      }
    });

  test("edge join CLI sends its quota and exits with the daemon's initial sync failure", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-edge-join-quota-rpc-")),
      userRoot = path.join(root, "user"),
      endpoint = localUserDaemonEndpoint(userRoot, "default"),
      link = "harness-edge://join/eyJ2ZXJzaW9uIjoxLCJqb2luSWQiOiJqb2luLTEifQ",
      workspaceRoot = path.join(root, "edge-repo"),
      quotaBytes = 4_000_000_000,
      requests: Array<{ method: string; params: Record<string, unknown> }> = [],
      server = createServer((socket) => {
        const lines = createInterface({ input: socket });
        lines.on("line", (line) => {
          const request = JSON.parse(line) as { id: number; method: string; params: Record<string, unknown> };
          requests.push(request);
          const result =
            request.method === "protocol.hello"
              ? fixtureDaemonHello()
              : {
                  ok: false,
                  command: "edge-join",
                  code: "edge_join_sync_failed",
                  error: { code: "replica_sync_failed", hint: "base backup exceeds disk quota" },
                };
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
        });
        socket.on("close", () => lines.close());
      });
    try {
      mkdirSync(path.dirname(endpoint), { recursive: true });
      server.listen(endpoint);
      await once(server, "listening");
      const result = await runCliInProcessWithOptions({
        argv: [
          "--root",
          root,
          "--json",
          "edge",
          "join",
          link,
          "--root",
          workspaceRoot,
          "--quota-bytes",
          String(quotaBytes),
        ],
        env: { ...process.env, HOME: path.join(root, "home"), HARNESS_DAEMON_USER_ROOT: userRoot },
        replaceEnv: true,
        timeoutMs: 10_000,
      });
      const output = `${result.stdout}${result.stderr}`;
      assert.equal(result.status, 1, output);
      assert.match(output, /base backup exceeds disk quota/u);
      assert.deepEqual(requests[1]?.params, {
        operation: "edge-join",
        link,
        workspaceRoot,
        quotaBytes,
      });
    } finally {
      if (server.listening) {
        const closed = once(server, "close", { signal: AbortSignal.timeout(5_000) });
        server.close();
        await closed;
      }
      removeTempRepository(root);
    }
  });
});
