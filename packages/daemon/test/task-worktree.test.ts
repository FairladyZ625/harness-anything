// harness-test-tier: integration
import test, { describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  linkSync,
  renameSync,
  utimesSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { waitForDurableCondition } from "../../../tools/fixtures/event-arrival.ts";
import type { TaskV2, WriteReceiptDraft, TaskWorktreeBindingV1 } from "@harness-anything/kernel";
import { readDispatchStageClock, withDispatchStageClock } from "../src/daemon-host/dispatch-stage-clock.ts";
import {
  applyTaskWorktreeLifecycle,
  checkoutTaskWorktree,
  closedWorktreeSweeper,
  pinnedReviewWorktreeDefect,
  prepareTaskStartWorktree,
  reclaimReviewWorktree,
  resolveManagedReviewWorktreePath,
  taskWorkspaceView,
  verifyReviewCheckout,
} from "../src/daemon-host/task-worktree.ts";
import { nodeModulesSetupAdapter } from "../src/daemon-host/worktree-setup-node-modules.ts";
import { remoteDefaultBranch, repositoryBaseRef } from "../src/daemon-host/schedule-occurrence-workspace.ts";
import {
  isLinkedWorktree,
  noWorktreeSetup,
  readWorktreeSetupSucceeded,
  runWorktreeSetup,
  worktreeSetupFailure,
  taskWorktreeDocumentBase,
} from "../src/daemon-host/worktree-setup.ts";
import { sweepClosedWorktrees } from "./fixtures/closed-worktree-sweep.ts";
import { initRepo, git } from "./task-surface.fixtures.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { prepareDispatchWorktree } from "../src/daemon-host/runtime-resume-admission.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { renameLegacyTaskWorktrees } from "../src/daemon-host/task-worktree-legacy-rename.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openFencedRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { cloneGoldenBootstrappedRepo } from "./fixtures/task-golden-cell.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";

describe("task-worktree.test.ts", () => {
  const taskId = "task_12345678",
    bindingOf = (id: string) => ({ branch: id, path: `.worktrees/${id}` }),
    binding = bindingOf(taskId);

  // The binding is derived from the task and the output shape of the preset snapshot it was compiled from.
  const repositoryDiff = () => ({ profile: { outputShape: "repository-diff" } });

  const sweepInput = (rootDir: string, readTask: (id: string) => TaskV2 | null) => ({
    rootDir,
    readTask,
    readPresetSnapshot: repositoryDiff,
    readWorktree: noWorktreeSetup,
  });

  /**
   * The lifecycle as the repository drives it: a start's checkout finishes before the write is queued, and the
   * queued write is `write` wrapped by the close-time reclaim.
   */
  async function lifecycle(
    root: string,
    task: (id: string) => TaskV2 | null,
    action: { readonly kind: string; readonly taskId?: string },
    options: {
      readonly source?: unknown;
      readonly setup?: readonly string[];
      readonly write?: () => WriteReceiptDraft;
      readonly requestSweep?: () => void;
    },
  ) {
    const input = {
        ...sweepInput(root, task),
        readWorktree: () => ({ ...noWorktreeSetup(), setup: options.setup ?? [] }),
        requestClosedWorktreeSweep: options.requestSweep,
      },
      source = options.source ?? "local",
      annotate = (await prepareTaskStartWorktree(input, action, source)) ?? ((receipt: WriteReceiptDraft) => receipt);
    return annotate(await applyTaskWorktreeLifecycle(input, action, source, async () => (options.write ?? applied)()));
  }

  test("the first start checks the bound worktree out once, from the default branch, and names both", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      let task = boundTask("active");
      const started = await lifecycle(fixture.root, () => task, { kind: "task-start", taskId }, {}),
        cwd = path.join(fixture.root, binding.path);
      assert.equal(git(cwd, "branch", "--show-current"), taskId);
      assert.equal(git(cwd, "rev-parse", "HEAD"), git(fixture.root, "rev-parse", "origin/main"));
      assert.match(
        String((started as { summary?: unknown }).summary),
        new RegExp(`checked out on ${taskId} from origin/main\\. Harness manages this worktree; no command`, "u"),
      );
      assert.deepEqual(taskWorkspaceView(fixture.root, task, "tasks/x", repositoryDiff, null), {
        kind: "worktree",
        ...binding,
        state: "materialized",
      });
      // A later start or dispatch finds the checkout in place instead of cutting a second one.
      assert.deepEqual(await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()), {
        cwd,
        branch: taskId,
        baseRef: null,
        setup: { ok: true, ran: [] },
      });
      task = boundTask("cancelled");
      assert.equal(taskWorkspaceView(fixture.root, task, "tasks/x", repositoryDiff, null)?.kind, "worktree");
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("the base is the repository's own default branch: origin/HEAD, else the main checkout's branch", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      // A remote without origin/HEAD: the main checkout's branch, as its origin copy.
      assert.equal(repositoryBaseRef(fixture.root), "origin/main");
      // From a linked worktree the fallback is still the main checkout's branch, not the worktree's own.
      const linked = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd;
      assert.equal(remoteDefaultBranch(linked), "origin/main");
      // A remote whose default branch is not main.
      git(fixture.root, "push", "-q", "origin", "main:trunk");
      git(fixture.root, "fetch", "-q", "origin");
      git(fixture.root, "remote", "set-head", "origin", "trunk");
      assert.equal(repositoryBaseRef(fixture.root), "origin/trunk");
    } finally {
      removeTempRepository(fixture.base);
    }
    const local = mkdtempSync(path.join(tmpdir(), "ha-task-worktree-master-"));
    t.after(() => removeTempRepository(local));
    try {
      // No remote at all, default branch master: the worktree starts from the local master.
      git(local, "init", "-q", "-b", "master");
      git(local, "config", "user.name", "Worktree Test");
      git(local, "config", "user.email", "worktree@example.invalid");
      writeFileSync(path.join(local, ".gitignore"), ".worktrees\n");
      git(local, "add", ".gitignore");
      git(local, "commit", "-qm", "base");
      assert.equal(repositoryBaseRef(local), "master");
      const checkout = await checkoutTaskWorktree(local, taskId, binding, noWorktreeSetup());
      assert.equal(checkout?.baseRef, "master");
      assert.equal(git(checkout!.cwd, "rev-parse", "HEAD"), git(local, "rev-parse", "master"));
    } finally {
      removeTempRepository(local);
    }
  });

  test("a task checkout ignores an unpublished local main commit and starts from origin/main", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const published = git(fixture.root, "rev-parse", "origin/main");
      commit(fixture.root, "local-only.txt");
      assert.notEqual(git(fixture.root, "rev-parse", "main"), published, "the primary checkout is locally ahead");

      const checkout = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!;
      assert.equal(checkout.baseRef, "origin/main");
      assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), published);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a fresh start refreshes only the default branch, and still starts from the main the remote published", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      // A sibling checkout advances main and publishes an unrelated task branch at the same time.
      // It is built from an explicit `main`, never from the bare remote's HEAD: that HEAD follows the
      // host's `init.defaultBranch`, so cloning would land on an unborn `master` where `main` is
      // expected and the push below would be a non-fast-forward.
      const other = path.join(fixture.base, "other");
      git(fixture.base, "init", "--quiet", "-b", "main", other);
      git(other, "config", "user.name", "Other Node");
      git(other, "config", "user.email", "other@example.invalid");
      git(other, "remote", "add", "origin", path.join(fixture.base, "remote.git"));
      git(other, "fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main");
      git(other, "reset", "--quiet", "--hard", "origin/main");
      writeFileSync(path.join(other, "advanced.txt"), "advanced\n");
      git(other, "add", "advanced.txt");
      git(other, "commit", "--quiet", "-m", "advance main");
      git(other, "push", "--quiet", "origin", "HEAD:refs/heads/main");
      git(other, "checkout", "--quiet", "-b", "task_unrelated");
      writeFileSync(path.join(other, "unrelated.txt"), "unrelated\n");
      git(other, "add", "unrelated.txt");
      git(other, "commit", "--quiet", "-m", "unrelated task");
      git(other, "push", "--quiet", "origin", "HEAD:refs/heads/task_unrelated");
      const advanced = git(other, "rev-parse", "HEAD~1");

      const checkout = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!;
      // The baseline is the main the remote published, not the local ref the fixture left behind.
      assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), advanced);
      assert.equal(checkout.baseRef, "origin/main");
      // The unrelated task branch was not fetched: a start transfers only the default branch's objects.
      assert.equal(
        spawnSync("git", ["-C", fixture.root, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/task_unrelated"])
          .status,
        1,
        "an unfiltered fetch would have brought the unrelated task branch in",
      );
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a caller that already fetched the default branch cuts a fresh checkout without fetching it again", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const fetched = git(fixture.root, "rev-parse", "origin/main"),
        other = path.join(fixture.base, "other");
      // The remote advances after the caller's own fetch; only a second fetch in the checkout could observe it.
      git(fixture.base, "init", "--quiet", "-b", "main", other);
      git(other, "remote", "add", "origin", path.join(fixture.base, "remote.git"));
      git(other, "fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main");
      git(other, "reset", "--quiet", "--hard", "origin/main");
      writeFileSync(path.join(other, "advanced.txt"), "advanced\n");
      git(other, "add", "advanced.txt");
      git(
        other,
        "-c",
        "user.name=Other",
        "-c",
        "user.email=other@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "advance",
      );
      git(other, "push", "--quiet", "origin", "HEAD:refs/heads/main");

      const { checkout, stages } = await withDispatchStageClock(async () => {
        const checkout = (await checkoutTaskWorktree(
          fixture.root,
          taskId,
          binding,
          noWorktreeSetup(),
          undefined,
          undefined,
          {
            defaultBranchFetched: true,
          },
        ))!;
        return { checkout, stages: readDispatchStageClock().stages ?? {} };
      });
      assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), fetched, "the checkout cuts from the caller's fetch");
      assert.equal(git(fixture.root, "rev-parse", "origin/main"), fetched, "no second default-branch fetch ran");
      assert.deepEqual(Object.keys(stages).toSorted(), ["published_branch_fetch", "worktree_add", "worktree_setup"]);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("setup steps run once in order inside the worktree with the Harness variables", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const record =
          'echo "$1 $HARNESS_TASK_ID $HARNESS_WORKTREE $HARNESS_REPO_ROOT" >> "$HARNESS_REPO_ROOT/../steps.txt"',
        setup = [`run: sh -c '${record}' - first`, `run: sh -c '${record}' - second`],
        task = boundTask("active"),
        started = await lifecycle(fixture.root, () => task, { kind: "task-start", taskId }, { setup }),
        cwd = path.join(fixture.root, binding.path);
      assert.deepEqual(readFileSync(path.join(fixture.base, "steps.txt"), "utf8").trim().split(/\r?\n/u), [
        `first ${taskId} ${cwd} ${fixture.root}`,
        `second ${taskId} ${cwd} ${fixture.root}`,
      ]);
      assert.match(
        String((started as { summary?: unknown }).summary),
        /Setup ran: run: sh .* first; run: sh .* second\./u,
      );
      // A second start (or a dispatch) finds every step done and runs none again.
      await lifecycle(fixture.root, () => task, { kind: "task-start", taskId }, { setup });
      assert.equal(readFileSync(path.join(fixture.base, "steps.txt"), "utf8").trim().split(/\r?\n/u).length, 2);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a failing setup step refuses the start, keeps the worktree, and a retry reruns only what failed", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const counter = path.join(fixture.base, "count.txt").replaceAll("\\", "/"),
        gate = path.join(fixture.base, "gate").replaceAll("\\", "/"),
        setup = [`run: echo x >> ${counter}`, `run: echo checking; test -e ${gate}`],
        task = boundTask("planned");
      let writes = 0;
      const write = () => {
        writes += 1;
        return applied();
      };
      await assert.rejects(
        lifecycle(fixture.root, () => task, { kind: "task-start", taskId }, { setup, write }),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, "worktree_setup_failed");
          assert.match(error.message, /setup step 2 \(run: echo checking; test -e .*gate\) failed: exit code 1/u);
          assert.match(error.message, /Log: .*harness-setup[/\\]step-2\.log\./u);
          assert.match(error.message, new RegExp(`run ha task start ${taskId} again`, "u"));
          const log = /Log: (\S+)\. /u.exec(error.message)![1]!;
          assert.equal(
            readFileSync(log, "utf8").replaceAll("\r\n", "\n"),
            "$ run: echo checking; test -e " + gate + "\nchecking\n",
          );
          return true;
        },
      );
      assert.equal(writes, 0, "the start is never written while setup fails");
      assert.equal(existsSync(path.join(fixture.root, binding.path)), true, "the worktree is kept");
      writeFileSync(gate, "");
      const started = await lifecycle(fixture.root, () => task, { kind: "task-start", taskId }, { setup, write });
      assert.equal(writes, 1);
      assert.match(String((started as { summary?: unknown }).summary), /Setup ran: run: echo checking/u);
      assert.equal(
        readFileSync(counter, "utf8").replaceAll("\r\n", "\n"),
        "x\n",
        "the step that succeeded does not run again",
      );
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a task read sees only the setup steps that succeeded in this worktree, not the ones Settings declares", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const checkout = await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup());
      // Checked out before Settings declared anything: nothing has run here yet.
      assert.deepEqual(readWorktreeSetupSucceeded(checkout!.cwd), []);
      await runWorktreeSetup({ rootDir: fixture.root, cwd: checkout!.cwd, taskId, steps: ["run: true", "run: false"] });
      assert.deepEqual(readWorktreeSetupSucceeded(checkout!.cwd), ["run: true"]);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a run step still going at the timeout fails like any other step and names the timeout and its log", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const checkout = await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()),
        result = await runWorktreeSetup({
          rootDir: fixture.root,
          cwd: checkout!.cwd,
          taskId,
          steps: ["run: echo installing; sleep 30"],
          stepTimeoutMs: 300,
        });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.detail, "timed out after 0.3s");
      assert.match(
        worktreeSetupFailure(checkout!.cwd, result, `run ha task start ${taskId} again`),
        /setup step 1 \(run: echo installing; sleep 30\) failed: timed out after 0\.3s\. Log: .*harness-setup[/\\]step-1\.log\./u,
      );
      assert.match(
        readFileSync(result.log, "utf8").replaceAll("\r\n", "\n"),
        /^\$ run: echo installing; sleep 30\ninstalling\n/u,
      );
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("the Settings step timeout reaches the checkout: a raised section value outlives a step the default kills", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      // The section a checkout receives is the Settings `worktree` section whole; its timeout governs the steps.
      const checkout = await checkoutTaskWorktree(fixture.root, taskId, binding, {
        setup: ["run: echo outlived > slow-step.out; sleep 1"],
        setupStepTimeoutMs: 20 * 60 * 1000,
      });
      assert.equal(
        readFileSync(path.join(checkout!.cwd, "slow-step.out"), "utf8").replaceAll("\r\n", "\n"),
        "outlived\n",
      );
      // The same section with a 300ms timeout stops that step instead: the value, not the wiring, decides.
      const stopped = await checkoutTaskWorktree(fixture.root, taskId, binding, {
        setup: ["run: sleep 5"],
        setupStepTimeoutMs: 300,
      });
      assert.equal(stopped!.setup.ok, false);
      if (stopped.setup.ok) return;
      assert.equal(stopped.setup.detail, "timed out after 0.3s");
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test(
    "a run step stopped at the timeout takes the processes it started with it",
    { skip: process.platform === "win32" ? "POSIX process groups" : false, timeout: 30_000 },
    async (t) => {
      const fixture = repositoryFixture(t);
      try {
        const checkout = await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()),
          pidFile = path.join(fixture.base, "install.pid"),
          result = await runWorktreeSetup({
            rootDir: fixture.root,
            cwd: checkout!.cwd,
            taskId,
            // Like `npm ci`: the shell waits on a process it started, which would keep writing the worktree.
            steps: [
              `run: node -e "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)" & echo $! > ${pidFile}; wait`,
            ],
            stepTimeoutMs: 300,
          });
        assert.equal(result.ok, false);
        const pid = Number(readFileSync(pidFile, "utf8"));
        assert.ok(Number.isSafeInteger(pid) && pid > 0, "the step must have started a child");
        t.signal.addEventListener(
          "abort",
          () => {
            if (alive(pid)) process.kill(pid, "SIGKILL");
          },
          { once: true },
        );
        await waitForDurableCondition(() => !alive(pid));
      } finally {
        removeTempRepository(fixture.base);
      }
    },
  );

  /** A killed orphan left unreaped (a container whose init reaps nothing) is a zombie, not a running process. */
  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      // The process can be reaped between the signal probe and the stat read; a missing stat means it is gone.
      return process.platform !== "linux" || !/^\d+ \(.*\) Z /u.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  }

  test("the node-modules adapter mirrors the root store and removes its mirror before the worktree is reclaimed", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      mkdirSync(path.join(fixture.root, "node_modules", "left-pad"), { recursive: true });
      const scopedPackage = path.join(fixture.root, "node_modules", "@scope", "package");
      mkdirSync(path.join(scopedPackage, "nested"), { recursive: true });
      writeFileSync(path.join(scopedPackage, "index.js"), "module.exports = 'scoped';\n");
      writeFileSync(path.join(scopedPackage, "nested", "data.txt"), "preserve scoped package data\n");
      const sourceSnapshot = snapshotTree(path.join(fixture.root, "node_modules"));
      // Without the ignore rule the mirror would read as uncommitted work; the adapter's cleanup is what removes it.
      writeFileSync(path.join(fixture.root, ".gitignore"), ".worktrees\n");
      git(fixture.root, "commit", "-qam", "track node_modules visibility");
      git(fixture.root, "push", "-q", "origin", "main");
      let task = boundTask("active");
      await lifecycle(fixture.root, () => task, { kind: "task-start", taskId }, { setup: ["node-modules"] });
      const cwd = path.join(fixture.root, binding.path);
      assert.equal(lstatSync(path.join(cwd, "node_modules")).isDirectory(), true);
      assert.equal(lstatSync(path.join(cwd, "node_modules", "left-pad")).isSymbolicLink(), true);
      assert.equal(lstatSync(path.join(cwd, "node_modules", "@scope", "package")).isSymbolicLink(), true);
      task = boundTask("cancelled");
      const closed = await lifecycle(fixture.root, () => task, { kind: "task-transition", taskId }, {});
      assert.equal(closed.warnings, undefined);
      assert.equal(existsSync(cwd), false);
      assert.deepEqual(snapshotTree(path.join(fixture.root, "node_modules")), sourceSnapshot);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("the node-modules adapter rejects a package link whose source is outside the repository", async (t) => {
    const fixture = repositoryFixture(t),
      outside = path.join(fixture.base, "outside-package"),
      scope = path.join(fixture.root, "node_modules", "@runtime"),
      worktree = path.join(fixture.root, ".worktrees", taskId);
    mkdirSync(path.join(outside, "nested"), { recursive: true });
    writeFileSync(path.join(outside, "nested", "keep.txt"), "external source stays\n");
    mkdirSync(scope, { recursive: true });
    symlinkSync(outside, path.join(scope, "shared"), process.platform === "win32" ? "junction" : "dir");
    mkdirSync(worktree, { recursive: true });

    await assert.rejects(
      nodeModulesSetupAdapter.prepare({ rootDir: fixture.root, cwd: worktree }),
      /outside repository root/u,
    );
    assert.equal(existsSync(path.join(worktree, "node_modules")), false, "the partial mirror is removed");
    assert.equal(readFileSync(path.join(outside, "nested", "keep.txt"), "utf8"), "external source stays\n");
  });

  test("an edge workspace installs the worktree's own lockfile and never touches an ancestor tree", async (t) => {
    // The edge shape (2026-10-27): the node's rootDir is the Harness workspace — its own Git history, no package
    // manifest — and the task worktree is checked out from the product commit. The workspace sits under a directory
    // that *does* carry a manifest, which is what makes a bare `npm ci` here dangerous rather than merely broken:
    // npm walks up and reifies that ancestor's dependencies. The adapter must install the worktree's lockfile only.
    const base = mkdtempSync(path.join(tmpdir(), "ha-edge-node-modules-")),
      ancestor = path.join(base, "home"),
      product = path.join(base, "product"),
      workspace = path.join(ancestor, "harness-edge", "canonical"),
      worktree = path.join(workspace, ".worktrees", taskId);
    t.after(() => removeTempRepository(base));
    // A real-looking ancestor install: a lockfile npm would happily reify, and a marker-only node_modules to detect it.
    mkdirSync(path.join(ancestor, "node_modules", "ancestor-only"), { recursive: true });
    writeFileSync(path.join(ancestor, "node_modules", "ancestor-only", "index.js"), "module.exports = 1;\n");
    writeFileSync(path.join(ancestor, "package.json"), '{"name":"ancestor","version":"1.0.0","private":true}\n');
    writeFileSync(
      path.join(ancestor, "package-lock.json"),
      JSON.stringify({
        name: "ancestor",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "ancestor", version: "1.0.0" } },
      }),
    );
    git(base, "init", "-q", "-b", "main", product);
    git(product, "config", "user.name", "Edge Test");
    git(product, "config", "user.email", "edge@example.invalid");
    // A lockfile npm ci can satisfy without a registry: the one dependency is a directory in the product.
    mkdirSync(path.join(product, "fixture-dep"), { recursive: true });
    writeFileSync(path.join(product, "fixture-dep", "package.json"), '{"name":"fixture-dep","version":"1.0.0"}\n');
    writeFileSync(path.join(product, "fixture-dep", "index.js"), "module.exports = 'fixture-dep';\n");
    writeFileSync(
      path.join(product, "package.json"),
      JSON.stringify({
        name: "product",
        version: "1.0.0",
        private: true,
        dependencies: { "fixture-dep": "file:./fixture-dep" },
      }),
    );
    writeFileSync(
      path.join(product, "package-lock.json"),
      JSON.stringify({
        name: "product",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { name: "product", version: "1.0.0", dependencies: { "fixture-dep": "file:./fixture-dep" } },
          "fixture-dep": { version: "1.0.0" },
          "node_modules/fixture-dep": { resolved: "fixture-dep", link: true },
        },
      }),
    );
    writeFileSync(path.join(product, ".gitignore"), "node_modules/\n");
    git(product, "add", "-A");
    git(product, "commit", "-qm", "product");
    const productCommit = git(product, "rev-parse", "HEAD");

    mkdirSync(workspace, { recursive: true });
    git(workspace, "init", "-q", "-b", "main");
    git(workspace, "config", "user.name", "Edge Test");
    git(workspace, "config", "user.email", "edge@example.invalid");
    mkdirSync(path.join(workspace, "harness"), { recursive: true });
    writeFileSync(path.join(workspace, "harness", "harness.yaml"), "schema: harness-layout/v1\n");
    git(workspace, "add", "harness/harness.yaml");
    git(workspace, "commit", "-qm", "edge workspace");
    git(workspace, "fetch", "-q", product, productCommit);
    git(workspace, "worktree", "add", "-q", "-b", taskId, worktree, productCommit);

    await nodeModulesSetupAdapter.prepare({ rootDir: workspace, cwd: worktree });

    assert.equal(existsSync(path.join(workspace, "node_modules")), false, "the workspace root gains no store");
    assert.equal(existsSync(path.join(worktree, "node_modules", "fixture-dep", "index.js")), true);
    // The ancestor is what a bare `npm ci` at the workspace root would have reified instead.
    assert.equal(existsSync(path.join(ancestor, "node_modules", "ancestor-only", "index.js")), true);
  });

  test("a worktree with neither a store to share nor a lockfile of its own fails without installing anywhere", async (t) => {
    // Without a worktree lockfile a bare `npm ci` would climb to the ancestor's manifest and install that tree. The
    // step must fail instead, naming what is missing, and leave every directory outside the worktree exactly as it was.
    const base = mkdtempSync(path.join(tmpdir(), "ha-node-modules-nolock-")),
      ancestor = path.join(base, "home"),
      workspace = path.join(ancestor, "harness-edge", "canonical"),
      worktree = path.join(workspace, ".worktrees", taskId);
    t.after(() => removeTempRepository(base));
    mkdirSync(path.join(ancestor, "node_modules", "ancestor-only"), { recursive: true });
    writeFileSync(path.join(ancestor, "node_modules", "ancestor-only", "index.js"), "module.exports = 1;\n");
    writeFileSync(path.join(ancestor, "package.json"), '{"name":"ancestor","version":"1.0.0","private":true}\n');
    writeFileSync(
      path.join(ancestor, "package-lock.json"),
      JSON.stringify({
        name: "ancestor",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "ancestor", version: "1.0.0" } },
      }),
    );
    mkdirSync(worktree, { recursive: true });
    await assert.rejects(
      nodeModulesSetupAdapter.prepare({ rootDir: workspace, cwd: worktree }),
      /has no package-lock\.json or npm-shrinkwrap\.json/u,
    );
    assert.deepEqual(readdirSync(ancestor).sort(), [
      "harness-edge",
      "node_modules",
      "package-lock.json",
      "package.json",
    ]);
    assert.equal(existsSync(path.join(ancestor, "node_modules", "ancestor-only", "index.js")), true);
    assert.equal(existsSync(path.join(worktree, "node_modules")), false);
  });

  test("a checkout whose directory was removed is restored onto its surviving branch", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd;
      writeFileSync(path.join(cwd, "kept.txt"), "kept\n");
      git(cwd, "add", "kept.txt");
      git(cwd, "commit", "-qm", "kept");
      const head = git(cwd, "rev-parse", "HEAD");
      git(fixture.root, "worktree", "remove", cwd);
      await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup());
      assert.equal(git(cwd, "rev-parse", "HEAD"), head);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a Git-less node has no worktree to give, and forwarded writes leave checkouts alone", async (t) => {
    const gitless = mkdtempSync(path.join(tmpdir(), "ha-task-worktree-gitless-")),
      fixture = repositoryFixture(t);
    try {
      assert.equal(await checkoutTaskWorktree(gitless, taskId, binding, noWorktreeSetup()), null);
      const gitlessStart = await lifecycle(gitless, () => boundTask("active"), { kind: "task-start", taskId }, {});
      assert.match(
        String((gitlessStart as { summary?: unknown }).summary),
        /No worktree on this node: it is not a Git work tree/u,
      );
      assert.equal(taskWorkspaceView(gitless, boundTask("planned"), "tasks/x", repositoryDiff, null)?.kind, "worktree");
      const receipt = applied(),
        task = boundTask("active");
      for (const source of ["remote_direct", { kind: "node", nodeId: "edge" }])
        assert.equal(
          await lifecycle(fixture.root, () => task, { kind: "task-start", taskId }, { source, write: () => receipt }),
          receipt,
        );
      assert.equal(existsSync(path.join(fixture.root, binding.path)), false);
    } finally {
      removeTempRepository(gitless);
      removeTempRepository(fixture.base);
    }
  });

  test("a task that does not change repository files works in its own task package", (t) => {
    const fixture = repositoryFixture(t);
    try {
      assert.deepEqual(
        taskWorkspaceView(
          fixture.root,
          boundTask("active"),
          "tasks/task_12345678-lifecycle",
          () => ({
            profile: { outputShape: "task-package-artifact" },
          }),
          path.join(fixture.root, "harness"),
        ),
        { kind: "task-package", path: "harness/tasks/task_12345678-lifecycle" },
      );
      // The agenda passes no authored root and so reads no files: a task-package workspace is simply not shown there.
      assert.equal(
        taskWorkspaceView(
          fixture.root,
          boundTask("active"),
          "tasks/task_12345678-lifecycle",
          () => ({
            profile: { outputShape: "task-package-artifact" },
          }),
          null,
        ),
        null,
      );
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("closing a task reclaims its worktree by the managed-worktree rule", async (t) => {
    const cases = [
      {
        name: "clean with nothing new: worktree and branch removed",
        work: () => undefined,
        expect: { present: false, branch: false, tag: false, summary: /removed/u, warning: null },
      },
      {
        name: "unmerged commit: kept at an archive tag, then removed",
        work: (cwd: string) => commit(cwd, "unmerged.txt"),
        expect: {
          present: false,
          branch: false,
          tag: true,
          summary: new RegExp(`kept at tag archive/wt-${taskId}`, "u"),
          warning: null,
        },
      },
      {
        name: "commit already upstream by patch (squash or cherry-pick): removed without a tag",
        work: (cwd: string, root: string) => {
          commit(cwd, "landed.txt");
          git(root, "cherry-pick", git(cwd, "rev-parse", "HEAD"));
          git(root, "push", "-q", "origin", "main");
        },
        expect: { present: false, branch: false, tag: false, summary: /removed/u, warning: null },
      },
      {
        name: "uncommitted changes: retained and reported",
        work: (cwd: string) => writeFileSync(path.join(cwd, "draft.txt"), "draft\n"),
        expect: { present: true, branch: true, tag: false, summary: null, warning: /retained .*uncommitted changes/u },
      },
    ] as const;
    for (const scenario of cases)
      await t.test(scenario.name, async () => {
        const fixture = repositoryFixture(t);
        try {
          let task = boundTask("active");
          const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd;
          scenario.work(cwd, fixture.root);
          task = boundTask("cancelled");
          const closed = await lifecycle(fixture.root, () => task, { kind: "task-transition", taskId }, {}),
            summary = (closed as { summary?: string }).summary ?? null;
          assert.equal(existsSync(cwd), scenario.expect.present);
          assert.equal(git(fixture.root, "branch", "--list", binding.branch).length > 0, scenario.expect.branch);
          assert.equal(git(fixture.root, "tag", "--list", `archive/wt-${taskId}`).length > 0, scenario.expect.tag);
          if (scenario.expect.summary) assert.match(String(summary), scenario.expect.summary);
          else assert.equal(summary, null);
          if (scenario.expect.warning) assert.match(String(closed.warnings?.[0]), scenario.expect.warning);
          else assert.equal(closed.warnings, undefined);
          const view = taskWorkspaceView(fixture.root, task, "tasks/x", repositoryDiff, null);
          assert.equal(view?.kind === "worktree" && view.state, scenario.expect.present ? "retained" : "reclaimed");
        } finally {
          removeTempRepository(fixture.base);
        }
      });
  });

  test("a closed task's initialized submodules are reclaimed, and dirty submodule work is retained", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      addSubmodule(fixture);
      let task = boundTask("active");
      const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd,
        submodule = path.join(cwd, "modules", "upstream");
      git(cwd, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
      assert.equal(existsSync(path.join(submodule, "upstream.txt")), true);
      // Work inside the submodule is uncommitted work: the superproject's status names it, so it is kept.
      writeFileSync(path.join(submodule, "upstream.txt"), "edited in the submodule\n");
      task = boundTask("cancelled");
      const dirty = await lifecycle(fixture.root, () => task, { kind: "task-transition", taskId }, {});
      assert.equal(existsSync(cwd), true);
      assert.match(String(dirty.warnings?.[0]), /retained .*uncommitted changes/u);
      assert.equal(git(submodule, "status", "--porcelain"), "M upstream.txt");
      // Clean it: the same close removes the worktree even though git refuses a plain removal of initialized submodules.
      git(submodule, "checkout", "-q", "--", "upstream.txt");
      const clean = await lifecycle(fixture.root, () => task, { kind: "task-transition", taskId }, {});
      assert.equal(existsSync(cwd), false);
      assert.match(String((clean as { summary?: string }).summary), /removed/u);
      assert.equal(git(fixture.root, "branch", "--list", binding.branch), "");
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a residue directory a late writer left at a reclaimed path reads as reclaimed, not a worktree", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd;
      assert.equal(isLinkedWorktree(cwd), true, "a fresh checkout is a linked worktree");
      let task = boundTask("active");
      task = boundTask("cancelled");
      await lifecycle(fixture.root, () => task, { kind: "task-transition", taskId }, {});
      assert.equal(existsSync(cwd), false, "the reclaim removed the worktree");
      // What a writer from an earlier run recreates at the dead path: a Node compile cache under
      // node_modules — a directory with no `.git`, so not a worktree whatever its name suggests.
      const residue = path.join(cwd, "node_modules", ".cache", "harness-node-compile", "v24-arm64");
      mkdirSync(residue, { recursive: true });
      writeFileSync(path.join(residue, "cache-blob"), "cache\n");
      assert.equal(isLinkedWorktree(cwd), false);
      // The task read takes the residue as already reclaimed instead of failing on the missing `.git`.
      assert.deepEqual(taskWorkspaceView(fixture.root, task, "tasks/x", repositoryDiff, null), {
        kind: "worktree",
        ...binding,
        state: "reclaimed",
      });
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a close leaves other closed tasks' worktrees to the sweep it requests, which reclaims them once clean", async (t) => {
    for (const clean of [true, false])
      await t.test(clean ? "cleaned: reclaimed" : "still dirty: retained", async () => {
        const fixture = repositoryFixture(t),
          otherId = "task_87654321",
          tasks = new Map<string, TaskV2>([
            [taskId, boundTask("active")],
            [otherId, { ...boundTask("active"), taskId: otherId }],
          ]),
          readTask = (id: string) => tasks.get(id) ?? null;
        let sweeps = 0;
        const close = (id: string) => {
          tasks.set(id, { ...tasks.get(id)!, status: "cancelled" });
          return lifecycle(
            fixture.root,
            readTask,
            { kind: "task-transition", taskId: id },
            {
              requestSweep: () => {
                sweeps += 1;
              },
            },
          );
        };
        try {
          const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd,
            otherCwd = (await checkoutTaskWorktree(fixture.root, otherId, bindingOf(otherId), noWorktreeSetup()))!.cwd,
            // A worktree no task is bound to (a schedule occurrence, a Squad worker) is not this rule's to reclaim.
            unbound = path.join(fixture.root, ".worktrees", "occ-unbound");
          mkdirSync(unbound);
          writeFileSync(path.join(cwd, "draft.txt"), "draft\n");
          assert.match(String((await close(taskId)).warnings?.[0]), /retained .*uncommitted changes/u);
          if (clean) rmSync(path.join(cwd, "draft.txt"));
          const later = await close(otherId);
          assert.equal(existsSync(otherCwd), false);
          assert.equal(existsSync(cwd), true, "the write turn touches only the task it names");
          assert.doesNotMatch(String((later as { summary?: string }).summary), new RegExp(taskId, "u"));
          assert.equal(later.warnings, undefined);
          assert.equal(sweeps, 2, "each close asks for one background pass");
          await sweepClosedWorktrees(sweepInput(fixture.root, readTask));
          assert.equal(existsSync(cwd), !clean);
          assert.equal(git(fixture.root, "branch", "--list", taskId).length > 0, !clean);
          assert.equal(existsSync(unbound), true);
        } finally {
          removeTempRepository(fixture.base);
        }
      });
  });

  test("a worktree kept for its work leaves the write queue alone until that work is gone", async (t) => {
    const fixture = repositoryFixture(t),
      tasks = new Map<string, TaskV2>([[taskId, boundTask("active")]]),
      readTask = (id: string) => tasks.get(id) ?? null;
    try {
      const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd;
      writeFileSync(path.join(cwd, "draft.txt"), "draft\n");
      tasks.set(taskId, { ...boundTask("active"), status: "cancelled" });
      let writeTurns = 0;
      const kept = new Set<string>(),
        sweep = () =>
          sweepClosedWorktrees(sweepInput(fixture.root, readTask), {
            kept,
            write: (work) => {
              writeTurns += 1;
              return work();
            },
          });
      assert.deepEqual(
        (await sweep()).map((row) => row.result.outcome),
        ["retained"],
      );
      assert.equal(writeTurns, 1, "the first pass judges the worktree in full");
      assert.deepEqual(await sweep(), []);
      assert.equal(writeTurns, 1, "a still-dirty worktree costs no further write turn");
      rmSync(path.join(cwd, "draft.txt"));
      assert.deepEqual(
        (await sweep()).map((row) => row.result.outcome),
        ["removed"],
      );
      assert.equal(existsSync(cwd), false);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a kept worktree that cannot be read is named and does not stop the others from being reclaimed", async (t) => {
    const fixture = repositoryFixture(t),
      otherId = "task_87654321",
      closed = (id: string): TaskV2 => ({ ...boundTask("active"), taskId: id, status: "cancelled" }),
      tasks = new Map<string, TaskV2>([[taskId, closed(taskId)]]),
      kept = new Set<string>(),
      sweep = () =>
        sweepClosedWorktrees(
          sweepInput(fixture.root, (id) => tasks.get(id) ?? null),
          { kept, write: (work) => work() },
        );
    try {
      const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd;
      writeFileSync(path.join(cwd, "draft.txt"), "draft\n");
      await sweep();
      assert.deepEqual([...kept], [cwd]);
      const otherCwd = (await checkoutTaskWorktree(fixture.root, otherId, bindingOf(otherId), noWorktreeSetup()))!.cwd;
      tasks.set(otherId, closed(otherId));
      writeFileSync(path.join(cwd, ".git"), "gitdir: /nonexistent\n");
      const rows = await sweep();
      assert.deepEqual(rows.map((row) => [row.taskId, row.result.outcome]).sort(), [
        [taskId, "retained"],
        [otherId, "removed"],
      ]);
      assert.match(String(rows.find((row) => row.taskId === taskId)!.detail), /retained .*check failed/u);
      assert.equal(existsSync(path.join(cwd, "draft.txt")), true);
      assert.equal(existsSync(otherCwd), false);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("a sweep requested while one runs is answered by exactly one more, never by two at once", async () => {
    const passes: (() => void)[] = [];
    let running = 0,
      most = 0,
      closed = false;
    const request = closedWorktreeSweeper(
        async () => {
          running += 1;
          most = Math.max(most, running);
          await new Promise<void>((resolve) => passes.push(resolve));
          running -= 1;
        },
        () => closed,
      ),
      turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    const first = request();
    assert.equal(passes.length, 1);
    await Promise.all([request(), request()]);
    assert.equal(passes.length, 1, "a request made meanwhile waits for the running pass");
    passes[0]!();
    await turn();
    assert.equal(passes.length, 2, "and is answered right after it");
    passes[1]!();
    await first;
    assert.equal(passes.length, 2, "with no further pass nobody asked for");
    const later = request();
    assert.equal(passes.length, 3, "a later close starts a sweep again");
    await request();
    closed = true;
    passes[2]!();
    await later;
    assert.equal(passes.length, 3, "a closed repository starts no further pass");
    assert.equal(most, 1);
  });

  test("a task reopened before its removal turn keeps its checkout", async (t) => {
    const fixture = repositoryFixture(t),
      tasks = new Map<string, TaskV2>([[taskId, { ...boundTask("active"), status: "cancelled" }]]),
      readTask = (id: string) => tasks.get(id) ?? null;
    try {
      const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd,
        rows = await sweepClosedWorktrees(sweepInput(fixture.root, readTask), {
          kept: new Set(),
          write: (work) => {
            tasks.set(taskId, boundTask("active"));
            return work();
          },
        });
      assert.deepEqual(rows, []);
      assert.equal(existsSync(cwd), true);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("the standalone reconciliation reclaims what a failed close left behind once it is clean", async (t) => {
    for (const clean of [true, false])
      await t.test(clean ? "cleaned: reclaimed with a note" : "still dirty: retained row only", async () => {
        const fixture = repositoryFixture(t),
          otherId = "task_87654321",
          openId = "task_55555555",
          tasks = new Map<string, TaskV2>([
            [taskId, boundTask("active")],
            [otherId, { ...boundTask("active"), taskId: otherId }],
            [openId, { ...boundTask("active"), taskId: openId }],
          ]),
          readTask = (id: string) => tasks.get(id) ?? null;
        try {
          const cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd,
            otherCwd = (await checkoutTaskWorktree(fixture.root, otherId, bindingOf(otherId), noWorktreeSetup()))!.cwd,
            openCwd = (await checkoutTaskWorktree(fixture.root, openId, bindingOf(openId), noWorktreeSetup()))!.cwd;
          writeFileSync(path.join(cwd, "draft.txt"), "draft\n");
          writeFileSync(path.join(otherCwd, "draft.txt"), "draft\n");
          // Both tasks close while dirty: the close-time reclaim fails once, both worktrees stay.
          for (const id of [taskId, otherId]) {
            tasks.set(id, { ...tasks.get(id)!, status: "cancelled" });
            await lifecycle(fixture.root, readTask, { kind: "task-transition", taskId: id }, {});
          }
          assert.equal(existsSync(cwd) && existsSync(otherCwd), true);
          // The daemon-start pass runs once the dirt is gone; the still-dirty task keeps its worktree.
          rmSync(path.join(otherCwd, "draft.txt"));
          if (clean) rmSync(path.join(cwd, "draft.txt"));
          const rows = await sweepClosedWorktrees({
              rootDir: fixture.root,
              readTask,
              readPresetSnapshot: repositoryDiff,
              readSetup: () => [],
            }),
            rowOf = (id: string) => rows.find((row) => row.taskId === id);
          assert.deepEqual(rows.map((row) => [row.taskId, row.result.outcome]).sort(), [
            [taskId, clean ? "removed" : "retained"],
            [otherId, "removed"],
          ]);
          if (clean) assert.equal(rowOf(taskId)!.detail, null, "a plain removal says nothing by itself");
          else assert.match(String(rowOf(taskId)!.detail), /retained .*uncommitted changes/u);
          assert.equal(existsSync(otherCwd), false, "the clean closed task's worktree is reclaimed");
          assert.equal(existsSync(cwd), !clean, "the dirty one is still kept");
          assert.equal(existsSync(openCwd), true, "an open task's worktree is not this pass's to touch");
          assert.equal(git(fixture.root, "branch", "--list", otherId).length, 0);
          assert.equal(git(fixture.root, "branch", "--list", openId).length > 0, true);
        } finally {
          removeTempRepository(fixture.base);
        }
      });
  });

  test("an applied write that leaves the task open does not touch its worktree", async (t) => {
    const fixture = repositoryFixture(t);
    try {
      const task = boundTask("active"),
        cwd = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!.cwd,
        receipt = applied();
      assert.equal(
        await lifecycle(fixture.root, () => task, { kind: "task-transition", taskId }, { write: () => receipt }),
        receipt,
      );
      assert.equal(existsSync(cwd), true);
    } finally {
      removeTempRepository(fixture.base);
    }
  });

  test("handoff checkout uses the accepted SHA even when the published branch advances", async (t) => {
    const fixture = repositoryFixture(t);
    t.after(() => removeTempRepository(fixture.base));
    const accepted = git(fixture.root, "rev-parse", "HEAD");
    git(fixture.root, "switch", "-qc", taskId);
    commit(fixture.root, "later.txt");
    git(fixture.root, "push", "-q", "origin", taskId);
    git(fixture.root, "switch", "-q", "main");
    git(fixture.root, "branch", "-D", taskId);
    const checkout = await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup(), accepted);
    assert.ok(checkout);
    assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), accepted);
    assert.equal(checkout.baseRef, accepted);
  });

  test("review checkout uses a detached frozen snapshot beside the worker worktree", async (t) => {
    const fixture = repositoryFixture(t);
    t.after(() => removeTempRepository(fixture.base));
    const worker = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!,
      frozen = git(worker.cwd, "rev-parse", "HEAD");
    writeFileSync(path.join(worker.cwd, "worker-change.txt"), "worker change\n");
    git(worker.cwd, "add", "worker-change.txt");
    git(worker.cwd, "commit", "-qm", "worker change");
    const workerHead = git(worker.cwd, "rev-parse", "HEAD");
    const review = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup(), undefined, undefined, {
      pinnedCommit: frozen,
    }))!;
    assert.notEqual(review.cwd, worker.cwd);
    assert.equal(git(review.cwd, "rev-parse", "HEAD"), frozen);
    assert.equal(git(review.cwd, "branch", "--show-current"), "");
    assert.equal(git(worker.cwd, "rev-parse", "HEAD"), workerHead);
    assert.equal(existsSync(path.join(review.cwd, "worker-change.txt")), false);
    assert.equal(await reclaimReviewWorktree(fixture.root, review.cwd), null);
    assert.equal(existsSync(review.cwd), false);
    assert.equal(existsSync(worker.cwd), true);
  });

  test("handoff checkout rejects dirty, mismatched, missing and non-SHA anchors without changing the tree", async (t) => {
    const fixture = repositoryFixture(t);
    t.after(() => removeTempRepository(fixture.base));
    const checkout = (await checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup()))!,
      accepted = git(checkout.cwd, "rev-parse", "HEAD");
    writeFileSync(path.join(checkout.cwd, "untracked.txt"), "keep me");
    await assert.rejects(checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup(), accepted), {
      code: "runtime_handoff_workspace_dirty",
    });
    assert.equal(readFileSync(path.join(checkout.cwd, "untracked.txt"), "utf8"), "keep me");
    git(checkout.cwd, "add", "untracked.txt");
    git(checkout.cwd, "commit", "-qm", "local work");
    const current = git(checkout.cwd, "rev-parse", "HEAD");
    await assert.rejects(checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup(), accepted), {
      code: "runtime_handoff_sha_mismatch",
    });
    for (const anchor of ["origin/main", "0".repeat(40)])
      await assert.rejects(checkoutTaskWorktree(fixture.root, taskId, binding, noWorktreeSetup(), anchor));
    assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), current);
  });

  function boundTask(status: TaskV2["status"]): TaskV2 {
    return {
      schema: "task/v2",
      taskId,
      title: "生命周期",
      taskClass: "standard",
      status,
      graph: {} as TaskV2["graph"],
      currentNode: "implementation",
      iteration: 0,
      createdBy: { principal: { personId: "person-1" }, executor: null },
      completionGateIds: [],
      presetSnapshotDigest: `sha256:${"0".repeat(64)}`,
      pinned: false,
      metadata: {
        idempotencyKey: null,
        parentTaskId: null,
        workKind: null,
        riskTier: null,
        urgency: null,
        verticalId: "coding",
        presetId: "standard-task",
        profileId: "default",
        moduleKey: null,
        slug: "lifecycle",
        surfaces: [],
        fromLegacyId: null,
      },
    };
  }

  function applied(): WriteReceiptDraft {
    return { outcome: "applied", opId: "op-worktree" };
  }

  function commit(cwd: string, file: string): void {
    writeFileSync(path.join(cwd, file), `${file}\n`);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", file);
  }

  function repositoryFixture(t: TestContext): { readonly base: string; readonly root: string } {
    const base = mkdtempSync(path.join(tmpdir(), "ha-task-worktree-")),
      remote = path.join(base, "remote.git"),
      root = path.join(base, "canonical");
    t.after(() => removeTempRepository(base));
    git(base, "init", "--bare", "-q", remote);
    cloneGoldenGitRepo(root, { variant: "basic" });
    writeFileSync(path.join(root, "README.md"), "base\n");
    writeFileSync(path.join(root, ".gitignore"), "node_modules/\n.worktrees\n");
    git(root, "add", "README.md", ".gitignore");
    git(root, "commit", "-qm", "base");
    git(root, "remote", "add", "origin", remote);
    git(root, "push", "-q", "-u", "origin", "main");
    return { base, root };
  }

  /** Adds a local submodule to the fixture's default branch and publishes that branch. */
  function addSubmodule(fixture: { readonly base: string; readonly root: string }): void {
    const source = path.join(fixture.base, "submodule-source");
    cloneGoldenGitRepo(source, { variant: "basic" });
    writeFileSync(path.join(source, "upstream.txt"), "upstream\n");
    git(source, "add", "upstream.txt");
    git(source, "commit", "-qm", "submodule base");
    // A local path is a file transport, which git gates behind protocol.file.allow.
    git(fixture.root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "modules/upstream");
    git(fixture.root, "commit", "-qm", "add submodule");
    git(fixture.root, "push", "-q", "origin", "main");
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }

  function snapshotTree(root: string): readonly (readonly [string, string | Buffer])[] {
    const entries: [string, string | Buffer][] = [];
    const visit = (directory: string, relative = ""): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const entryPath = path.join(directory, entry.name),
          entryRelative = path.join(relative, entry.name),
          metadata = lstatSync(entryPath);
        if (metadata.isSymbolicLink()) entries.push([entryRelative, `link:${readlinkSync(entryPath)}`]);
        else if (metadata.isDirectory()) visit(entryPath, entryRelative);
        else entries.push([entryRelative, readFileSync(entryPath)]);
      }
    };
    visit(root);
    return entries.sort(([left], [right]) => left.localeCompare(right));
  }

  test("an explicit stack checkout preserves its anchor and refuses an unrelated existing task branch", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-stack-checkout-"));
    t.after(() => removeTempRepository(rootDir));
    initRepo(rootDir);
    git(rootDir, "checkout", "-qb", "reviewed-stack");
    writeFileSync(path.join(rootDir, "stack.txt"), "reviewed stack\n");
    git(rootDir, "add", "stack.txt");
    git(rootDir, "commit", "-qm", "stack anchor");
    const anchor = git(rootDir, "rev-parse", "HEAD");
    git(rootDir, "checkout", "-q", "-");
    const checkout = await checkoutTaskWorktree(
      rootDir,
      "task-stack",
      bindingOf("task-stack"),
      noWorktreeSetup(),
      undefined,
      anchor,
    );
    assert.equal(checkout?.baseRef, anchor);
    assert.equal(git(checkout!.cwd, "rev-parse", "HEAD"), anchor);
    assert.equal(
      (await checkoutTaskWorktree(rootDir, "task-stack", bindingOf("task-stack"), noWorktreeSetup(), undefined, anchor))
        ?.baseRef,
      null,
    );
    git(rootDir, "branch", "task-unrelated");
    await assert.rejects(
      checkoutTaskWorktree(
        rootDir,
        "task-unrelated",
        bindingOf("task-unrelated"),
        noWorktreeSetup(),
        undefined,
        anchor,
      ),
    );
    assert.equal(
      git(path.join(rootDir, ".worktrees/task-unrelated"), "rev-parse", "HEAD"),
      git(rootDir, "rev-parse", "HEAD"),
    );
  });

  test("concurrent review worktree reclaim and pinned checkout serialize without commit mismatch", async (t) => {
    const fixture = repositoryFixture(t);
    git(fixture.root, "checkout", "-qb", "task-review-race");
    commit(fixture.root, "delivery.txt");
    const frozenCommit = git(fixture.root, "rev-parse", "HEAD");
    git(fixture.root, "checkout", "-q", "main");
    const reviewBinding = bindingOf("task-review-race");

    const initial = await checkoutTaskWorktree(
      fixture.root,
      "task-review-race",
      reviewBinding,
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: frozenCommit },
    );
    assert.ok(initial);
    assert.equal(git(initial.cwd, "rev-parse", "HEAD"), frozenCommit);

    const [reclaimError, nextCheckout] = await Promise.all([
      reclaimReviewWorktree(fixture.root, initial.cwd),
      checkoutTaskWorktree(fixture.root, "task-review-race", reviewBinding, noWorktreeSetup(), undefined, undefined, {
        pinnedCommit: frozenCommit,
      }),
    ]);
    assert.equal(reclaimError, null);
    assert.ok(nextCheckout);
    assert.equal(existsSync(nextCheckout.cwd), true);
    assert.equal(git(nextCheckout.cwd, "rev-parse", "HEAD"), frozenCommit);

    // Removing the linked .git file must not let verifyReviewCheckout silently accept parent main HEAD.
    const mainHead = git(fixture.root, "rev-parse", "HEAD"),
      orphanedDir = path.join(fixture.root, ".worktrees", ".review", "task-review-race", mainHead);
    mkdirSync(orphanedDir, { recursive: true });
    await assert.rejects(verifyReviewCheckout(orphanedDir, mainHead), { code: "review_checkout_commit_mismatch" });
  });

  test("pinned review checkout self-heals non-git, dirty, and wrong-head directories while leaving task worktree intact", async (t) => {
    const fixture = repositoryFixture(t);
    git(fixture.root, "checkout", "-qb", "task-self-heal");
    commit(fixture.root, "commit-a.txt");
    const commitA = git(fixture.root, "rev-parse", "HEAD");
    commit(fixture.root, "commit-b.txt");
    const commitB = git(fixture.root, "rev-parse", "HEAD");
    git(fixture.root, "checkout", "-q", "main");

    const workerBinding = bindingOf("task-self-heal");
    const workerCheckout = await checkoutTaskWorktree(fixture.root, "task-self-heal", workerBinding, noWorktreeSetup());
    assert.ok(workerCheckout);
    writeFileSync(path.join(workerCheckout.cwd, "worker-local.txt"), "keep-me\n", "utf8");

    const reviewBinding = bindingOf("task-self-heal");
    const expectedReviewCwd = path.join(fixture.root, ".worktrees", ".review", "task-self-heal", commitB);

    // Case 1: stale non-git directory (left over after partial removal or handle lock).
    mkdirSync(expectedReviewCwd, { recursive: true });
    writeFileSync(path.join(expectedReviewCwd, "stale-non-git.txt"), "stale", "utf8");
    assert.notEqual(await pinnedReviewWorktreeDefect(fixture.root, expectedReviewCwd, commitB), null);

    const recoveredFromNonGit = await checkoutTaskWorktree(
      fixture.root,
      "task-self-heal",
      reviewBinding,
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: commitB },
    );
    assert.ok(recoveredFromNonGit);
    assert.equal(recoveredFromNonGit.cwd, expectedReviewCwd);
    assert.equal(git(recoveredFromNonGit.cwd, "rev-parse", "HEAD"), commitB);
    assert.equal(existsSync(path.join(recoveredFromNonGit.cwd, "stale-non-git.txt")), false);
    assert.equal(await pinnedReviewWorktreeDefect(fixture.root, recoveredFromNonGit.cwd, commitB), null);

    // Case 2: dirty linked review worktree is rebuilt cleanly.
    writeFileSync(path.join(recoveredFromNonGit.cwd, "dirty-leak.txt"), "dirty\n", "utf8");
    assert.notEqual(await pinnedReviewWorktreeDefect(fixture.root, recoveredFromNonGit.cwd, commitB), null);
    const recoveredFromDirty = await checkoutTaskWorktree(
      fixture.root,
      "task-self-heal",
      reviewBinding,
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: commitB },
    );
    assert.ok(recoveredFromDirty);
    assert.equal(existsSync(path.join(recoveredFromDirty.cwd, "dirty-leak.txt")), false);
    assert.equal(git(recoveredFromDirty.cwd, "rev-parse", "HEAD"), commitB);

    // Case 3: linked review worktree checked out at a wrong commit is rebuilt to pinnedCommit.
    git(recoveredFromDirty.cwd, "checkout", "-q", "--detach", commitA);
    assert.notEqual(await pinnedReviewWorktreeDefect(fixture.root, recoveredFromDirty.cwd, commitB), null);
    const recoveredFromWrongHead = await checkoutTaskWorktree(
      fixture.root,
      "task-self-heal",
      reviewBinding,
      noWorktreeSetup(),
      undefined,
      undefined,
      { pinnedCommit: commitB },
    );
    assert.ok(recoveredFromWrongHead);
    assert.equal(git(recoveredFromWrongHead.cwd, "rev-parse", "HEAD"), commitB);
    assert.equal(await pinnedReviewWorktreeDefect(fixture.root, recoveredFromWrongHead.cwd, commitB), null);

    // Worker's primary worktree was never modified or removed.
    assert.equal(existsSync(path.join(workerCheckout.cwd, "worker-local.txt")), true);
  });

  test("review worktree containment and non-git reclaim stay strictly inside .worktrees/.review/<task-id>/<sha>", async (t) => {
    const fixture = repositoryFixture(t);
    git(fixture.root, "checkout", "-qb", "task-containment");
    commit(fixture.root, "contained.txt");
    const commitSha = git(fixture.root, "rev-parse", "HEAD");
    git(fixture.root, "checkout", "-q", "main");

    const workerCheckout = await checkoutTaskWorktree(
      fixture.root,
      "task-containment",
      bindingOf("task-containment"),
      noWorktreeSetup(),
    );
    assert.ok(workerCheckout);

    const reviewRoot = path.join(fixture.root, ".worktrees", ".review"),
      taskBucket = path.join(reviewRoot, "task-containment"),
      leafDir = path.join(taskBucket, commitSha);
    mkdirSync(leafDir, { recursive: true });
    writeFileSync(path.join(leafDir, "orphan.txt"), "orphan\n", "utf8");

    assert.equal(resolveManagedReviewWorktreePath(fixture.root, reviewRoot), null);
    assert.equal(resolveManagedReviewWorktreePath(fixture.root, taskBucket), null);
    assert.equal(resolveManagedReviewWorktreePath(fixture.root, workerCheckout.cwd), null);
    assert.equal(resolveManagedReviewWorktreePath(fixture.root, path.join(leafDir, "..", "..")), null);
    assert.equal(resolveManagedReviewWorktreePath(fixture.root, leafDir), leafDir);

    assert.equal(await reclaimReviewWorktree(fixture.root, workerCheckout.cwd), null);
    assert.equal(existsSync(workerCheckout.cwd), true);

    assert.equal(await reclaimReviewWorktree(fixture.root, leafDir), null);
    assert.equal(existsSync(leafDir), false);
    assert.equal(existsSync(workerCheckout.cwd), true);
  });

  describe("task-worktree-dispatch", () => {
    // Issue #4431: a task-bound dispatch must be refused when its required worktree cannot be cut from a Git repository,
    // even when an earlier explicit start already recorded an execution. A start may answer "no workspace here" without
    // blocking its lifecycle write, but that answer never authorizes a provider launch.

    const taskId = "task_12345678",
      binding: TaskWorktreeBindingV1 = { branch: taskId, path: `.worktrees/${taskId}` },
      repositoryDiff = () => ({ profile: { outputShape: "repository-diff" } });

    test("a task-bound dispatch refuses an unborn repository before launch instead of running at its root", async (t) => {
      const { root } = unbornRepository(t),
        task = boundTask("active"),
        before = readdirSync(root).sort();
      await assert.rejects(
        prepareDispatchWorktree({ rootDir: root }, { taskId, prompt: "implement the task" }, () => binding),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, "worktree_base_unavailable");
          assert.equal((error as Error & { reason?: string }).reason, "unborn");
          assert.match(error.message, new RegExp(`Task ${taskId}'s worktree \\.worktrees/${taskId}`, "u"));
          assert.match(error.message, /no resolvable default base commit/u);
          return true;
        },
      );
      // The refused dispatch creates no checkout and changes nothing at the repository root.
      assert.equal(existsSync(path.join(root, binding.path)), false);
      assert.deepEqual(readdirSync(root).sort(), before);
      // The task readback names the binding but must never report it as materialized: the state is the declared
      // "bound", not a claim that the missing directory exists.
      assert.deepEqual(taskWorkspaceView(root, task, "tasks/x", repositoryDiff, null), {
        kind: "worktree",
        ...binding,
        state: "bound",
      });
    });

    test("after the first commit the same dispatch materializes the binding and never uses the repository root", async (t) => {
      const { root } = unbornRepository(t);
      git(root, "commit", "--allow-empty", "-qm", "first");
      const checkout = await prepareDispatchWorktree({ rootDir: root }, { taskId }, () => binding);
      assert.ok(checkout, "a repository with a default-branch commit must give a checkout");
      assert.notEqual(checkout.cwd, root);
      assert.equal(checkout.cwd, path.join(root, binding.path));
      assert.equal(checkout.branch, taskId);
      assert.equal(checkout.baseRef, "main");
      assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), git(root, "rev-parse", "main"));
      assert.equal(
        taskWorkspaceView(root, boundTask("active"), "tasks/x", repositoryDiff, null)?.state,
        "materialized",
      );
    });

    test("a task-bound runtime dispatch refuses a committed detached repository with no default base", async (t) => {
      const { root } = detachedRepository(t);
      assert.equal(repositoryBaseRef(root), null);
      await assert.rejects(
        prepareDispatchWorktree({ rootDir: root }, { taskId }, () => binding),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, "worktree_base_unavailable");
          assert.equal((error as Error & { reason?: string }).reason, "detached");
          assert.match(error.message, /no resolvable default base commit/u);
          return true;
        },
      );
      assert.equal(existsSync(path.join(root, binding.path)), false);
    });

    test("a Git-less edge keeps the no-workspace answer instead of a missing-base failure", async (t) => {
      // dec_BBA713052997C3EF5F5D3DD952 CH3: an edge without Git records no workspace rather than failing.
      const root = mkdtempSync(path.join(tmpdir(), "ha-task-worktree-dispatch-gitless-"));
      t.after(() => removeTempRepository(root));
      assert.equal(await prepareDispatchWorktree({ rootDir: root }, { taskId }, () => binding), null);
    });

    test("a dispatch after an explicit start still refuses an unborn repository before launch", async (t) => {
      const { root } = unbornRepository(t),
        annotate = await prepareTaskStartWorktree(
          {
            rootDir: root,
            readTask: () => boundTask("planned"),
            readPresetSnapshot: repositoryDiff,
            readWorktree: noWorktreeSetup,
          },
          { kind: "task-start", taskId },
          "local",
        );
      assert.ok(annotate, "a task-bound start must still produce its receipt annotation");
      const started = annotate({ outcome: "applied", opId: "op-start" });
      assert.match(String((started as { summary?: unknown }).summary), /reason: unborn/u);
      // The start recorded no workspace. That answer must not authorize a provider launch later: the dispatch
      // still refuses rather than letting resolveDispatchCwd fall back to the repository root.
      await assert.rejects(
        prepareDispatchWorktree({ rootDir: root }, { taskId }, () => binding),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, "worktree_base_unavailable");
          assert.equal((error as Error & { reason?: string }).reason, "unborn");
          return true;
        },
      );
      assert.equal(existsSync(path.join(root, binding.path)), false);
    });

    function unbornRepository(t: TestContext): { readonly base: string; readonly root: string } {
      const base = mkdtempSync(path.join(tmpdir(), "ha-task-worktree-dispatch-unborn-")),
        root = path.join(base, "canonical");
      t.after(() => removeTempRepository(base));
      mkdirSync(root);
      git(base, "init", "-q", "-b", "main", root);
      git(root, "config", "user.name", "Worktree Dispatch Test");
      git(root, "config", "user.email", "worktree-dispatch@example.invalid");
      return { base, root };
    }

    function detachedRepository(t: TestContext): { readonly base: string; readonly root: string } {
      const fixture = unbornRepository(t);
      git(fixture.root, "commit", "--allow-empty", "-qm", "first");
      git(fixture.root, "checkout", "--quiet", "--detach");
      return fixture;
    }

    /** The task whose binding the dispatcher resolves: a repository-diff standard task, still open. */
    function boundTask(status: TaskV2["status"]): TaskV2 {
      return {
        schema: "task/v2",
        taskId,
        title: "dispatch worktree",
        taskClass: "standard",
        status,
        graph: {} as TaskV2["graph"],
        currentNode: "implementation",
        iteration: 0,
        createdBy: { principal: { personId: "person-1" }, executor: null },
        completionGateIds: [],
        presetSnapshotDigest: `sha256:${"0".repeat(64)}`,
        pinned: false,
        metadata: {
          idempotencyKey: null,
          parentTaskId: null,
          workKind: null,
          riskTier: null,
          urgency: null,
          verticalId: "coding",
          presetId: "standard-task",
          profileId: "default",
          moduleKey: null,
          slug: "dispatch-worktree",
          surfaces: [],
          fromLegacyId: null,
        },
      };
    }

    function git(cwd: string, ...args: string[]): string {
      return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    }
  });

  describe("task-worktree-legacy-rename", () => {
    const repositoryDiff = () => ({ profile: { outputShape: "repository-diff" } });

    test("migrate renames an old-name worktree and its branch to the task id, and the task starts there", async (t) => {
      const fixture = repositoryFixture(t);
      try {
        const task = legacyTask("task_0a1b2c3d4e5f60718293a4b5c6"),
          legacy = path.join(fixture.root, ".worktrees", "renamed-0a1b2c3d");
        git(fixture.root, "worktree", "add", "-q", "-b", "codex/renamed-0a1b2c3d", legacy, "main");
        commit(legacy, "work.txt");
        const head = git(legacy, "rev-parse", "HEAD");

        assert.deepEqual(renameLegacyTaskWorktrees(fixture.root, [task], repositoryDiff, false, []), [
          { taskId: task.taskId, status: "worktree-rename", from: legacy },
        ]);
        assert.equal(existsSync(legacy), true, "a dry run moves nothing");

        assert.deepEqual(renameLegacyTaskWorktrees(fixture.root, [task], repositoryDiff, true, []), [
          { taskId: task.taskId, status: "worktree-renamed", from: legacy },
        ]);
        const renamed = path.join(fixture.root, ".worktrees", task.taskId);
        assert.equal(existsSync(legacy), false);
        assert.equal(git(renamed, "branch", "--show-current"), task.taskId);
        assert.equal(git(renamed, "rev-parse", "HEAD"), head);
        assert.equal(git(fixture.root, "branch", "--list", "codex/renamed-0a1b2c3d"), "");
        // The next start finds the renamed checkout in place.
        const checkout = await checkoutTaskWorktree(
          fixture.root,
          task.taskId,
          { branch: task.taskId, path: `.worktrees/${task.taskId}` },
          noWorktreeSetup(),
        );
        assert.deepEqual(checkout, { cwd: renamed, branch: task.taskId, baseRef: null, setup: { ok: true, ran: [] } });
        // Nothing is left to rename.
        assert.deepEqual(renameLegacyTaskWorktrees(fixture.root, [task], repositoryDiff, true, []), []);
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    test("migrate leaves an old-name worktree with uncommitted work or a live worker in place and says why", (t) => {
      const fixture = repositoryFixture(t);
      try {
        const dirty = legacyTask("task_1111111122222222333333334a", "dirty"),
          busy = legacyTask("task_5555555566666666777777778b", "busy"),
          dirtyTree = path.join(fixture.root, ".worktrees", "dirty-11111111"),
          busyTree = path.join(fixture.root, ".worktrees", "busy-55555555");
        git(fixture.root, "worktree", "add", "-q", "-b", "codex/dirty-11111111", dirtyTree, "main");
        writeFileSync(path.join(dirtyTree, "draft.txt"), "draft\n");
        git(fixture.root, "worktree", "add", "-q", "-b", "codex/busy-55555555", busyTree, "main");
        const lifecycle = liveDispatch(busyTree);

        assert.deepEqual(renameLegacyTaskWorktrees(fixture.root, [dirty, busy], repositoryDiff, true, lifecycle), [
          { taskId: dirty.taskId, status: "manual", reason: "worktree_uncommitted_changes", worktree: dirtyTree },
          { taskId: busy.taskId, status: "manual", reason: "worktree_in_use_by_live_dispatch", worktree: busyTree },
        ]);
        assert.equal(existsSync(dirtyTree), true);
        assert.equal(existsSync(busyTree), true);
        assert.equal(git(busyTree, "branch", "--show-current"), "codex/busy-55555555");
      } finally {
        removeTempRepository(fixture.base);
      }
    });

    /** Ownership is canonical; no local process or stream is required. */
    function liveDispatch(cwd: string) {
      const event = lifecycleEvent("R", "runtime-legacy", { source: "local", instanceId: "worker" });
      const read = dispatchLifecycleReadOf(() => [{ ...event, payload: { ...event.payload, cwd } } as never]);
      const page = read({ by: "active", limit: 100 });
      assert.equal(page.status, "ready");
      return page.status === "ready" ? page.rows : [];
    }

    function legacyTask(taskId: string, slug = "renamed"): TaskV2 {
      return {
        schema: "task/v2",
        taskId,
        title: "旧名迁移",
        taskClass: "standard",
        status: "active",
        graph: {} as TaskV2["graph"],
        currentNode: "implementation",
        iteration: 0,
        createdBy: { principal: { personId: "person-1" }, executor: null },
        completionGateIds: [],
        presetSnapshotDigest: `sha256:${"0".repeat(64)}`,
        pinned: false,
        metadata: {
          idempotencyKey: null,
          parentTaskId: null,
          workKind: null,
          riskTier: null,
          urgency: null,
          verticalId: "coding",
          presetId: "standard-task",
          profileId: "default",
          moduleKey: null,
          slug,
          surfaces: [],
          fromLegacyId: null,
        },
      };
    }

    function commit(cwd: string, file: string): void {
      writeFileSync(path.join(cwd, file), `${file}\n`);
      git(cwd, "add", file);
      git(cwd, "commit", "-qm", file);
    }

    function repositoryFixture(t: TestContext): { readonly base: string; readonly root: string } {
      const base = mkdtempSync(path.join(tmpdir(), "ha-legacy-worktree-")),
        root = path.join(base, "canonical");
      t.after(() => removeTempRepository(base));
      cloneGoldenGitRepo(root, { variant: "basic" });
      writeFileSync(path.join(root, ".gitignore"), ".worktrees\n.harness\n");
      git(root, "add", ".gitignore");
      git(root, "commit", "-qm", "base");
      return { base, root };
    }

    function git(cwd: string, ...args: string[]): string {
      return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    }
  });
});

describe("task-worktree-concurrency.integration.test.ts", () => {
  const holder = withPolicyGroup(
    { actor: { principal: { personId: "owner" }, executor: { kind: "agent", id: "worker" } }, source: "local" },
    "admin",
  );
  const center = withPolicyGroup(
    { actor: { principal: { personId: "owner" }, executor: null }, source: "local" },
    "admin",
  );
  const original = "# Ruling\n\nInitial evidence.\n",
    supplemented = `${original}\n## Additional negative control\n\nCenter evidence added after projection.\n`,
    workerEdit = `${original}\nWorker evidence.\n`;

  const concurrencyRepoId = workspaceId("task-doc-concurrency");

  // Reconstructs the 1772f79 lost-update ordering without touching the incident's task package.
  describe("task-worktree-concurrency", { concurrency: 3 }, () => {
    for (const shape of ["current", "legacy-copy", "legacy-hardlink"] as const) {
      for (const kind of ["task-submit", "doc-submit"] as const) {
        for (const workerChanged of [false, true]) {
          for (const observer of workerChanged && shape !== "current"
            ? ["none", "before-edit", "after-edit"]
            : ["none"]) {
            test(`${shape} ${kind} observer=${observer}: center update ${workerChanged ? "conflicts with a worker edit" : "survives an untouched worker copy"}`, async () => {
              const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-doc-concurrency-")),
                ledger = path.join(rootDir, "harness"),
                taskId = "task-doc-concurrency",
                executionId = "execution-doc-concurrency";
              await cloneGoldenBootstrappedRepo(rootDir, concurrencyRepoId, {
                baseVariant: "basic",
                gitSetupKey: "task-doc-concurrency-subrepo",
                beforeSettle: (tplDir) => {
                  writeFileSync(path.join(tplDir, ".gitignore"), "harness/\n.harness/\n.worktrees/\n");
                  git(tplDir, "add", ".gitignore");
                  git(tplDir, "commit", "-qm", "test: fixture exclusions");
                  const tplLedger = path.join(tplDir, "harness");
                  mkdirSync(tplLedger, { recursive: true });
                  initRepo(tplLedger);
                },
              });
              const cell = await openFencedRepoCell({
                repoId: concurrencyRepoId,
                rootDir: canonicalRoot(rootDir),
                ownerId: "task-doc-concurrency",
              });
              try {
                const created = await cell.run(
                  { kind: "task-create", taskId, title: "Concurrent task documents" },
                  holder,
                );
                assert.equal(created.outcome, "applied", JSON.stringify(created));
                await waitForFixturePublication(cell, created.opId, holder);
                const packagePath = String((created as { packagePath?: string }).packagePath),
                  rulingPath = `${packagePath}/artifacts/ruling.md`,
                  reportPath = `${packagePath}/artifacts/report.md`,
                  canonicalRuling = path.join(ledger, rulingPath);
                const sync = async (paths: string[], actor = holder) => {
                  const receipt = await cell.run({ kind: "doc-submit", paths }, actor);
                  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
                  await waitForFixturePublication(cell, receipt.opId, holder);
                  return receipt;
                };
                await realizeTaskPlanFixture(rootDir, packagePath, (p) => sync([p]), "Concurrent task documents");
                mkdirSync(path.dirname(canonicalRuling), { recursive: true });
                writeFileSync(canonicalRuling, original);
                writeFileSync(path.join(ledger, reportPath), "# Original worker report\n");
                writeFileSync(
                  path.join(ledger, packagePath, "closeout.md"),
                  "## Summary\nConcurrent documents preserved.\n## Verification\nIntegration assertions.\n" +
                    "## Residual Risk\nNone in fixture.\n## Same Mechanism Elsewhere\nVersioned writes.\n",
                );
                await sync([rulingPath, reportPath, `${packagePath}/closeout.md`]);
                const started = await cell.run({ kind: "task-start", taskId, executionId }, holder);
                assert.equal(started.outcome, "applied", JSON.stringify(started));
                await waitForFixturePublication(cell, started.opId, holder);
                const workerRoot = path.join(rootDir, ".worktrees", taskId),
                  workerRuling = path.join(workerRoot, "harness", rulingPath),
                  newPath = `${packagePath}/artifacts/worker-created.md`;
                const workerReport = path.join(workerRoot, "harness", reportPath);
                // Legacy continuation is justified by this task execution, not the pre-start author's identity.
                writeFileSync(workerReport, "# Execution accepted worker report\n");
                const accepted = await cell.run({ kind: "doc-submit", taskId }, holder);
                assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
                await waitForFixturePublication(cell, accepted.opId, holder);
                if (shape !== "current") {
                  // The pre-fix materializer recorded only the v1 mirror marker; no ledger-base or SHA.
                  if (shape === "legacy-hardlink") {
                    for (const logical of [rulingPath, reportPath]) {
                      const worker = path.join(workerRoot, "harness", logical);
                      unlinkSync(worker);
                      linkSync(path.join(ledger, logical), worker);
                    }
                  }
                }
                // Center editors replace atomically, breaking the original hard link on the buggy version.
                writeFileSync(`${canonicalRuling}.tmp`, supplemented);
                renameSync(`${canonicalRuling}.tmp`, canonicalRuling);
                await sync([rulingPath], center);
                if (shape !== "current") {
                  removeTempRepository(taskWorktreeDocumentBase(workerRoot, ""));
                  writeFileSync(workerReport, "# Updated worker report\n");
                }
                assert.equal(readFileSync(workerRuling, "utf8"), original);
                if (observer === "before-edit") {
                  await cell.run({ kind: "doc-status", taskId }, center);
                }
                if (workerChanged) {
                  writeFileSync(`${workerRuling}.tmp`, workerEdit);
                  renameSync(`${workerRuling}.tmp`, workerRuling);
                  // Deliberately older than the center: version checks cannot depend on wall-clock ordering.
                  utimesSync(workerRuling, 1, 1);
                }
                if (observer === "after-edit") {
                  // W has no accepted historical match. An owner read must not install center C as its base.
                  await cell.run({ kind: "doc-status", taskId }, center);
                  // The worker continues editing after the observer read, then submits the same file.
                  writeFileSync(workerRuling, workerEdit + "Continued after owner status.\n");
                }
                writeFileSync(path.join(workerRoot, "harness", newPath), "# Worker output\n");
                const receipt = await cell.run(
                  kind === "task-submit" ? { kind, taskId, executionId } : { kind, taskId },
                  holder,
                );
                if (workerChanged) {
                  assert.equal(receipt.code, "base_blob_changed", JSON.stringify(receipt));
                  assert.equal(existsSync(path.join(ledger, newPath)), false, "the conflicted batch writes nothing");
                  assert.equal(
                    readFileSync(workerRuling, "utf8"),
                    observer === "after-edit" ? workerEdit + "Continued after owner status.\n" : workerEdit,
                    "worker bytes remain available for resolution",
                  );
                } else {
                  assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
                  await waitForFixturePublication(cell, receipt.opId, holder);
                  assert.equal(existsSync(path.join(ledger, newPath)), true);
                  if (shape !== "current")
                    assert.equal(readFileSync(path.join(ledger, reportPath), "utf8"), "# Updated worker report\n");
                }
                assert.equal(readFileSync(canonicalRuling, "utf8"), supplemented);
              } finally {
                await cell.close();
                removeTempRepository(rootDir);
              }
            });
          }
        }
      }
    }
  });
});
