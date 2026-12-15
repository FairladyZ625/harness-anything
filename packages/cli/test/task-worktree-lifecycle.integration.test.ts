// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  cli,
  createRuntimeFixture,
  installIdentities,
  readPublishedDispatch,
  run,
  runMaybe,
  seedTask,
} from "./runtime-cli.fixtures.ts";
import { waitForCondition, waitForValue } from "../../../tools/fixtures/wait-for-condition.ts";
import { runCliInProcessWithOptions } from "./fixtures/in-process-cli.ts";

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
