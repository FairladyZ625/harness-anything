// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import test, { type TestContext, describe } from "node:test";
import {
  cli,
  createRuntimeFixture,
  installIdentities,
  readPublishedDispatch,
  run,
  runMaybe,
  seedTask,
  published,
  runAsync,
} from "./runtime-cli.fixtures.ts";
import { waitForCondition, waitForValue } from "../../../tools/fixtures/wait-for-condition.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";
import { canonicalRoot, workspaceId } from "@harness-anything/daemon/internal/protocol/daemon-protocol.contract";
import {
  acceptedWorkDecision,
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
} from "../../daemon/test/repo-settings.fixture.ts";
import { withPolicyGroup, grantArtifactKindScopes } from "../../daemon/test/keycloak-policy.fixtures.ts";
import { realizedTaskPlan } from "../../../tools/fixtures/task-plan.mjs";
import { tmpdir } from "node:os";
import { initRepo } from "../../daemon/test/task-surface.fixtures.ts";
import { parseThinCommand } from "../src/cli/thin-command.ts";
import {
  cliEnv,
  connectSocket,
  currentDaemonProtocolVersion,
  JsonRpcLineClient,
  localUserDaemonEndpoint,
  probeRuntimeAttach,
  registerInProcess as register,
  requestDaemonJsonRpcAt,
  runInProcess as runAutostartCli,
  runMaybeInProcess,
  seedAttachableRuntime,
  setup as setupAutostartFixture,
  stopInProcess as stopAutostartDaemon,
  waitForFileContent,
} from "./daemon-autostart-cli.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

// dec_BBA713052997C3EF5F5D3DD952 end to end through the real CLI and daemon: a repository-diff task is bound at
// create, checked out on first start or dispatch, and reclaimed by the managed-worktree rule when it closes.
test(
  "a task's worktree is bound at create, checked out on start or dispatch, and reclaimed when it closes",
  { timeout: 300_000 },
  async (context) => {
    const fixture = await createRuntimeFixture(context),
      { parent, root, env } = fixture;
    gitRepository(root);
    await installIdentities(parent, root, env);
    const worktreeOf = async (taskId: string) => {
      const shown = JSON.parse(String((await run(root, env, ["task", "show", taskId])).evidence)) as {
        readonly workspace: {
          readonly kind: string;
          readonly path: string;
          readonly branch: string;
          readonly state: string;
        } | null;
      };
      assert.equal(shown.workspace?.kind, "worktree", `${taskId} must be bound to a worktree`);
      return { ...shown.workspace!, cwd: path.join(realpathSync.native(root), shown.workspace!.path) };
    };

    // Clean and nothing new: create binds, start checks out, cancel removes the worktree and its branch.
    const clean = await seedTask(root, env, "wt-clean");
    assert.equal((await worktreeOf(clean.taskId)).state, "bound");
    assert.equal(existsSync((await worktreeOf(clean.taskId)).cwd), false, "create binds without checking anything out");
    const started = await text(root, env, ["task", "start", clean.taskId, "--execution-id", clean.executionId]);
    const cleanTree = await worktreeOf(clean.taskId);
    assert.match(started, /from origin\/main\. Harness manages this worktree; no command is needed\./u);
    assert.equal(cleanTree.state, "materialized");
    // dec_8B3FCCD256CAC5B0BF3CCEDE58 CH1: the branch and the directory are the task id itself.
    assert.equal(cleanTree.branch, clean.taskId);
    assert.equal(cleanTree.path, `.worktrees/${clean.taskId}`);
    assert.equal(git(cleanTree.cwd, "branch", "--show-current"), clean.taskId);
    assert.equal(git(cleanTree.cwd, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"));
    assert.match(
      await text(root, env, ["task", "show", clean.taskId]),
      new RegExp(
        `^workspace: \\.worktrees/${clean.taskId} \\(worktree on branch ${clean.taskId}, materialized; ` +
          "setup: none; managed by Harness",
        "mu",
      ),
    );
    await run(root, env, ["task", "release", clean.taskId]);
    const cancelled = await text(root, env, [
      "task",
      "transition",
      clean.taskId,
      "cancelled",
      "--reason",
      "demo",
      "--force",
    ]);
    assert.match(cancelled, /removed/u);
    assert.equal(existsSync(cleanTree.cwd), false);
    assert.equal(git(root, "branch", "--list", cleanTree.branch), "");
    assert.equal((await worktreeOf(clean.taskId)).state, "reclaimed");

    // An unmerged commit survives at an archive tag when the task is archived.
    const committed = await seedTask(root, env, "wt-commit");
    await run(root, env, ["task", "start", committed.taskId, "--execution-id", committed.executionId]);
    const committedTree = await worktreeOf(committed.taskId);
    writeFileSync(path.join(committedTree.cwd, "result.txt"), "result\n");
    git(committedTree.cwd, "add", "result.txt");
    git(committedTree.cwd, "commit", "-qm", "unmerged result");
    const head = git(committedTree.cwd, "rev-parse", "HEAD");
    await run(root, env, ["task", "release", committed.taskId]);
    const archived = await text(root, env, ["task", "archive", committed.taskId, "--reason", "demo"]),
      tag = `archive/wt-${path.basename(committedTree.cwd)}`;
    assert.match(archived, new RegExp(`kept at tag ${tag}`, "u"));
    assert.equal(existsSync(committedTree.cwd), false);
    assert.equal(git(root, "rev-parse", `${tag}^{commit}`), head);

    // Uncommitted work is never deleted: the worktree stays and the receipt says why.
    const dirty = await seedTask(root, env, "wt-dirty");
    await run(root, env, ["task", "start", dirty.taskId, "--execution-id", dirty.executionId]);
    const dirtyTree = await worktreeOf(dirty.taskId);
    writeFileSync(path.join(dirtyTree.cwd, "draft.txt"), "draft\n");
    await run(root, env, ["task", "release", dirty.taskId]);
    const retained = await text(root, env, [
      "task",
      "transition",
      dirty.taskId,
      "cancelled",
      "--reason",
      "demo",
      "--force",
    ]);
    assert.match(retained, /warning: Worktree retained at .+ \(uncommitted changes\)\./u);
    assert.equal(existsSync(path.join(dirtyTree.cwd, "draft.txt")), true);
    assert.equal((await worktreeOf(dirty.taskId)).state, "retained");

    // A first dispatch without --cwd checks the worktree out and runs the worker there. The stub
    // worker emits its file change as a protocol frame but never commits, so the dispatch settles
    // unknown and exits 1 (F-4C182EEE); the worktree mechanics below are what this case verifies.
    const dispatched = await seedTask(root, env, "wt-dispatch");
    const dispatchedRun = await runMaybe(root, env, [
      "agent",
      "run",
      "terra",
      "--prompt",
      "work here",
      "--task",
      dispatched.taskId,
      "--no-stream",
    ]);
    assert.equal(dispatchedRun.status, 1, `${dispatchedRun.stderr}\n${JSON.stringify(dispatchedRun.receipt)}`);
    const spawn = dispatchedRun.receipt.spawn as Record<string, unknown>;
    const dispatchedTree = await worktreeOf(dispatched.taskId),
      mission = await readPublishedDispatch(
        path.join(dispatched.artifactRoot, "missions", `${String(spawn.dispatchId)}.md`),
      );
    assert.equal(dispatchedTree.state, "materialized");
    assert.match(
      mission,
      new RegExp(`^Worker repository root: ${escapeRegExp(realpathSync.native(dispatchedTree.cwd))}$`, "mu"),
    );

    // A close-time reclaim that fails is not the end: once the worktree is clean, a daemon start reconciles it away.
    const missed = await seedTask(root, env, "wt-restart");
    await run(root, env, ["task", "start", missed.taskId, "--execution-id", missed.executionId]);
    const missedTree = await worktreeOf(missed.taskId);
    writeFileSync(path.join(missedTree.cwd, "draft.txt"), "draft\n");
    await run(root, env, ["task", "release", missed.taskId]);
    const retainedAtClose = await text(root, env, [
      "task",
      "transition",
      missed.taskId,
      "cancelled",
      "--reason",
      "demo",
      "--force",
    ]);
    assert.match(retainedAtClose, /warning: Worktree retained at .+ \(uncommitted changes\)\./u);
    assert.equal(existsSync(missedTree.cwd), true, "the dirty close keeps the worktree once more");
    rmSync(path.join(missedTree.cwd, "draft.txt"));
    assert.equal((await run(root, env, ["daemon", "stop"])).ok, true);
    assert.equal((await run(root, env, ["daemon", "start", "--service"])).ok, true);
    // The restarted daemon attaches the repository and runs the same reconciliation a close runs; poll the disk.
    // The reconciliation removes the worktree before it deletes the branch, so wait for both.
    // The sweep is the last job attach queues, behind runtime adoption and archive upkeep, so a loaded runner takes longer.
    let reclaimState = {
      worktreeExists: existsSync(missedTree.cwd),
      branchExists: git(root, "branch", "--list", missedTree.branch) !== "",
    };
    const reclaimStartedAt = performance.now();
    await waitForCondition(
      () => {
        reclaimState = {
          worktreeExists: existsSync(missedTree.cwd),
          branchExists: git(root, "branch", "--list", missedTree.branch) !== "",
        };
        return !reclaimState.worktreeExists && !reclaimState.branchExists;
      },
      "startup reconciliation to reclaim the worktree and branch",
      { describeLast: () => JSON.stringify(reclaimState) },
    );
    context.diagnostic(`startup-reclaim-ms=${Math.round(performance.now() - reclaimStartedAt)}`);
    assert.equal((await worktreeOf(missed.taskId)).state, "reclaimed");

    const help = spawnSync(process.execPath, [cli, "--root", root, "task", "create", "--help"], {
      encoding: "utf8",
      env,
    });
    assert.match(help.stdout, /no command is needed/u);
  },
);

// dec_8B3FCCD256CAC5B0BF3CCEDE58 end to end: nothing about npm, main or a remote is assumed. A plain repository on
// master with no origin gets a task-id worktree, runs the steps its Settings declare, refuses a start whose step
// fails, reruns only what failed, and reclaims the worktree when the task closes.
test(
  "a repository with no npm, no remote and a master branch runs its declared setup in a task-id worktree",
  { timeout: 300_000 },
  async (context) => {
    const fixture = await createRuntimeFixture(context),
      { root, env } = fixture,
      marker = path.join(path.dirname(root), "setup-ran.txt"),
      gate = path.join(path.dirname(root), "allow-second-step");
    git(root, "config", "user.name", "Plain Demo");
    git(root, "config", "user.email", "plain@example.invalid");
    writeFileSync(path.join(root, ".gitignore"), `${readFileSync(path.join(root, ".gitignore"), "utf8")}.worktrees/\n`);
    git(root, "add", ".gitignore");
    git(root, "commit", "-qm", "base");
    git(root, "branch", "-M", "master");
    assert.equal(existsSync(path.join(root, "package.json")), false);
    assert.match(await text(root, env, ["settings", "read"]), /^worktree\.setup: none$/mu);
    // Repository Settings are the principal's to change, not an agent executor's.
    const { HARNESS_ACTOR: _agent, ...owner } = env,
      writeMarkerStep = `run: "${process.execPath}" -e "const fs=require('node:fs'),p=require('node:path');fs.appendFileSync(p.join(process.env.HARNESS_REPO_ROOT,'..','setup-ran.txt'),process.env.HARNESS_TASK_ID+String.fromCharCode(10))"`,
      gateStep = `run: "${process.execPath}" -e "process.exit(require('node:fs').existsSync(process.argv[1])?0:1)" "${gate}"`;
    await text(root, owner, ["settings", "update", "--worktree-setup", writeMarkerStep, "--worktree-setup", gateStep]);
    assert.match(
      await text(root, env, ["settings", "read"]),
      new RegExp(`^worktree\\.setup: ${escapeRegExp(writeMarkerStep)}; ${escapeRegExp(gateStep)}$`, "mu"),
    );

    const plain = await seedTask(root, env, "wt-plain"),
      refused = spawnSync(
        process.execPath,
        [cli, "--root", root, "task", "start", plain.taskId, "--execution-id", plain.executionId],
        { encoding: "utf8", env },
      );
    console.log(`$ ha task start ${plain.taskId}\n${refused.stdout}${refused.stderr}`.trimEnd());
    assert.notEqual(refused.status, 0);
    assert.match(
      `${refused.stdout}${refused.stderr}`,
      new RegExp(`setup step 2 \\(${escapeRegExp(gateStep)}\\) failed: exit code 1`, "u"),
    );
    assert.match(`${refused.stdout}${refused.stderr}`, /Log: .+harness-setup[/\\]step-2\.log/u);
    assert.match(`${refused.stdout}${refused.stderr}`, new RegExp(`run ha task start ${plain.taskId} again`, "u"));
    const tree = path.join(realpathSync.native(root), ".worktrees", plain.taskId);
    assert.equal(existsSync(tree), true, "a failed setup keeps the worktree");
    assert.match(
      await text(root, env, ["task", "show", plain.taskId]),
      new RegExp(
        `; setup: ${escapeRegExp(writeMarkerStep)} \\(done\\); ${escapeRegExp(gateStep)} \\(pending, runs at next start\\); managed by Harness`,
        "mu",
      ),
    );
    assert.equal(git(tree, "branch", "--show-current"), plain.taskId);
    assert.equal(git(tree, "rev-parse", "HEAD"), git(root, "rev-parse", "master"));
    assert.equal(readFileSync(marker, "utf8"), `${plain.taskId}\n`);

    writeFileSync(gate, "");
    const started = await text(root, env, ["task", "start", plain.taskId, "--execution-id", plain.executionId]);
    assert.match(started, new RegExp(`Setup ran: ${escapeRegExp(gateStep)}`, "u"));
    assert.equal(readFileSync(marker, "utf8"), `${plain.taskId}\n`, "the step that succeeded does not run again");
    assert.match(
      await text(root, env, ["task", "show", plain.taskId]),
      new RegExp(
        `^workspace: \\.worktrees/\\S+ \\(worktree on branch \\S+, materialized; setup: ${escapeRegExp(writeMarkerStep)} \\(done\\); ${escapeRegExp(gateStep)} \\(done\\); `,
        "mu",
      ),
    );

    await run(root, env, ["task", "release", plain.taskId]);
    const closed = await text(root, env, [
      "task",
      "transition",
      plain.taskId,
      "cancelled",
      "--reason",
      "demo",
      "--force",
    ]);
    assert.match(closed, /removed/u);
    assert.equal(existsSync(tree), false);
    assert.equal(git(root, "branch", "--list", plain.taskId), "");
  },
);

// A start's or a dispatch's setup runs on this node outside the repository write queue: a long install holds only
// that start or dispatch, and every other write goes through while it runs; the queue receives it once setup is done.
for (const { name, command } of [
  {
    name: "start",
    command: (task: ReturnType<typeof seedTask>) => ["task", "start", task.taskId, "--execution-id", task.executionId],
  },
  {
    name: "dispatch",
    command: (task: ReturnType<typeof seedTask>) => [
      "agent",
      "run",
      "terra",
      "--prompt",
      "work here",
      "--task",
      task.taskId,
      "--no-stream",
    ],
  },
])
  test(`a long worktree setup holds only its own ${name}, never the repository's other writes`, async (context) => {
    const fixture = await createRuntimeFixture(context),
      { parent, root, env } = fixture,
      running = path.join(path.dirname(root), "setup-running"),
      release = path.join(path.dirname(root), "setup-release");
    gitRepository(root);
    await installIdentities(parent, root, env);
    const { HARNESS_ACTOR: _agent, ...owner } = env,
      slowStep = `run: "${process.execPath}" -e "const fs=require('node:fs');fs.writeFileSync(process.argv[1],'');setInterval(function(){if(fs.existsSync(process.argv[2]))process.exit(0)},50)" "${running}" "${release}"`;
    await text(root, owner, ["settings", "update", "--worktree-setup", slowStep]);
    const slow = await seedTask(root, env, "wt-slow-setup"),
      start = spawn(process.execPath, [cli, "--root", root, ...command(slow)], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      }),
      output: string[] = [],
      exited = new Promise<number | null>((resolve) => start.once("close", resolve));
    start.stdout.on("data", (chunk: Buffer) => output.push(String(chunk)));
    start.stderr.on("data", (chunk: Buffer) => output.push(String(chunk)));
    try {
      await waitForValue(() => (existsSync(running) ? true : null), "worktree setup to begin", {
        describeLast: () => output.join(""),
      });
      // The setup is still waiting on its release; another task's create is a write to the same repository.
      const other = spawnSync(
        process.execPath,
        [
          cli,
          "--root",
          root,
          "task",
          "create",
          "--id",
          "task-during-setup",
          "--admin",
          "--title",
          "written during setup",
        ],
        {
          encoding: "utf8",
          env,
          timeout: 30_000,
        },
      );
      assert.equal(other.status, 0, `a write during setup must not wait for it:\n${other.stdout}\n${other.stderr}`);
      assert.equal(existsSync(release), false);
    } finally {
      writeFileSync(release, "");
    }
    // A start holds no runtime; the dispatch variant's stub worker settles unknown without a
    // commit, so only the start variant still exits 0 (F-4C182EEE).
    assert.equal(await exited, name === "dispatch" ? 1 : 0, output.join(""));
    // A dispatch's mission carries the same note a start prints: the checkout it runs in was prepared first.
    assert.match(output.join(""), new RegExp(`Setup ran: ${escapeRegExp(slowStep)}`, "u"));
  });

async function text(root: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<string> {
  const result = await runCliInProcessWithOptions({
    argv: ["--root", root, ...args],
    env,
    replaceEnv: true,
  });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  // The demonstration record for dec_BBA713052997C3EF5F5D3DD952: what a person sees at each step.
  console.log(`$ ha ${args.join(" ")}\n${result.stdout.trimEnd()}`);
  return result.stdout;
}

// ha init already made the project a Git repository that ignores the Harness roots; give it a first commit on
// main and an origin to cut worktrees from.
function gitRepository(root: string): void {
  const remote = path.join(path.dirname(root), "origin.git"),
    ignore = path.join(root, ".gitignore");
  git(path.dirname(root), "init", "--bare", "-q", remote);
  git(root, "config", "user.name", "Worktree Demo");
  git(root, "config", "user.email", "worktree@example.invalid");
  writeFileSync(ignore, `${readFileSync(ignore, "utf8")}.worktrees/\nnode_modules/\n`);
  writeFileSync(path.join(root, "README.md"), "demo\n");
  git(root, "add", ".gitignore", "README.md");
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

describe("work-root-presentation-status", () => {
  // CEO ruling 2026-10-11 (task_603cb40efa645d06812b1df7ba goal 5): a work whose subtask started
  // presents active through the kernel's single presentation-status derivation — the same read model
  // `ha work list` and the GUI overview consume. The root's own event status stays planned (its
  // completion stays explicit); only the presented status derives from the subtree.
  test("ha work list presents a planned work as active once a subtask starts", async (context) => {
    const { root, env } = await createRuntimeFixture(context);
    gitRepository(root);
    assert.equal((await run(root, env, ["daemon", "stop"])).ok, true);
    let decisionId: string;
    try {
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("runtime-cli"),
        rootDir: canonicalRoot(root),
        ownerId: "work-root-presentation-status",
      });
      try {
        decisionId = await acceptedWorkDecision(
          cell,
          withPolicyGroup(
            { actor: { principal: { personId: "owner" }, executor: null }, source: "local" as const },
            "contributor",
          ),
          "work-root-presentation-status",
        );
      } finally {
        await cell.close();
      }
    } finally {
      assert.equal((await run(root, env, ["daemon", "start", "--service"])).ok, true);
    }
    const seed = async (taskId: string, title: string, extra: readonly string[] = []) => {
      const created = await run(root, env, ["task", "create", "--id", taskId, "--admin", "--title", title, ...extra]),
        packagePath = String(created.workspacePackagePath);
      await published(root, env, created);
      writeFileSync(path.join(root, packagePath, "task_plan.md"), realizedTaskPlan(title));
      await run(root, env, ["doc", "sync", "--submit", "--path", `${packagePath}/task_plan.md`]);
      return taskId;
    };
    const work = await seed("task-work-status-root", "工作状态派生验收", [
      "--task-class",
      "work",
      "--decision",
      decisionId,
    ]);
    await seed("task-work-status-slice", "切片一", ["--work", work]);
    const statusOf = async () => {
      const listed = (await run(root, env, ["work", "list", "--all"])) as unknown as {
        readonly rows: readonly { readonly taskId: string; readonly status: string }[];
      };
      return listed.rows.find((row) => row.taskId === work)!.status;
    };
    assert.equal(await statusOf(), "planned", "a work whose members have not started stays planned");
    const started = await run(root, env, [
      "task",
      "start",
      "task-work-status-slice",
      "--execution-id",
      "exec-work-status",
    ]);
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    assert.equal(await statusOf(), "active", "a subtask start moves the presented work status to active");
    // The presentation derives active, but the root itself never runs an execution: task show reports
    // no executions and points at the subtree for completion instead of a root-level lifecycle move.
    const shown = (await run(root, env, ["task", "show", work])) as unknown as { readonly evidence: string };
    assert.match(String(shown.evidence), /"executions":\[\]/u, "the root runs no execution of its own");
    assert.match(
      String(shown.evidence),
      /A work root's status derives from its subtree; complete or cancel its child tasks instead/u,
    );
  });

  function gitRepository(repo: string): void {
    const remote = path.join(path.dirname(repo), "origin.git");
    git(path.dirname(repo), "init", "--bare", "-q", remote);
    git(repo, "config", "user.name", "Work Status Demo");
    git(repo, "config", "user.email", "work-status@example.invalid");
    writeFileSync(path.join(repo, "README.md"), "demo\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-qm", "base");
    git(repo, "branch", "-M", "main");
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "-u", "origin", "main");
  }

  function git(cwd: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }

  test(
    "Concurrent fact writes preserve runtime progress attribution and task wait artifacts",
    { timeout: 300_000 },
    async (context) => {
      const fixture = await createRuntimeFixture(context);
      await installIdentities(fixture.parent, fixture.root, fixture.env);
      const { root, env } = fixture;
      const { taskId, executionId, packagePath } = await seedTask(root, env, "progress");
      await run(root, env, ["task", "start", taskId, "--execution-id", executionId]);
      const concurrentProjectionReads = await Promise.all([
          ...Array.from({ length: 6 }, (_, index) =>
            runAsync(root, env, [
              "fact",
              "record",
              taskId,
              "--statement",
              `Concurrent projection observation ${String(index + 1)}`,
              "--source",
              `test:runtime-cli-concurrency:${String(index + 1)}`,
            ]),
          ),
          runAsync(root, env, [
            "agent",
            "run",
            "terra",
            "--prompt",
            `progress-middle:${taskId}`,
            "--cwd",
            ".",
            "--task",
            taskId,
            "--no-stream",
          ]),
        ]),
        factWrites = concurrentProjectionReads.slice(0, 6),
        progressResult = concurrentProjectionReads[6]!;
      assert.equal(
        factWrites.every((result) => result.status === 0 && result.receipt.outcome === "applied"),
        true,
        JSON.stringify(factWrites),
      );
      // The progress worker appends checkpoints but delivers no commit or submission, so it settles
      // unknown and its no-stream exit is 1 (F-4C182EEE); the attribution assertions below are unchanged.
      assert.equal(progressResult.status, 1, `${progressResult.stderr}\n${JSON.stringify(progressResult.receipt)}`);
      context.diagnostic(
        `projection readiness concurrency: ${JSON.stringify({ factWrites: factWrites.length, runtime: progressResult.receipt.outcome })}`,
      );
      const progressRun = progressResult.receipt,
        progressDispatchId = String((progressRun.spawn as Record<string, unknown>).dispatchId),
        shownProgress = JSON.parse(String((await run(root, env, ["task", "show", taskId])).evidence)) as {
          progress: Array<{
            actor: { executor: unknown };
            payload: { text: string; evidence: unknown[]; runtimeSessionId?: string };
          }>;
        },
        runtimeExecutor = { kind: "agent", id: `runtime-session:${progressRun.runtimeSessionId}` };
      assert.deepEqual(
        shownProgress.progress.map((event) => event.payload.text),
        ["Provider checkpoint one.", "Provider checkpoint two."],
      );
      assert.equal(
        shownProgress.progress.every((event) => event.payload.evidence.length === 1),
        true,
      );
      assert.deepEqual(
        shownProgress.progress.map((event) => event.actor.executor),
        [runtimeExecutor, runtimeExecutor],
      );
      assert.deepEqual(
        shownProgress.progress.map((event) => event.payload.runtimeSessionId),
        [progressRun.runtimeSessionId, progressRun.runtimeSessionId],
      );
      const unrelatedProgress = await runMaybe(root, { ...env, HARNESS_ACTOR: "agent:unrelated-runtime" }, [
        "task",
        "progress",
        "append",
        taskId,
        "--text",
        "Unrelated checkpoint.",
        "--evidence",
        "test:reports/runtime-progress.txt:unrelated",
      ]);
      assert.equal(unrelatedProgress.status, 1);
      assert.equal(unrelatedProgress.receipt.code, "progress_lease_required");
      const taskWait = await runMaybe(root, env, ["runtime", "status", "--task", taskId, "--wait", "--no-stream"]);
      assert.equal(taskWait.status, 1, `${taskWait.stderr}\n${JSON.stringify(taskWait.receipt)}`);
      assert.equal(taskWait.receipt.outcome, "stopped");
      const waitedRow = (taskWait.receipt.dispatches as Array<Record<string, unknown>>).find(
        (row) => row.dispatchId === progressDispatchId,
      );
      assert.equal(waitedRow?.exitCode, 0);
      assert.equal(waitedRow?.dispatchPath, `${packagePath}/artifacts/dispatches/${progressDispatchId}.json`);
      assert.equal(waitedRow?.reportPath, `${packagePath}/artifacts/reports/${progressDispatchId}.md`);
    },
  );
});

describe("worktree-base-refusal", () => {
  // Issue #4431: a task started in an unborn repository records "no workspace here"; a later task-bound
  // dispatch must still refuse before provider launch instead of letting resolveDispatchCwd use the root.
  test("a task-bound dispatch after a start refuses an unborn repository before launch", async (context) => {
    const fixture = await createRuntimeFixture(context),
      { parent, root, env } = fixture;
    // No gitRepository(root): the project repository is left exactly as ha init made it, with an unborn main.
    await installIdentities(parent, root, env);
    const task = await seedTask(root, env, "wt-unborn-started");
    await published(
      root,
      env,
      await run(root, env, ["task", "start", task.taskId, "--execution-id", task.executionId]),
    );
    const dispatch = await runMaybe(root, env, ["agent", "run", "terra", "--task", task.taskId, "--no-stream"]);
    assert.notEqual(dispatch.status, 0, `${dispatch.stderr}\n${JSON.stringify(dispatch.receipt)}`);
    assert.equal(dispatch.receipt.code, "worktree_base_unavailable", JSON.stringify(dispatch.receipt));
    assert.equal("spawn" in dispatch.receipt, false, "no provider launch may be recorded");
    assert.equal(existsSync(path.join(root, ".worktrees", task.taskId)), false);
  });
});

describe("vertical-kind-cli", () => {
  const canonicalDecisionPin = "sha256:f8ccb58e91a8da7c67fe57d1e02e78bdb1bf1972abc721d4a542d27f5919ffdb",
    binding = withPolicyGroup(
      {
        actor: {
          principal: { personId: "person-vertical-kind-cli" },
          executor: { kind: "agent" as const, id: "vertical-kind-cli-edge" },
        },
        source: "local" as const,
      },
      "contributor",
    );

  /**
   * `external-document` is the owner's motivating sample: a category enum plus declared relations to
   * a task and a decision. It exists only in the declaration, so a passing run proves the CLI can
   * declare an arbitrary Kind without a source-code branch.
   */
  const externalDocument = {
    id: "external-document",
    entityType: "artifact",
    idPrefix: "EXTDOC",
    display: { singular: "External Document", plural: "External Documents" },
    descriptorSchemaRef: "schema://artifact-descriptor",
    store: { pathTemplate: "docs/external/{id}.json" },
    locatorKinds: ["repository-path", "url", "external-key"],
    relations: [
      {
        type: "relates",
        sourceKind: "external-document",
        targetKind: "task",
        reads: "The external document supports the task it is attached to.",
        strength: "weak",
        decisionClaimRef: "decision/dec_29CCC98CD0241D0C9806AC1CF1/CH1",
        decisionContentPin: canonicalDecisionPin,
      },
      {
        type: "relates",
        sourceKind: "external-document",
        targetKind: "decision",
        reads: "The external document records the decision it was cited by.",
        strength: "weak",
        decisionClaimRef: "decision/dec_29CCC98CD0241D0C9806AC1CF1/CH1",
        decisionContentPin: canonicalDecisionPin,
      },
    ],
    attributes: { category: { type: "string", enum: ["meeting-minutes", "technical-note"], required: true } },
  };

  test("CLI declares external-document, publishes schema v2, imports an entity, relates it, and retires the Kind", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-vertical-kind-cli-e2e-")),
      repoId = workspaceId("vertical-kind-cli-e2e"),
      sourcePath = "docs/external/kickoff.md";
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(root);
      mkdirSync(path.join(root, "docs/external"), { recursive: true });
      writeFileSync(path.join(root, sourcePath), "# Kickoff minutes\n\nExternal document source.\n");
      git(root, "add", sourcePath);
      git(root, "commit", "-qm", "add external document source");
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "vertical-kind-cli-center",
        now: monotonicClock(),
      });

      // 1. Create the Kind through the CLI's upsert command. Version 1 knows only `category`.
      const created = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--declaration",
        JSON.stringify(externalDocument),
        "--expected-version",
        "0",
      ]);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const createdEvidence = evidence(created) as { kindRef: string; kindVersion: number },
        kindRef = createdEvidence.kindRef,
        kindRevision = Number(created.revision);
      grantArtifactKindScopes(repoId, kindRef);
      assert.match(kindRef, /^entity-kind\/KND-[0-9a-f]{32}$/u);
      assert.equal(createdEvidence.kindVersion, 1);

      // 2. The read side reports the same identity and the fence the next write must present.
      const listed = await runCli(cell, root, ["vertical", "kind", "list"]),
        listedRow = (evidence(listed) as { kinds: readonly { kindId: string; revision: number }[] }).kinds.find(
          (row) => `entity-kind/${row.kindId}` === kindRef,
        );
      assert.equal(listedRow?.revision, kindRevision, JSON.stringify(listed));

      // 3. A declaration the center cannot accept is refused at the command that introduced it, with
      //    the field or the immutable facet named, and leaves the accepted declaration untouched.
      const missingClaim = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--declaration",
        JSON.stringify({
          ...externalDocument,
          id: "external-document-missing-claim",
          // A distinct prefix keeps each negative case on the failure it names: the compiler rejects a
          // reused idPrefix before the field this assertion is about is reached.
          idPrefix: "EXTDM",
          relations: [
            {
              ...externalDocument.relations[0],
              sourceKind: "external-document-missing-claim",
              decisionClaimRef: undefined,
            },
          ],
        }),
        "--expected-version",
        "0",
      ]);
      assert.equal(missingClaim.outcome, "op_rejected", JSON.stringify(missingClaim));
      assert.equal(missingClaim.code, "vertical_declaration_invalid", JSON.stringify(missingClaim));
      assert.match(
        String(missingClaim.rejectionExplanation),
        /relations\.0\.decisionClaimRef/u,
        JSON.stringify(missingClaim),
      );

      const badPin = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--declaration",
        JSON.stringify({
          ...externalDocument,
          id: "external-document-bad-pin",
          // Distinct identity facets keep this case about the pin: the compiler rejects a reused
          // idPrefix or pathTemplate first, and that would mask the refusal this assertion names.
          idPrefix: "EXTDB",
          store: { pathTemplate: "docs/external-bad-pin/{id}.json" },
          relations: [
            {
              ...externalDocument.relations[0],
              sourceKind: "external-document-bad-pin",
              decisionContentPin: `sha256:${"f".repeat(64)}`,
            },
          ],
        }),
        "--expected-version",
        "0",
      ]);
      assert.equal(badPin.outcome, "op_rejected", JSON.stringify(badPin));
      assert.equal(badPin.code, "vertical_declaration_invalid", JSON.stringify(badPin));
      assert.match(String(badPin.rejectionExplanation), /pin mismatch/iu, JSON.stringify(badPin));

      const renamedPrefix = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--kind",
        kindRef,
        "--declaration",
        JSON.stringify({ ...externalDocument, idPrefix: "OTHER" }),
        "--expected-version",
        String(kindRevision),
      ]);
      assert.equal(renamedPrefix.outcome, "op_rejected", JSON.stringify(renamedPrefix));
      assert.equal(renamedPrefix.code, "destructive_kind_change", JSON.stringify(renamedPrefix));
      assert.match(String(renamedPrefix.rejectionExplanation), /idPrefix is immutable/u, JSON.stringify(renamedPrefix));

      const movedStore = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--kind",
        kindRef,
        "--declaration",
        JSON.stringify({ ...externalDocument, store: { pathTemplate: "docs/moved/{id}.json" } }),
        "--expected-version",
        String(kindRevision),
      ]);
      assert.equal(movedStore.outcome, "op_rejected", JSON.stringify(movedStore));
      assert.equal(movedStore.code, "destructive_kind_change", JSON.stringify(movedStore));
      assert.match(String(movedStore.rejectionExplanation), /pathTemplate is immutable/u, JSON.stringify(movedStore));

      // Identity facets that shape every stored descriptor are immutable for the same reason: changing
      // them would leave already-imported instances unable to update or archive.
      const movedDescriptor = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--kind",
        kindRef,
        "--declaration",
        JSON.stringify({ ...externalDocument, descriptorSchemaRef: "schema://task-frontmatter" }),
        "--expected-version",
        String(kindRevision),
      ]);
      assert.equal(movedDescriptor.outcome, "op_rejected", JSON.stringify(movedDescriptor));
      assert.equal(movedDescriptor.code, "destructive_kind_change", JSON.stringify(movedDescriptor));
      assert.match(
        String(movedDescriptor.rejectionExplanation),
        /descriptorSchemaRef is immutable/u,
        JSON.stringify(movedDescriptor),
      );

      const movedLocators = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--kind",
        kindRef,
        "--declaration",
        JSON.stringify({ ...externalDocument, locatorKinds: ["url"] }),
        "--expected-version",
        String(kindRevision),
      ]);
      assert.equal(movedLocators.outcome, "op_rejected", JSON.stringify(movedLocators));
      assert.equal(movedLocators.code, "destructive_kind_change", JSON.stringify(movedLocators));
      assert.match(
        String(movedLocators.rejectionExplanation),
        /locatorKinds are immutable/u,
        JSON.stringify(movedLocators),
      );

      const lifecycleViaUpsert = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--kind",
        kindRef,
        "--declaration",
        JSON.stringify({ ...externalDocument, retired: false }),
        "--expected-version",
        String(kindRevision),
      ]);
      assert.equal(lifecycleViaUpsert.outcome, "op_rejected", JSON.stringify(lifecycleViaUpsert));
      assert.equal(lifecycleViaUpsert.code, "destructive_kind_change", JSON.stringify(lifecycleViaUpsert));
      assert.match(
        String(lifecycleViaUpsert.rejectionExplanation),
        /Retirement is not an upsert facet/u,
        JSON.stringify(lifecycleViaUpsert),
      );

      const duplicateCreate = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--declaration",
        JSON.stringify(externalDocument),
        "--expected-version",
        "0",
      ]);
      assert.equal(duplicateCreate.outcome, "op_rejected", JSON.stringify(duplicateCreate));
      assert.equal(duplicateCreate.code, "kind_exists", JSON.stringify(duplicateCreate));

      const stillV1 = await runCli(cell, root, ["vertical", "kind", "show", kindRef]);
      assert.equal(
        (evidence(stillV1) as { kind: { revision: number } }).kind.revision,
        kindRevision,
        "rejected declarations do not move the Kind's fence",
      );

      // 4. A version-1 instance cannot use the attribute v2 will introduce.
      const undeclared = await runCli(cell, root, [
        "entity",
        "import",
        "--kind",
        kindRef,
        "--mode",
        "snapshot",
        "--locator",
        sourcePath,
        "--expected-version",
        "0",
        "--attributes",
        JSON.stringify({ category: "meeting-minutes", owner: "qa" }),
      ]);
      assert.equal(undeclared.outcome, "op_rejected", JSON.stringify(undeclared));
      assert.equal(undeclared.code, "invalid_entity_contract", JSON.stringify(undeclared));

      // 5. A stale fence is refused; the same command at the shown revision publishes v2.
      const stalePublish = await runCli(cell, root, [
        "vertical",
        "kind",
        "publish-schema",
        kindRef,
        "--attributes",
        JSON.stringify({
          category: { type: "string", enum: ["meeting-minutes", "technical-note"], required: true },
          owner: { type: "string" },
        }),
        "--expected-version",
        "0",
      ]);
      assert.equal(stalePublish.outcome, "op_rejected", JSON.stringify(stalePublish));
      assert.equal(stalePublish.code, "revision_conflict", JSON.stringify(stalePublish));

      const shown = await runCli(cell, root, ["vertical", "kind", "show", kindRef]),
        shownKind = (evidence(shown) as { kind: { revision: number; schemaVersions: readonly { version: number }[] } })
          .kind;
      assert.equal(shownKind.revision, kindRevision);
      assert.equal(shownKind.schemaVersions.at(-1)?.version, 1);

      const published = await runCli(cell, root, [
        "vertical",
        "kind",
        "publish-schema",
        kindRef,
        "--attributes",
        JSON.stringify({
          category: { type: "string", enum: ["meeting-minutes", "technical-note"], required: true },
          owner: { type: "string" },
        }),
        "--expected-version",
        String(shownKind.revision),
      ]);
      assert.equal(published.outcome, "applied", JSON.stringify(published));
      assert.equal((evidence(published) as { kindVersion: number }).kindVersion, 2);
      const v2Revision = Number(published.revision);

      // 6. Import an instance at v2 and read back the pinned version and pure attributes.
      const imported = await runCli(cell, root, [
        "entity",
        "import",
        "--kind",
        kindRef,
        "--mode",
        "snapshot",
        "--locator",
        sourcePath,
        "--expected-version",
        "0",
        "--title",
        "Kickoff minutes",
        "--attributes",
        JSON.stringify({ category: "meeting-minutes", owner: "qa" }),
      ]);
      assert.equal(imported.outcome, "applied", JSON.stringify(imported));
      const entityId = String(imported.entityId);
      assert.ok(entityId.length > 0, JSON.stringify(imported));
      const readBack = await runCli(cell, root, ["entity", "get", kindRef, "--id", entityId]),
        entity = (evidence(readBack) as { entity: { value: { kindVersion: number; attributes: unknown } } }).entity;
      assert.equal(entity.value.kindVersion, 2);
      assert.deepEqual(entity.value.attributes, { category: "meeting-minutes", owner: "qa" });

      // A facet change is refused after instances exist too, and the stored instance keeps updating
      // under the descriptor it was imported with instead of becoming permanently unmaintainable.
      const locatorsAfterImport = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--kind",
        kindRef,
        "--declaration",
        JSON.stringify({ ...externalDocument, locatorKinds: ["url"] }),
        "--expected-version",
        String(v2Revision),
      ]);
      assert.equal(locatorsAfterImport.code, "destructive_kind_change", JSON.stringify(locatorsAfterImport));
      const updatedEntity = await runCli(cell, root, [
        "entity",
        "update",
        kindRef,
        "--id",
        entityId,
        "--expected-version",
        String(imported.revision),
        "--attributes",
        JSON.stringify({ category: "meeting-minutes", owner: "lead" }),
      ]);
      assert.equal(updatedEntity.outcome, "applied", JSON.stringify(updatedEntity));
      const reread = await runCli(cell, root, ["entity", "get", kindRef, "--id", entityId]),
        rereadEntity = (evidence(reread) as { entity: { value: { attributes: unknown } } }).entity;
      assert.deepEqual(rereadEntity.value.attributes, { category: "meeting-minutes", owner: "lead" });

      // 7. Attach a real Relation from the imported entity to a task, using only the CLI command shape.
      const task = await cell.run(
        { kind: "task-create", taskId: "task_external_document", title: "External document relation target" },
        binding,
      );
      assert.equal(task.outcome, "applied", JSON.stringify(task));
      const related = await runCli(cell, root, [
        "relation",
        "relate",
        "--source-ref",
        `${kindRef}/${entityId}`,
        "--target-ref",
        "task/task_external_document",
        "--type",
        "relates",
        "--rationale",
        "The kickoff minutes support this task.",
        "--expected-version",
        "0",
      ]);
      assert.equal(related.outcome, "applied", JSON.stringify(related));
      assert.match(String(related.relationId), /^rel_[0-9a-f]{16}$/u);

      // 8. Retire under the Kind's own fence; a stale fence is refused first.
      const staleRetire = await runCli(cell, root, [
        "vertical",
        "kind",
        "retire",
        kindRef,
        "--reason",
        "Sample retired after acceptance",
        "--expected-version",
        String(kindRevision),
      ]);
      assert.equal(staleRetire.outcome, "op_rejected", JSON.stringify(staleRetire));
      assert.equal(staleRetire.code, "revision_conflict", JSON.stringify(staleRetire));
      const retired = await runCli(cell, root, [
        "vertical",
        "kind",
        "retire",
        kindRef,
        "--reason",
        "Sample retired after acceptance",
        "--expected-version",
        String(v2Revision),
      ]);
      assert.equal(retired.outcome, "applied", JSON.stringify(retired));

      // Retirement is not an upsert facet: the archived Kind cannot be resurrected or have its reason
      // rewritten, and it stays closed to new imports.
      const resurrection = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--kind",
        kindRef,
        "--declaration",
        JSON.stringify({ ...externalDocument, retired: false }),
        "--expected-version",
        String(retired.revision),
      ]);
      assert.equal(resurrection.outcome, "op_rejected", JSON.stringify(resurrection));
      assert.equal(resurrection.code, "destructive_kind_change", JSON.stringify(resurrection));
      const reasonRewrite = await runCli(cell, root, [
        "vertical",
        "kind",
        "upsert",
        "--kind",
        kindRef,
        "--declaration",
        JSON.stringify({ ...externalDocument, reason: "rewritten reason" }),
        "--expected-version",
        String(retired.revision),
      ]);
      assert.equal(reasonRewrite.code, "destructive_kind_change", JSON.stringify(reasonRewrite));
      const importAfterRetire = await runCli(cell, root, [
        "entity",
        "import",
        "--kind",
        kindRef,
        "--mode",
        "snapshot",
        "--locator",
        sourcePath,
        "--expected-version",
        "0",
        "--attributes",
        JSON.stringify({ category: "meeting-minutes", owner: "qa" }),
      ]);
      assert.equal(importAfterRetire.outcome, "op_rejected", JSON.stringify(importAfterRetire));

      const active = await runCli(cell, root, ["vertical", "kind", "list"]),
        activeKinds = (evidence(active) as { kinds: readonly { kindRef?: string; id: string }[] }).kinds;
      assert.equal(
        activeKinds.some((row) => row.id === "external-document"),
        false,
        "retired kinds leave the default list",
      );
      const all = await runCli(cell, root, ["vertical", "kind", "list", "--include-retired"]),
        allKinds = (evidence(all) as { kinds: readonly { id: string; retired?: boolean }[] }).kinds,
        retiredRow = allKinds.find((row) => row.id === "external-document");
      assert.equal(retiredRow?.retired, true);
      const shownRetired = await runCli(cell, root, ["vertical", "kind", "show", kindRef]),
        retiredKind = (evidence(shownRetired) as { kind: { retired?: boolean; revision: number } }).kind;
      assert.equal(retiredKind.retired, true);
      assert.equal(retiredKind.revision, Number(retired.revision));
    } finally {
      await cell?.close();
      removeTempRepository(root);
    }
  });

  async function runCli(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    root: string,
    argv: readonly string[],
  ): Promise<Record<string, unknown>> {
    const parsed = parseThinCommand(argv, root);
    assert.equal(parsed.ok, true, `${argv.join(" ")}\n${JSON.stringify(parsed)}`);
    if (!parsed.ok) throw new Error("unreachable");
    const receipt = await cell.run(parsed.command.action, binding);
    assert.equal(typeof receipt, "object", JSON.stringify(receipt));
    return receipt as unknown as Record<string, unknown>;
  }

  function evidence(receipt: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(String(receipt.evidence)) as Record<string, unknown>;
  }

  function monotonicClock(): () => string {
    let second = 0;
    return () => new Date(Date.UTC(2026, 9, 28) + second++ * 1_000).toISOString();
  }

  function git(root: string, ...args: readonly string[]): string {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  }

  const runtimeAttachWhileBlockedTest = async (context: TestContext) => {
    const fixture = setupAutostartFixture(),
      repoId = "runtime-attach-live",
      taskId = "task-runtime-attach-live",
      runtimeSessionId = "runtime-session-attach-live",
      blocker = path.join(fixture.parent, "vertical-attach.block"),
      started = `${blocker}.started`,
      endpoint = localUserDaemonEndpoint(fixture.userRoot, "default");
    let client: JsonRpcLineClient | undefined, scriptRequest: Promise<Record<string, unknown>> | undefined;
    try {
      await register(fixture.root, fixture.userRoot, repoId);
      assert.equal(
        (
          await runAutostartCli(fixture.root, fixture.userRoot, [
            "task",
            "create",
            "--id",
            taskId,
            "--admin",
            "--title",
            "Runtime Attach Live",
          ])
        ).outcome,
        "applied",
      );
      await stopAutostartDaemon(fixture.root, fixture.userRoot);
      await seedAttachableRuntime(fixture.root, fixture.userRoot, repoId, runtimeSessionId);
      writeFileSync(blocker, "blocked\n", "utf8");
      const launched = await runMaybeInProcess(fixture.root, fixture.userRoot, ["daemon", "start", "--service"], {
        env: { ...cliEnv(fixture.root, fixture.userRoot), HARNESS_TEST_VERTICAL_SCRIPT_BLOCK_FILE: blocker },
      });
      assert.equal(
        launched.status,
        0,
        `${launched.stderr}\n${launched.stdout}\n${existsSync(path.join(fixture.userRoot, "logs", "daemon-default.log")) ? readFileSync(path.join(fixture.userRoot, "logs", "daemon-default.log"), "utf8") : "daemon log missing"}`,
      );
      // Host readiness precedes repository attachment; establish the seeded read before measuring idle attach.
      const ready = await waitForValue(async () => {
        const receipt = await requestDaemonJsonRpcAt(
          endpoint,
          "repo.agentRuntime.sessions.read",
          { repo: { repoId }, payload: { runtimeSessionId } },
          2_000,
          30_000,
        );
        return receipt.code === "repo_warming" ? null : receipt;
      }, "seeded runtime repository to finish attaching before the idle probe");
      assert.equal(ready.ok, true, JSON.stringify(ready));
      assert.equal(
        (ready.session as Record<string, unknown>).runtimeSessionId,
        runtimeSessionId,
        JSON.stringify(ready),
      );
      const idle = await probeRuntimeAttach(endpoint, repoId, runtimeSessionId);

      const socket = await connectSocket(endpoint, 2_000);
      client = new JsonRpcLineClient(socket, socket);
      await client.request("protocol.hello", { protocolVersion: currentDaemonProtocolVersion }, 2_000);
      scriptRequest = client.request("repo.script.run", {
        repo: { repoId },
        payload: { scriptId: "vertical:software-coding:repository-audit", taskId, inputs: {}, dryRun: true },
      }) as Promise<Record<string, unknown>>;
      const launch = await Promise.race([
        waitForFileContent(started).then(() => ({ state: "started" as const })),
        scriptRequest.then((receipt) => ({ state: "settled" as const, receipt })),
      ]);
      assert.equal(launch.state, "started", JSON.stringify(launch));

      const readStarted = performance.now(),
        read = await requestDaemonJsonRpcAt(
          endpoint,
          "repo.agentRuntime.sessions.read",
          { repo: { repoId }, payload: { runtimeSessionId } },
          2_000,
          500,
        ),
        loaded = await probeRuntimeAttach(endpoint, repoId, runtimeSessionId);
      const snapshot = {
        elapsedMs: Math.round(performance.now() - readStarted),
        revision: read.sourceRevision,
        runtimeSessionId: (read.session as Record<string, unknown>).runtimeSessionId,
      };

      rmSync(blocker, { force: true });
      const scriptReceipt = await scriptRequest;
      const recovered = await probeRuntimeAttach(endpoint, repoId, runtimeSessionId);
      context.diagnostic(
        `runtime attach three-point control: ${JSON.stringify({ idle, loaded: { snapshot, attach: loaded }, recovered, scriptOutcome: scriptReceipt.outcome })}`,
      );

      assert.equal(idle.status, "attached", JSON.stringify(idle));
      assert.equal(snapshot.runtimeSessionId, runtimeSessionId, JSON.stringify(snapshot));
      assert.equal(loaded.status, "attached", JSON.stringify(loaded));
      assert.equal(recovered.status, "attached", JSON.stringify(recovered));
    } finally {
      rmSync(blocker, { force: true });
      await scriptRequest?.catch(() => undefined);
      client?.close();
    }
  };
  test(
    "runtime stream attach stays live before, during, and after a blocked vertical script",
    { timeout: process.platform === "win32" ? 240_000 : 120_000 },
    runtimeAttachWhileBlockedTest,
  );
});
