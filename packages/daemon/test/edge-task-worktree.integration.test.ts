// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { describe, type TestContext } from "node:test";
import { sha256Bytes, type TaskWorktreeBindingV1 } from "@harness-anything/kernel";
import { writeDaemonRegistryRepo } from "@harness-anything/kernel/daemon-registry";
import {
  activateEmptyCanonicalGeneration,
  makeTaskProjection,
  openSqliteEventStore,
  sqliteLedgerPath,
  startBaseBackup,
} from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { appendRuntimeWorkerRecord } from "../src/daemon-host/dispatch-stream.ts";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { reclaimEdgeTaskWorktrees } from "../src/daemon-host/fleet-edge-worktree-reclaim.ts";
import { listenFleetTls } from "../src/daemon-host/fleet/center.ts";
import { createIdentitySession } from "../src/daemon-host/identity-session.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { currentWorktreeHead } from "../src/daemon-host/runtime-continuation-context.ts";
import type { RuntimeSpawnerInput } from "../src/daemon-host/runtime-spawn-types.ts";
import { makeRuntimeSpawner } from "../src/daemon-host/runtime-spawner.ts";
import { pushWorkerBranch } from "../src/daemon-host/runtime-worker-push.ts";
import { addManagedWorktree } from "../src/daemon-host/schedule-occurrence-workspace.ts";
import { checkoutTaskWorktree } from "../src/daemon-host/task-worktree.ts";
import { noWorktreeSetup } from "../src/daemon-host/worktree-setup.ts";
import { installReplicaGeneration, readReplicaGeneration } from "../src/fleet-sync/fleet/replica-generation.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import {
  dispatchLifecycleReadOf,
  emptyDispatchLifecycleRead,
  lifecycleEvent,
} from "./dispatch-lifecycle-read.fixtures.ts";
import { createEdgeReplicaReadEntriesScaleCases } from "./edge-task-worktree-replica-scale.cases.ts";
import { definition, installation } from "./fixtures/runtime-ingress.ts";
import { signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  registerBootstrappedDaemonRepo as registerDaemonRepo,
} from "./repo-settings.fixture.ts";

// --- Original host: edge-task-worktree.integration.test.ts ---
describe("edge-task-worktree", () => {
  // dec_57370FF2021DADF04E3B21724D: an edge node holds no ledger, so the center delivers the task's worktree binding
  // (CH1), the edge dispatch works in that worktree (CH2), and a node that takes a task over continues the branch the
  // previous node pushed (CH3). Two clones of one bare remote stand for two nodes; each holds its mirrored ledger.

  const taskId = "task_e0000000000000000000beef",
    binding: TaskWorktreeBindingV1 = { branch: taskId, path: `.worktrees/${taskId}` },
    packagePath = path.join("harness", "tasks", `${taskId}-edge`),
    edgeBinding = {
      actor: { principal: { personId: "fleet-edge" }, executor: null },
      source: { kind: "node" as const, nodeId: "node-a" },
    };

  test("an edge dispatch without a cwd launches in the worktree the center's binding names", async (t) => {
    const fixture = nodesFixture(t),
      edge = edgeSpawner(fixture.nodeA, binding);
    await assert.rejects(
      edge.spawn({ taskId, runtimeInstanceId: "edge-instance", dispatchKey: "edge-worker" }),
      launched,
    );
    const cwd = path.join(fixture.nodeA, binding.path);
    assert.deepEqual(edge.launchedIn, [cwd]);
    assert.equal(git(cwd, "branch", "--show-current"), taskId);
    assert.equal(git(cwd, "rev-parse", "HEAD"), git(fixture.nodeA, "rev-parse", "origin/main"));
    assert.ok(edge.prompts[0]!.includes(`Worker repository root: ${cwd}\n`));
    assert.ok(edge.prompts[0]!.includes(`Worktree ${cwd} is checked out on ${taskId} from origin/main.`));
    // The mission names the mirrored task package under the worker's own root, where the worker can read it.
    const reached = path.join(cwd, packagePath);
    assert.ok(edge.prompts[0]!.includes(`Task package root: ${reached}\n`));
    assert.ok(edge.prompts[0]!.includes(`Your task package is ${reached}.`));
    assert.equal(edge.prompts[0]!.includes(path.join(fixture.nodeA, packagePath)), false);
    assert.equal(readFileSync(path.join(reached, "task_plan.md"), "utf8"), "# Plan\n");
    assert.equal(git(cwd, "status", "--porcelain"), "", "the linked ledger is ignored, not untracked");

    // Two tasks on one node each get their own checkout; the second leaves the first where it is.
    const otherId = "task_e0000000000000000000cafe",
      other = edgeSpawner(fixture.nodeA, { branch: otherId, path: `.worktrees/${otherId}` });
    await assert.rejects(
      other.spawn({ taskId: otherId, runtimeInstanceId: "edge-instance", dispatchKey: "edge-other" }),
      launched,
    );
    assert.deepEqual(other.launchedIn, [path.join(fixture.nodeA, ".worktrees", otherId)]);
    assert.equal(git(cwd, "branch", "--show-current"), taskId);
  });

  test("edge dispatch cwd follows its worktree or artifact package, including the reviewer seat", async (t) => {
    const fixture = nodesFixture(t),
      reviewCommit = git(fixture.nodeA, "rev-parse", "origin/main"),
      reviewer = edgeSpawner(fixture.nodeA, binding, reviewCommit);
    await assert.rejects(
      reviewer.spawn({
        taskId,
        runtimeInstanceId: "edge-instance",
        dispatchKey: "edge-reviewer",
        role: "reviewer",
        executionId: "execution-a",
      }),
      launched,
      "a reviewer",
    );
    const reviewCwd = path.join(fixture.nodeA, ".worktrees", ".review", taskId, reviewCommit);
    assert.deepEqual(reviewer.launchedIn, [reviewCwd], "a reviewer");
    assert.equal(git(reviewCwd, "rev-parse", "HEAD"), reviewCommit, "the reviewer checkout is the center's frozen cut");
    assert.equal(git(reviewCwd, "branch", "--show-current"), "");
    assert.ok(reviewer.prompts[0]!.includes(`Task package root: ${path.join(reviewCwd, packagePath)}\n`));
    assert.deepEqual(readdirSync(path.join(fixture.nodeA, ".worktrees")).sort(), [".review"]);

    const cases: readonly {
      readonly name: string;
      readonly payload: JsonObject;
      readonly worktree?: TaskWorktreeBindingV1 | null;
    }[] = [
      { name: "a requested cwd", payload: { cwd: { scope: "repo-root" } } },
      { name: "a task the center binds no worktree to", payload: {}, worktree: null },
    ];
    for (const [index, scenario] of cases.entries()) {
      const edge = edgeSpawner(fixture.nodeA, scenario.worktree === undefined ? binding : scenario.worktree);
      await assert.rejects(
        edge.spawn({
          taskId,
          runtimeInstanceId: "edge-instance",
          dispatchKey: `edge-root-${index}`,
          ...scenario.payload,
        }),
        launched,
        scenario.name,
      );
      assert.deepEqual(
        edge.launchedIn,
        [scenario.worktree === null ? path.join(fixture.nodeA, packagePath) : fixture.nodeA],
        scenario.name,
      );
      assert.ok(edge.prompts[0]!.includes(`Task package root: ${path.join(fixture.nodeA, packagePath)}\n`));
      assert.deepEqual(readdirSync(path.join(fixture.nodeA, ".worktrees")).sort(), [".review"], scenario.name);
    }
    // A dry-run preview assembles the prompt and checks nothing else out.
    const preview = edgeSpawner(fixture.nodeA, binding),
      previewed = await preview.spawn({
        taskId,
        runtimeInstanceId: "edge-instance",
        dispatchKey: "edge-preview",
        dryRun: true,
      });
    assert.equal(previewed.schema, "agent-dispatch-preview/v1");
    assert.deepEqual(readdirSync(path.join(fixture.nodeA, ".worktrees")).sort(), [".review"]);
  });

  test("a Git-less edge has no worktree to give and works in its workspace root", async (t) => {
    const gitless = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-edge-worktree-gitless-")));
    t.after(() => removeTempRepository(gitless));
    const edge = edgeSpawner(gitless, binding);
    await assert.rejects(
      edge.spawn({ taskId, runtimeInstanceId: "edge-instance", dispatchKey: "edge-gitless" }),
      launched,
    );
    assert.deepEqual(edge.launchedIn, [gitless]);
    assert.equal(existsSync(path.join(gitless, ".worktrees")), false);
  });

  test("a node that takes a task over continues from the branch the previous node pushed", async (t) => {
    const fixture = nodesFixture(t),
      first = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!;
    assert.equal(first.baseRef, "origin/main");
    const delivered = commit(first.cwd, "node-a.txt");
    assert.deepEqual(await pushWorkerBranch({ cwd: first.cwd, canonicalRoot: fixture.nodeA, taskId }), {
      attempted: true,
      ok: true,
      branch: taskId,
      head: delivered,
      pushedCommit: delivered,
    });

    const second = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(second.baseRef, `origin/${taskId}`, "the checkout names the pushed branch it continues");
    assert.equal(git(second.cwd, "rev-parse", "HEAD"), delivered);
    assert.equal(git(second.cwd, "branch", "--show-current"), taskId);
    // The continuing node's own delivery fast-forwards the published branch.
    const continued = commit(second.cwd, "node-b.txt");
    assert.equal((await pushWorkerBranch({ cwd: second.cwd, canonicalRoot: fixture.nodeB, taskId })).attempted, true);
    assert.equal(git(fixture.remote, "rev-parse", `refs/heads/${taskId}`), continued);
    assert.equal(git(fixture.remote, "merge-base", "--is-ancestor", delivered, continued), "");
  });

  test("a checkout moved to another delivery branch is judged against the branch it holds", async (t) => {
    const fixture = nodesFixture(t),
      checkout = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!,
      delivered = commit(checkout.cwd, "slice-a.txt"),
      deliveryBranch = `${taskId}-slice-a-v2`;
    git(checkout.cwd, "switch", "-q", "-c", deliveryBranch);
    git(checkout.cwd, "push", "-q", "-u", "origin", deliveryBranch);
    // The task-id branch keeps moving with unrelated work: the checkout delivers on the branch it holds.
    commit(fixture.nodeA, "old-branch-only.txt");
    git(fixture.nodeA, "push", "-q", "origin", `HEAD:refs/heads/${taskId}`);

    const resumed = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!;
    assert.equal(resumed.cwd, checkout.cwd);
    assert.equal(resumed.branch, deliveryBranch, "the checkout reports the branch it delivers on");
    assert.equal(git(checkout.cwd, "branch", "--show-current"), deliveryBranch);
    assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), delivered);
    assert.equal(git(checkout.cwd, "status", "--porcelain"), "");
  });

  test("a switched delivery branch that is behind its published copy is still refused", async (t) => {
    const fixture = nodesFixture(t),
      checkout = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!,
      deliveryBranch = `${taskId}-slice-a-v2`;
    commit(checkout.cwd, "slice-a.txt");
    git(checkout.cwd, "switch", "-q", "-c", deliveryBranch);
    git(checkout.cwd, "push", "-q", "-u", "origin", deliveryBranch);
    // Another node advances the same branch; this checkout's reflog never records its commit.
    git(fixture.nodeB, "fetch", "-q", "origin");
    git(fixture.nodeB, "switch", "-q", "-c", deliveryBranch, `origin/${deliveryBranch}`);
    commit(fixture.nodeB, "published-elsewhere.txt");
    git(fixture.nodeB, "push", "-q", "origin", deliveryBranch);
    commit(checkout.cwd, "local-only.txt");
    const head = git(checkout.cwd, "rev-parse", "HEAD"),
      status = git(checkout.cwd, "status", "--porcelain");

    await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()).then(
      () => assert.fail("a checkout behind its published branch was expected to stay refused"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { code?: unknown }).code, "task_worktree_diverged");
        assert.equal(
          error.message.includes(`origin/${deliveryBranch}`),
          true,
          "the refusal names the branch it compares",
        );
        assert.equal(error.message.includes(`behind origin/${taskId} `), false);
        assert.match(error.message, /reflog never saw/u);
        assert.equal(
          error.message.includes(`git -C ${checkout.cwd} log --oneline --left-right origin/${deliveryBranch}...HEAD`),
          true,
          "the refusal names a runnable inspection command",
        );
      },
    );
    assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), head);
    assert.equal(git(checkout.cwd, "status", "--porcelain"), status);
  });

  test("a node whose checkout predates another node's push cannot overwrite the published task branch", async (t) => {
    const fixture = nodesFixture(t),
      // Both nodes check the task out before either delivers: each starts from the default branch.
      onA = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!,
      onB = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!,
      fromA = commit(onA.cwd, "node-a.txt");
    commit(onB.cwd, "node-b.txt");
    assert.equal((await pushWorkerBranch({ cwd: onA.cwd, canonicalRoot: fixture.nodeA, taskId })).attempted, true);
    assert.equal(git(fixture.remote, "rev-parse", `refs/heads/${taskId}`), fromA);

    const late = await pushWorkerBranch({ cwd: onB.cwd, canonicalRoot: fixture.nodeB, taskId });
    assert.equal(late.attempted && !late.ok, true, JSON.stringify(late));
    assert.match(late.attempted && !late.ok ? late.detail : "", /stale info|rejected/u);
    assert.equal(git(fixture.remote, "rev-parse", `refs/heads/${taskId}`), fromA, "the first delivery stays published");
  });

  test("a node refused before it worked takes the task over from what the other node pushed", async (t) => {
    const fixture = nodesFixture(t),
      // Node B's dispatch was refused after its checkout: an idle worktree at the default branch stays behind.
      idle = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!,
      onA = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!,
      delivered = commit(onA.cwd, "node-a.txt");
    assert.equal((await pushWorkerBranch({ cwd: onA.cwd, canonicalRoot: fixture.nodeA, taskId })).attempted, true);
    assert.equal(git(idle.cwd, "rev-parse", "HEAD"), git(fixture.nodeB, "rev-parse", "origin/main"));

    const resumed = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(resumed.cwd, idle.cwd);
    assert.equal(resumed.baseRef, null, "the checkout was already here");
    assert.equal(git(resumed.cwd, "rev-parse", "HEAD"), delivered, "the idle checkout is brought up to the push");
    const continued = commit(resumed.cwd, "node-b.txt"),
      pushed = await pushWorkerBranch({ cwd: resumed.cwd, canonicalRoot: fixture.nodeB, taskId });
    assert.equal(pushed.attempted && pushed.ok, true, JSON.stringify(pushed));
    assert.equal(git(fixture.remote, "rev-parse", `refs/heads/${taskId}`), continued);
    assert.equal(git(fixture.remote, "merge-base", "--is-ancestor", delivered, continued), "");
    // The node that pushed last is not behind: its next checkout fetches and changes nothing.
    await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup());
    assert.equal(git(resumed.cwd, "rev-parse", "HEAD"), continued);
  });

  test("an idle checkout a refused dispatch cut is advanced to the present default branch on retry", async (t) => {
    const fixture = nodesFixture(t),
      // The refused dispatch's checkout: cut from the default branch before the prerequisite landed on it.
      idle = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!,
      stale = git(idle.cwd, "rev-parse", "HEAD");
    // The prerequisite merges and this node's view of the default branch moves with it.
    const merged = commit(fixture.nodeA, "prerequisite.txt");
    git(fixture.nodeA, "push", "-q", "origin", "main");
    git(fixture.nodeB, "fetch", "-q", "origin", "main");

    const retry = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(retry.cwd, idle.cwd);
    assert.equal(retry.baseRef, null, "the checkout was already here");
    assert.equal(git(retry.cwd, "rev-parse", "HEAD"), merged, "the idle checkout starts the retry on current main");
    assert.equal(git(retry.cwd, "merge-base", "--is-ancestor", stale, merged), "", "the advance is a fast-forward");
  });

  test("an advancing default branch leaves a checkout that holds work of its own exactly where it is", async (t) => {
    for (const scenario of ["a commit of its own", "an uncommitted change"] as const) {
      const fixture = nodesFixture(t),
        checkout = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
      if (scenario === "a commit of its own") commit(checkout.cwd, "node-b.txt");
      else writeFileSync(path.join(checkout.cwd, "src", "index.txt"), "edited on node b\n");
      commit(fixture.nodeA, "prerequisite.txt");
      git(fixture.nodeA, "push", "-q", "origin", "main");
      git(fixture.nodeB, "fetch", "-q", "origin", "main");
      const head = git(checkout.cwd, "rev-parse", "HEAD"),
        status = git(checkout.cwd, "status", "--porcelain");

      await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup());
      assert.equal(git(checkout.cwd, "rev-parse", "HEAD"), head, scenario);
      assert.equal(git(checkout.cwd, "status", "--porcelain"), status, scenario);
    }
  });

  test("a checkout behind the published branch that holds work of its own is refused and left untouched", async (t) => {
    for (const scenario of ["a commit of its own", "an uncommitted change"] as const) {
      const fixture = nodesFixture(t),
        onB = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!,
        onA = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!;
      commit(onA.cwd, "node-a.txt");
      assert.equal((await pushWorkerBranch({ cwd: onA.cwd, canonicalRoot: fixture.nodeA, taskId })).attempted, true);
      const publishedTip = git(fixture.remote, "rev-parse", `refs/heads/${taskId}`);
      if (scenario === "a commit of its own") commit(onB.cwd, "node-b.txt");
      else writeFileSync(path.join(onB.cwd, "src", "index.txt"), "edited on node b\n");
      const head = git(onB.cwd, "rev-parse", "HEAD"),
        status = git(onB.cwd, "status", "--porcelain"),
        message = await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()).then(
          () => assert.fail(`${scenario} was expected to stay refused`),
          (error: unknown) => {
            assert.ok(error instanceof Error, scenario);
            assert.equal((error as { code?: unknown }).code, "task_worktree_diverged", scenario);
            assert.equal(error.message.includes(onB.cwd), true, scenario);
            assert.equal(error.message.includes(`origin/${taskId}`), true, scenario);
            assert.match(error.message, /reflog never saw/u, scenario);
            return error.message;
          },
        );
      assert.equal(
        message.includes(
          scenario === "a commit of its own"
            ? `git -C ${onB.cwd} log --oneline --left-right origin/${taskId}...HEAD`
            : `git -C ${onB.cwd} status --short`,
        ),
        true,
        `${scenario}: the refusal names one command that can be run as written`,
      );
      assert.equal(
        git(onB.cwd, "reflog", "--format=%H", taskId).split("\n").includes(publishedTip),
        false,
        `${scenario}: the published tip was never in this checkout's reflog`,
      );
      assert.equal(git(onB.cwd, "rev-parse", "HEAD"), head, scenario);
      assert.equal(git(onB.cwd, "status", "--porcelain"), status, scenario);
    }
  });

  test("a checkout a stopped runtime left mid-rebase or mid-merge is recovered before dispatch", async (t) => {
    for (const operation of ["rebase", "merge"] as const) {
      const fixture = nodesFixture(t),
        onB = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
      // A published commit plus newer local work: recovering the operation must keep both.
      commit(onB.cwd, "task-change.txt");
      assert.equal((await pushWorkerBranch({ cwd: onB.cwd, canonicalRoot: fixture.nodeB, taskId })).attempted, true);
      const localTip = commit(onB.cwd, "task-change-2.txt");
      // Main edits the file the task changed, so the operation stops on a conflict and is left behind.
      writeFileSync(path.join(fixture.nodeA, "task-change.txt"), "main\n");
      git(fixture.nodeA, "add", "task-change.txt");
      git(fixture.nodeA, "commit", "-qm", "main moves");
      git(fixture.nodeA, "push", "-q", "origin", "main");
      git(fixture.nodeB, "fetch", "-q", "origin");
      conflicting(onB.cwd, operation, "origin/main");
      assert.equal(
        existsSync(gitPath(onB.cwd, "rebase-merge")) || existsSync(gitPath(onB.cwd, "rebase-apply")),
        operation === "rebase",
        operation,
      );
      assert.equal(existsSync(gitPath(onB.cwd, "MERGE_HEAD")), operation === "merge", operation);

      const resumed = (await checkoutTaskWorktree(
        fixture.nodeB,
        taskId,
        binding,
        noWorktreeSetup(),
        undefined,
        undefined,
        {
          readDispatchLifecycle: emptyDispatchLifecycleRead,
        },
      ))!;
      assert.equal(resumed.cwd, onB.cwd, operation);
      assert.equal(git(onB.cwd, "rev-parse", "HEAD"), localTip, `${operation}: the local commits are kept`);
      assert.equal(git(onB.cwd, "status", "--porcelain"), "", `${operation}: the half-done operation is gone`);
      assert.equal(existsSync(gitPath(onB.cwd, "rebase-merge")), false, operation);
      assert.equal(existsSync(gitPath(onB.cwd, "rebase-apply")), false, operation);
      assert.equal(existsSync(gitPath(onB.cwd, "MERGE_HEAD")), false, operation);
    }
  });

  test("a live dispatch keeps the rebase it is in, and the retry after it exits clears it", async (t) => {
    const fixture = nodesFixture(t),
      onB = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    commit(onB.cwd, "task-change.txt");
    assert.equal((await pushWorkerBranch({ cwd: onB.cwd, canonicalRoot: fixture.nodeB, taskId })).attempted, true);
    writeFileSync(path.join(fixture.nodeA, "task-change.txt"), "main\n");
    git(fixture.nodeA, "add", "task-change.txt");
    git(fixture.nodeA, "commit", "-qm", "main moves");
    git(fixture.nodeA, "push", "-q", "origin", "main");
    git(fixture.nodeB, "fetch", "-q", "origin");
    const localTip = git(onB.cwd, "rev-parse", "HEAD");
    conflicting(onB.cwd, "rebase", "origin/main");
    const stoppedHead = git(onB.cwd, "rev-parse", "HEAD"),
      status = git(onB.cwd, "status", "--porcelain"),
      options = { source: "local" as const, instanceId: "instance-1" },
      admitted = lifecycleEvent("R", "runtime_edge_live", options),
      events = [
        { ...admitted, payload: { ...admitted.payload, cwd: onB.cwd } } as typeof admitted,
        lifecycleEvent("S", "runtime_edge_live", options),
      ],
      readDispatchLifecycle = dispatchLifecycleReadOf(() => events);

    await assert.rejects(
      checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup(), undefined, undefined, {
        readDispatchLifecycle,
      }),
      (error: unknown) => error instanceof Error && (error as { code?: unknown }).code === "task_worktree_diverged",
      "a live dispatch's rebase is not aborted",
    );
    assert.equal(existsSync(gitPath(onB.cwd, "rebase-merge")), true, "the live dispatch keeps its worktree");
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), stoppedHead);
    assert.equal(git(onB.cwd, "status", "--porcelain"), status);

    // The runtime exits: the next retry may clear the rebase it left behind.
    events.push(lifecycleEvent("O", "runtime_edge_live", options));
    await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup(), undefined, undefined, {
      readDispatchLifecycle,
    });
    assert.equal(existsSync(gitPath(onB.cwd, "rebase-merge")), false);
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), localTip, "abort restores the branch the runtime had");
    assert.equal(git(onB.cwd, "status", "--porcelain"), "");
  });

  test("a rewritten checkout continues after the default branch moves past the commit it was rebased onto", async (t) => {
    const fixture = nodesFixture(t),
      onA = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!,
      published = commit(onA.cwd, "task-change.txt");
    assert.equal((await pushWorkerBranch({ cwd: onA.cwd, canonicalRoot: fixture.nodeA, taskId })).attempted, true);
    // Node B starts from the published tip, so the tip enters its branch reflog.
    const onB = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), published);

    // Node B rewrites the published commit onto the default branch...
    commit(fixture.nodeA, "main-change.txt");
    git(fixture.nodeA, "push", "-q", "origin", "main");
    git(fixture.nodeB, "fetch", "-q", "origin");
    git(onB.cwd, "rebase", "-q", "origin/main");
    const rebased = git(onB.cwd, "rev-parse", "HEAD");
    assert.equal(
      git(onB.cwd, "reflog", "--format=%H", taskId).split("\n").includes(published),
      true,
      "the published tip is in the reflog of the checkout that rewrote it",
    );
    // ...and the default branch moves on again before the retry, so the checkout no longer contains its tip.
    commit(fixture.nodeA, "main-change-2.txt");
    git(fixture.nodeA, "push", "-q", "origin", "main");
    git(fixture.nodeB, "fetch", "-q", "origin");

    const resumed = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(resumed.cwd, onB.cwd);
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), rebased, "the local rewrite is the newer progress");
    assert.equal(git(onB.cwd, "status", "--porcelain"), "");
    assert.equal(git(onB.cwd, "rev-parse", "origin/main"), git(fixture.nodeA, "rev-parse", "origin/main"));
    assert.notEqual(
      git(onB.cwd, "merge-base", "origin/main", "HEAD"),
      git(fixture.nodeA, "rev-parse", "origin/main"),
      "the checkout may still be based on the previous default branch",
    );
  });

  test("a clean rebase of the published branch continues when the default branch moves", async (t) => {
    const fixture = nodesFixture(t),
      onA = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!,
      published = commit(onA.cwd, "task-change.txt");
    assert.equal((await pushWorkerBranch({ cwd: onA.cwd, canonicalRoot: fixture.nodeA, taskId })).attempted, true);
    const onB = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), published);

    const defaultTip = commit(fixture.nodeA, "main-change.txt");
    git(fixture.nodeA, "push", "-q", "origin", "main");
    git(fixture.nodeB, "fetch", "-q", "origin");
    git(onB.cwd, "rebase", "-q", "origin/main");
    const rebased = git(onB.cwd, "rev-parse", "HEAD");
    assert.match(
      git(onB.cwd, "cherry", "HEAD", `origin/${taskId}`),
      /^-\s/u,
      "a conflict-free rebase keeps the published patch, so patch-id alone would also allow it",
    );

    const resumed = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(resumed.cwd, onB.cwd);
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), rebased);
    assert.equal(git(onB.cwd, "merge-base", "origin/main", "HEAD"), defaultTip);
    assert.equal(git(onB.cwd, "status", "--porcelain"), "");
  });

  test("a conflict-resolved rebase of the published branch continues", async (t) => {
    const fixture = nodesFixture(t),
      onA = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!,
      published = commit(onA.cwd, "task-change.txt");
    assert.equal((await pushWorkerBranch({ cwd: onA.cwd, canonicalRoot: fixture.nodeA, taskId })).attempted, true);
    const onB = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), published);

    // The default branch edits the same file, so replaying the published commit stops on a conflict.
    writeFileSync(path.join(fixture.nodeA, "task-change.txt"), "main\n");
    git(fixture.nodeA, "add", "task-change.txt");
    git(fixture.nodeA, "commit", "-qm", "main moves");
    git(fixture.nodeA, "push", "-q", "origin", "main");
    git(fixture.nodeB, "fetch", "-q", "origin");
    conflicting(onB.cwd, "rebase", "origin/main");
    writeFileSync(path.join(onB.cwd, "task-change.txt"), "resolved\n");
    git(onB.cwd, "add", "task-change.txt");
    git(onB.cwd, "-c", "core.editor=true", "rebase", "--continue");
    const rebased = git(onB.cwd, "rev-parse", "HEAD");
    assert.match(
      git(onB.cwd, "cherry", "HEAD", `origin/${taskId}`),
      /^\+/u,
      "the conflict resolution changed the patch, so patch-id alone refuses this checkout",
    );
    assert.equal(
      git(onB.cwd, "reflog", "--format=%H", taskId).split("\n").includes(published),
      true,
      "the published tip is in the reflog of the checkout that saw and rewrote it",
    );

    const resumed = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(resumed.cwd, onB.cwd);
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), rebased, "the conflict-resolved rewrite is the newer progress");
    assert.equal(git(onB.cwd, "status", "--porcelain"), "");
  });

  test("a rebased checkout with a local commit and an uncommitted change continues and keeps both", async (t) => {
    const fixture = nodesFixture(t),
      onA = (await checkoutTaskWorktree(fixture.nodeA, taskId, binding, noWorktreeSetup()))!,
      published = commit(onA.cwd, "task-change.txt");
    assert.equal((await pushWorkerBranch({ cwd: onA.cwd, canonicalRoot: fixture.nodeA, taskId })).attempted, true);
    const onB = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;

    // Node B rebases the published commit onto a newer default branch, adds a commit and leaves a change.
    commit(fixture.nodeA, "main-change.txt");
    git(fixture.nodeA, "push", "-q", "origin", "main");
    git(fixture.nodeB, "fetch", "-q", "origin");
    git(onB.cwd, "rebase", "-q", "origin/main");
    assert.equal(git(onB.cwd, "reflog", "--format=%H", taskId).split("\n").includes(published), true);
    const localTip = commit(onB.cwd, "local-more.txt");
    writeFileSync(path.join(onB.cwd, "src", "index.txt"), "edited on node b\n");
    const status = git(onB.cwd, "status", "--porcelain");
    assert.match(status, /src\/index\.txt/u);

    const resumed = (await checkoutTaskWorktree(fixture.nodeB, taskId, binding, noWorktreeSetup()))!;
    assert.equal(resumed.cwd, onB.cwd);
    assert.equal(resumed.baseRef, null, "the checkout was already here");
    assert.equal(git(onB.cwd, "rev-parse", "HEAD"), localTip, "the rebased commit and the local commit are kept");
    assert.equal(git(onB.cwd, "status", "--porcelain"), status, "the uncommitted change is left as it was");
  });

  const launchSentinel = "edge launch reached";
  function launched(error: unknown): boolean {
    return error instanceof Error && error.message === launchSentinel;
  }

  /** A remote-edge spawner whose center read delivers `worktree`; it stops at the launch boundary and records the cwd. */
  function edgeSpawner(rootDir: string, worktree: TaskWorktreeBindingV1 | null, reviewerCommit?: string) {
    const launchedIn: string[] = [],
      prompts: string[] = [],
      spawner = makeRuntimeSpawner({
        repoId: "edge-repo",
        rootDir,
        daemonGeneration: 1,
        runtimeNode: { nodeId: "node-a" },
        runtimeDaemonRoute: { userRoot: path.join(rootDir, ".user"), daemonId: "edge", endpoint: "/tmp/edge.sock" },
        remote: {
          existing: async () => null,
          taskContext: async () => ({
            executionId: "execution-a",
            mission: (packageRoot: string) => `Your task package is ${packageRoot}.`,
            packageRoot: path.join(rootDir, packagePath),
            causalContext: null,
            worktree,
            // A reviewer's checkout is pinned to the center's frozen delivery; the edge must cut there
            // rather than from a task branch it may not have fetched.
            ...(reviewerCommit === undefined
              ? {}
              : {
                  reviewerSubmission: {
                    commitSha: reviewerCommit,
                    completionClaim: "Frozen edge delivery.",
                    deliverables: [],
                    outputs: [],
                    verificationNotes: [],
                    knownGaps: [],
                    residualRisks: [],
                    completionContract: {},
                  } as never,
                }),
          }),
          async readRuntimeSession(id: string) {
            return (
              (await this.readRuntimeSessions()).find(
                (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
              ) ?? null
            );
          },
          readDispatchLifecycle: emptyDispatchLifecycleRead,
          readRuntimeSessions: async () => [],
          publish: async () => assert.fail("the launch boundary precedes every publication"),
          archive: async () => assert.fail("nothing settles before launch"),
        },
        stream: { publish: () => ({}) as never },
        now: () => "2026-10-01T00:00:00.000Z",
        readSettings: () => ({ worktree: { setup: [] }, runtime: { allowedInstances: ["edge-instance"] } }) as never,
        runtimeInstances: () => [{ instanceId: "edge-instance", enabled: true, kindId: "codex" }] as never,
        prepareLaunch: async (_instanceId, request) => {
          launchedIn.push(request.cwd);
          prompts.push(request.prompt);
          throw new Error(launchSentinel);
        },
        schedule: () => undefined,
      } as unknown as RuntimeSpawnerInput);
    return { launchedIn, prompts, spawn: (payload: JsonObject) => spawner.spawn(payload, edgeBinding) };
  }

  function nodesFixture(t: TestContext): { readonly remote: string; readonly nodeA: string; readonly nodeB: string } {
    const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-edge-worktree-"))),
      remote = path.join(base, "remote.git"),
      seed = path.join(base, "seed"),
      nodeA = path.join(base, "node-a"),
      nodeB = path.join(base, "node-b");
    t.after(() => removeTempRepository(base));
    git(base, "init", "--bare", "-q", "-b", "main", remote);
    git(base, "init", "-q", "-b", "main", seed);
    identify(seed);
    mkdirSync(path.join(seed, "src"));
    writeFileSync(path.join(seed, "src", "index.txt"), "base\n");
    writeFileSync(path.join(seed, ".gitignore"), "/harness/\n.worktrees\n.harness\n.user\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "base");
    git(seed, "push", "-q", remote, "main");
    for (const node of [nodeA, nodeB]) {
      git(base, "clone", "-q", remote, node);
      identify(node);
      // The node's mirrored ledger: ignored by the project repository, so no worktree checks it out.
      mkdirSync(path.join(node, packagePath), { recursive: true });
      writeFileSync(path.join(node, packagePath, "task_plan.md"), "# Plan\n");
      writeFileSync(path.join(node, "harness", "harness.yaml"), "layout:\n");
    }
    return { remote, nodeA, nodeB };
  }

  function identify(root: string): void {
    git(root, "config", "user.name", "Edge Worktree Test");
    git(root, "config", "user.email", "edge-worktree@example.invalid");
    git(root, "config", "core.autocrlf", "false");
  }

  function commit(cwd: string, file: string): string {
    writeFileSync(path.join(cwd, file), `${file}\n`);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", `feat: ${file}`);
    return git(cwd, "rev-parse", "HEAD");
  }

  function git(cwd: string, ...args: string[]): string {
    // A task-bound host injects GIT_AUTHOR_*/GIT_COMMITTER_* and its own git config; env beats both repo config
    // and -c flags, so the fixture must not inherit either.
    const gitConfigNull = process.platform === "win32" ? "NUL" : "/dev/null",
      env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfigNull, GIT_CONFIG_SYSTEM: gitConfigNull };
    for (const name of [
      "GIT_AUTHOR_NAME",
      "GIT_AUTHOR_EMAIL",
      "GIT_COMMITTER_NAME",
      "GIT_COMMITTER_EMAIL",
      "GIT_EDITOR",
    ])
      delete env[name];
    delete env.HARNESS_TASK_BOUND;
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    }).trim();
  }

  /** Where git keeps one in-progress operation's state; resolute because the daemon does not run inside the checkout. */
  function gitPath(cwd: string, name: string): string {
    return path.resolve(cwd, git(cwd, "rev-parse", "--git-path", name));
  }

  /** An operation the fixture expects to stop on a conflict: git's exit status is the assertion. */
  function conflicting(cwd: string, ...args: string[]): void {
    let status: number | undefined;
    try {
      git(cwd, ...args);
    } catch (error) {
      status = (error as { status?: number }).status;
    }
    assert.equal(status, 1, `git ${args.join(" ")} was expected to stop on a conflict`);
  }
});
// --- Consolidated from edge-task-worktree-reclaim.integration.test.ts ---
describe("edge-task-worktree-reclaim", () => {
  // dec_57370FF2021DADF04E3B21724D CH4: an edge reclaims its own checkouts of the tasks its mirrored cut says are
  // closed. Two clones of one bare remote stand for two nodes; each has its own replica view of the center's cuts,
  // so a node learns of a close only when its own view moves to the cut that carries it.

  const repoId = "edge-repo",
    doneId = "task_e0000000000000000000d0ne",
    openId = "task_e00000000000000000000pen",
    harnessYaml = "schema: harness-anything/v1\nname: edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n";

  test("a node reclaims its clean checkout of a closed task once its own mirror carries the close", async (t) => {
    const fixture = await nodesFixture(t),
      onA = await checkout(fixture.nodeA, doneId),
      onB = await checkout(fixture.nodeB, doneId),
      openOnA = await checkout(fixture.nodeA, openId);
    await deliver(fixture.nodeA, onA, doneId);
    // Node B was refused before it worked: an idle checkout at the default branch stays behind (#3193).
    assert.equal(git(onB, "rev-parse", "HEAD"), git(fixture.nodeB.root, "rev-parse", "origin/main"));

    // While the mirror says both tasks are open, a sync touches nothing.
    assert.equal(await sync(fixture.nodeA, { [doneId]: "active", [openId]: "active" }), null);
    assert.equal(existsSync(onA) && existsSync(openOnA), true);

    // Node A mirrors the close; node B is offline and keeps the cut it had.
    assert.deepEqual(await sync(fixture.nodeA, { [doneId]: "done", [openId]: "active" }), {
      removed: [{ taskId: doneId, archiveTag: `archive/wt-${doneId}` }],
      retained: [],
    });
    assert.equal(existsSync(onA), false);
    assert.equal(git(fixture.nodeA.root, "branch", "--list", doneId), "", "the local branch goes with the checkout");
    assert.equal(existsSync(openOnA), true, "an open task's checkout is not this pass's to touch");
    assert.equal(git(fixture.nodeA.root, "branch", "--list", openId).length > 0, true);
    assert.equal(existsSync(onB), true, "one node's reclaim reaches no other node's directory");
    assert.equal(git(fixture.nodeB.root, "branch", "--list", doneId).length > 0, true);
    assert.equal(git(fixture.remote, "rev-parse", "--verify", `refs/heads/${doneId}`).length, 40, "the push stays");

    // Node B comes back: its next sync carries the close and reclaims what B itself holds.
    assert.deepEqual(await sync(fixture.nodeB, { [doneId]: "done", [openId]: "active" }), {
      removed: [{ taskId: doneId, archiveTag: null }],
      retained: [],
    });
    assert.equal(existsSync(onB), false);
    // A node with nothing left for the task says nothing on the next sync.
    assert.equal(await sync(fixture.nodeA, { [doneId]: "done", [openId]: "active" }), null);
  });

  test("a closed task's checkout holding work no remote has is kept and named until that work is published", async (t) => {
    const fixture = await nodesFixture(t),
      cwd = await checkout(fixture.nodeA, doneId),
      head = commit(cwd, "only-here.txt");
    assert.deepEqual(await sync(fixture.nodeA, { [doneId]: "cancelled" }), {
      removed: [],
      retained: [{ taskId: doneId, reason: "1 commit no remote has" }],
    });
    assert.equal(git(cwd, "rev-parse", "HEAD"), head);
    assert.equal(git(fixture.nodeA.root, "tag", "--list"), "", "nothing was archived in place of keeping it");

    // Published but with an edit not committed: the managed-worktree rule keeps it for that reason instead.
    await deliver(fixture.nodeA, cwd, doneId, false);
    writeFileSync(path.join(cwd, "src", "index.txt"), "edited\n");
    assert.deepEqual(await sync(fixture.nodeA, { [doneId]: "cancelled" }), {
      removed: [],
      retained: [{ taskId: doneId, reason: "uncommitted changes" }],
    });
    assert.equal(git(cwd, "rev-parse", "HEAD"), head);

    git(cwd, "checkout", "-q", "--", "src/index.txt");
    assert.deepEqual((await sync(fixture.nodeA, { [doneId]: "cancelled" }))?.retained, []);
    assert.equal(existsSync(cwd), false);
  });

  test("a tombstoned or archived package closes its task whatever its status says", async (t) => {
    for (const disposition of ["tombstoned", "archived"]) {
      const fixture = await nodesFixture(t),
        cwd = await checkout(fixture.nodeA, doneId);
      assert.deepEqual(
        (await sync(fixture.nodeA, { [doneId]: "active" }, { [doneId]: disposition }))?.removed,
        [{ taskId: doneId, archiveTag: null }],
        disposition,
      );
      assert.equal(existsSync(cwd), false, disposition);
    }
  });

  test("an unconverged view, a directory no mirrored package declares and a checkout on another branch are left alone", async (t) => {
    const fixture = await nodesFixture(t),
      node = fixture.nodeA,
      cwd = await checkout(node, doneId);

    // A view that has not converged with the center does not act on the close it has not yet
    // carried. The old dirty-pull block retired with the dual-sync machinery (ruling 2026-10-14:
    // edge-local edits stay working-copy candidates; the mirror always applies the cut).
    const beforeClose = await sync(node, { [doneId]: "active" });
    assert.equal(beforeClose, null);
    const stillOpen = await reclaimEdgeTaskWorktrees(
      mirrorOf(node),
      applyFleetMirrorCut(node.viewRoot, repoId, node.root, "pull"),
    );
    assert.equal(stillOpen, null);
    assert.equal(existsSync(cwd), true);

    // A schedule occurrence's worktree has the same shape — directory and branch of one name — and no task package.
    const other = fixture.nodeB,
      occurrence = path.join(other.root, ".worktrees", "occ-occurrence_1");
    await addManagedWorktree(other.root, { cwd: occurrence, branch: "occ-occurrence_1", baseRef: "origin/main" });
    // A person switched the closed task's directory to a branch of their own.
    const switched = await checkout(other, doneId);
    git(switched, "switch", "-q", "-c", "mine");
    assert.equal(await sync(other, { [doneId]: "done" }), null);
    assert.equal(existsSync(occurrence) && existsSync(switched), true);
    assert.equal(git(other.root, "branch", "--list", doneId).length > 0, true);
  });

  test("a Git-less edge has no checkout to reclaim", async (t) => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-edge-reclaim-gitless-")));
    t.after(() => removeTempRepository(base));
    const node = { root: path.join(base, "node"), viewRoot: path.join(base, "view"), revision: 0 };
    mkdirSync(path.join(node.root, ".worktrees", doneId), { recursive: true });
    mkdirSync(path.join(node.root, "harness"));
    writeFileSync(path.join(node.root, "harness", "harness.yaml"), harnessYaml);
    writeFileSync(path.join(node.root, ".worktrees", doneId, "kept.txt"), "kept\n");
    assert.equal(await sync(node, { [doneId]: "done" }), null);
    assert.equal(existsSync(path.join(node.root, ".worktrees", doneId, "kept.txt")), true);
  });

  interface Node {
    readonly root: string;
    readonly viewRoot: string;
    revision: number;
  }

  function mirrorOf(node: Node) {
    return { viewRoot: node.viewRoot, repoId, workspaceRoot: node.root };
  }

  /** One sync round of a node: the center's next cut lands in its view and registered harness, then it reclaims. */
  function sync(
    node: Node,
    statuses: Readonly<Record<string, string>>,
    dispositions: Readonly<Record<string, string>> = {},
  ) {
    const viewDir = path.join(node.viewRoot, "repos", repoId, "views", "edge-view");
    if (readReplicaGeneration(viewDir) === null) {
      // No replica view at all: nothing has converged, so there is nothing to reclaim.
      const applied = applyFleetMirrorCut(node.viewRoot, repoId, node.root, "pull");
      assert.equal(applied.outcome, "no_view");
      return reclaimEdgeTaskWorktrees(mirrorOf(node), applied);
    }
    setCut(node, statuses, dispositions);
    const applied = applyFleetMirrorCut(node.viewRoot, repoId, node.root, "pull");
    assert.equal(applied.outcome, "applied");
    return reclaimEdgeTaskWorktrees(mirrorOf(node), applied);
  }

  /**
   * Installs the node's initial replica generation: one real base backup of a minimal ledger +
   * projection. Later rounds move the view forward in place (see setCut).
   */
  async function installNodeView(node: Node): Promise<void> {
    const repo = path.join(node.viewRoot, "center-repo");
    mkdirSync(path.join(repo, "harness"), { recursive: true });
    git(repo, "init", "-q");
    git(repo, "config", "user.name", "Edge Reclaim Test");
    git(repo, "config", "user.email", "edge-reclaim@example.invalid");
    writeFileSync(path.join(repo, "harness/harness.yaml"), harnessYaml);
    git(repo, "add", "harness");
    git(repo, "commit", "--allow-empty", "-qm", "base");
    activateEmptyCanonicalGeneration({ repoId, rootInput: repo });
    const ledgerStore = openSqliteEventStore({ repoId, rootInput: repo });
    ledgerStore.close();
    const projection = makeTaskProjection({
      rootDir: repo,
      eventStore: {
        readHead: () => null,
        readBatch: () => ({ sourceRevision: 0, events: [], cursor: null, done: true, accessedItems: 0 }),
        readContentBlob: () => null,
      },
    });
    projection.catchUp();
    const projectionPath = projection.path;
    projection.close();
    const viewDir = path.join(node.viewRoot, "repos", repoId, "views", "edge-view");
    const transfer = await startBaseBackup({
      ledgerPath: sqliteLedgerPath(repo),
      projectionPath,
      directory: path.join(node.viewRoot, "transfer"),
    });
    const archive = await transfer.complete;
    await installReplicaGeneration({
      root: viewDir,
      archive: archive.file,
      metadata: archive.metadata,
      sha256: archive.sha256,
      size: archive.size,
      quotaBytes: 64 * 1024 * 1024,
    });
  }

  /** Writes the center's next cut into the node's replica view: one task package per id, the INDEX.md the kernel writes. */
  function setCut(
    node: Node,
    statuses: Readonly<Record<string, string>>,
    dispositions: Readonly<Record<string, string>> = {},
  ): void {
    const revision = (node.revision += 1),
      viewDir = path.join(node.viewRoot, "repos", repoId, "views", "edge-view"),
      generation = readReplicaGeneration(viewDir)!;
    const objects = path.join(
      generation.rootDir,
      ".harness",
      "store",
      "generations",
      String(generation.metadata.ledgerGeneration),
      "objects",
      "sha256",
    );
    const db = new DatabaseSync(generation.projectionPath);
    try {
      for (const [taskId, status] of Object.entries(statuses)) {
        const logical = `tasks/${taskId}/INDEX.md`,
          body =
            `---\nschema: task-package/v2\ntask_id: ${taskId}\ntitle: "status: done"\nlifecycle:\n` +
            `  engine: kernel/task-lifecycle/v1\n  status: ${status}\n` +
            `packageDisposition: ${dispositions[taskId] ?? "active"}\nowner: machine\n---\n# Task\n\nstatus: done\n`,
          sha = sha256Bytes(Buffer.from(body));
        mkdirSync(path.join(objects, sha.slice(0, 2)), { recursive: true });
        writeFileSync(path.join(objects, sha.slice(0, 2), sha.slice(2)), body);
        db.prepare("INSERT OR REPLACE INTO document (path, workspace_revision, value_json) VALUES (?, ?, ?)").run(
          logical,
          revision,
          JSON.stringify({ blobSha256: sha, size: Buffer.byteLength(body), mediaType: "text/markdown" }),
        );
      }
    } finally {
      db.close();
    }
    const pointer = {
      id: generation.id,
      metadata: { ...generation.metadata, position: { ...generation.metadata.position, revision } },
    };
    writeFileSync(path.join(viewDir, "current.json"), `${JSON.stringify(pointer)}\n`);
  }

  async function checkout(node: Node, taskId: string): Promise<string> {
    // Worktree setup is a section with both steps and timeout; this fixture intentionally declares no steps.
    return (await checkoutTaskWorktree(
      node.root,
      taskId,
      { branch: taskId, path: `.worktrees/${taskId}` },
      noWorktreeSetup(),
    ))!.cwd;
  }

  /** What a settlement does: the task branch is pushed, with one more commit on it unless the head is to go as is. */
  async function deliver(node: Node, cwd: string, taskId: string, withCommit = true): Promise<void> {
    if (withCommit) commit(cwd, `${path.basename(node.root)}.txt`);
    const pushed = await pushWorkerBranch({ cwd, canonicalRoot: node.root, taskId });
    assert.equal(pushed.attempted && pushed.ok, true, JSON.stringify(pushed));
  }

  async function nodesFixture(
    t: TestContext,
  ): Promise<{ readonly remote: string; readonly nodeA: Node; readonly nodeB: Node }> {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "ha-edge-reclaim-"))),
      remote = path.join(base, "remote.git"),
      seed = path.join(base, "seed");
    t.after(() => removeTempRepository(base));
    git(base, "init", "--bare", "-q", "-b", "main", remote);
    git(base, "init", "-q", "-b", "main", seed);
    identify(seed);
    mkdirSync(path.join(seed, "src"));
    writeFileSync(path.join(seed, "src", "index.txt"), "base\n");
    writeFileSync(path.join(seed, ".gitignore"), "/harness/\n.worktrees\n.harness\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "base");
    git(seed, "push", "-q", remote, "main");
    const node = (name: string): Node => {
      const root = path.join(base, name);
      git(base, "clone", "-q", remote, root);
      identify(root);
      mkdirSync(path.join(root, "harness"));
      writeFileSync(path.join(root, "harness", "harness.yaml"), harnessYaml);
      return { root, viewRoot: path.join(base, `${name}-view`), revision: 0 };
    };
    const nodeA = node("node-a"),
      nodeB = node("node-b");
    await installNodeView(nodeA);
    await installNodeView(nodeB);
    return { remote, nodeA, nodeB };
  }

  function identify(root: string): void {
    git(root, "config", "user.name", "Edge Reclaim Test");
    git(root, "config", "user.email", "edge-reclaim@example.invalid");
  }

  function commit(cwd: string, file: string): string {
    writeFileSync(path.join(cwd, file), `${file}\n`);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", `feat: ${file}`);
    return git(cwd, "rev-parse", "HEAD");
  }

  function git(cwd: string, ...args: string[]): string {
    // A task-bound host injects GIT_AUTHOR_*/GIT_COMMITTER_* and its own git config; env beats both repo config
    // and -c flags, so the fixture must not inherit either.
    const gitConfigNull = process.platform === "win32" ? "NUL" : "/dev/null",
      env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfigNull, GIT_CONFIG_SYSTEM: gitConfigNull };
    for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"])
      delete env[name];
    delete env.HARNESS_TASK_BOUND;
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    }).trim();
  }
});
// --- Consolidated from edge-binding-health.integration.test.ts ---
describe("edge-binding-health", () => {
  test("edge binding health reads the selected login authority through fleet discovery", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-edge-binding-")),
      userRoot = path.join(root, "user"),
      keyFile = path.join(root, "key.pem"),
      certFile = path.join(root, "cert.pem");
    t.after(() => removeTempRepository(root));
    mkdirSync(path.join(userRoot, "rbac"), { recursive: true });
    writeFileSync(
      path.join(userRoot, "rbac", "config.json"),
      JSON.stringify({ schema: "harness-managed-rbac/v1", mode: "external" }),
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyFile,
        "-out",
        certFile,
        "-subj",
        "/CN=localhost",
        "-days",
        "1",
        "-addext",
        "subjectAltName=DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    let session: string | undefined,
      realmStatus = 200;
    const oidc = createIdentitySession(userRoot, {
      sessionStore: () => ({
        read: () => session,
        write: (value) => void (session = value),
        delete: () => void (session = undefined),
        retireBootstrap: () => undefined,
      }),
      fetch: async (input, init) => {
        const url = String(input);
        const form = new URLSearchParams(String(init?.body ?? ""));
        if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:uma-ticket") {
          assert.match(url, /\/realms\/node-one\/protocol\/openid-connect\/token$/u);
          assert.equal(form.get("permission"), "@fleet#access-manage");
          assert.match(new Headers(init?.headers).get("authorization") ?? "", /^Bearer header\./u);
          return Response.json({ result: false });
        }
        if (url.endsWith("/.well-known/openid-configuration")) {
          const issuer = url.slice(0, -"/.well-known/openid-configuration".length);
          return Response.json({ issuer });
        }
        if (url.endsWith("/token"))
          return Response.json({
            access_token: `header.${Buffer.from(
              JSON.stringify({ iss: url.replace(/\/protocol\/openid-connect\/token$/u, "") }),
            ).toString("base64url")}.signature`,
            refresh_token: "fixture-refresh",
            expires_in: 3600,
            refresh_expires_in: 3600,
          });
        if (url.endsWith("/userinfo"))
          return Response.json({ sub: "ordinary-person", harness_person_id: "ordinary-person" });
        assert.match(url, /^https:\/\/center\.example\/realms\/node-(one|two)$/u);
        return new Response(null, { status: realmStatus });
      },
    });
    const host = await openDaemonHost({ daemonId: "edge-binding", userRoot, oidc });
    t.after(() => host.close());
    let discovery = "valid";
    const revokedDevices: string[] = [];
    const center = await listenFleetTls({
      host,
      stateRoot: path.join(root, "center"),
      key: readFileSync(keyFile),
      cert: readFileSync(certFile),
      authenticate: (_nodeId, credential) => credential === "fixture-machine-secret",
      nodeOwner: () => "ordinary-person",
      revokeDeviceSessions: async (nodeId) => {
        revokedDevices.push(nodeId);
      },
      loginAuthority: (nodeId) =>
        discovery === "missing"
          ? null
          : {
              url: discovery === "invalid" ? "http://center.example" : "https://center.example",
              realm: nodeId,
              clientId: `harness-node-${nodeId}`,
            },
    });
    t.after(() => center.close());
    for (const nodeId of ["node-one", "node-two"]) {
      const edgeRoot = path.join(root, nodeId);
      mkdirSync(edgeRoot);
      mkdirSync(path.join(edgeRoot, "harness"));
      writeFileSync(path.join(edgeRoot, "harness", "harness.yaml"), "schema: harness-anything/v1\n");
      writeFleetEdgeConfig(userRoot, nodeId, {
        repoId: nodeId,
        host: "127.0.0.1",
        port: center.port,
        caPath: certFile,
        servername: "localhost",
        nodeId,
        credential: "fixture-machine-secret",
        viewRoot: edgeRoot,
        quotaBytes: 1024,
      });
      writeDaemonRegistryRepo({
        userRoot,
        canonicalRoot: edgeRoot,
        repoId: nodeId,
        mode: "remote-edge",
        authoredBranch: "main",
        createConvenienceLinks: false,
      });
    }
    const server = createJsonRpcProtocolServer({
      host,
      build: daemonBuildStamp(),
      authContext: auth,
      emit: async () => undefined,
    });
    t.after(() => server.close());
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "protocol.hello",
      params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
    });
    const request = async (params: JsonObject): Promise<JsonObject> => {
      const reply = await server.handle({ jsonrpc: "2.0", id: 2, method: "daemon.rbac.manage", params });
      assert.ok(reply && !Array.isArray(reply) && "result" in reply);
      return reply.result as JsonObject;
    };
    const begun = await request({
      operation: "login-begin",
      repoId: "node-one",
      redirectUri: "http://127.0.0.1/callback",
    });
    assert.match(String(begun.authorizationUrl), /center\.example\/realms\/node-one/u, JSON.stringify(begun));
    assert.deepEqual(revokedDevices, []);
    assert.equal(
      (await request({ operation: "login-complete", repoId: "node-one", code: "code", state: begun.state }))
        .authenticated,
      true,
    );
    assert.equal((await request({ operation: "session", repoId: "node-one" })).authenticated, true);
    assert.equal((await oidc.requireSession(path.join(root, "node-one"))).personId, "ordinary-person");
    // An edge login is usable; its user's fleet grant decides access management without a center credential.
    await assert.rejects(oidc.requireAccessManagement(path.join(root, "node-one")), {
      code: "authorization_denied",
    });
    const binding = await request({ operation: "health", repoId: "node-one" });
    assert.equal(binding.ok, true);
    assert.equal(binding.ready, true, JSON.stringify(binding));
    assert.equal(binding.source, "fleet-center");
    assert.equal(binding.realm, "node-one");
    assert.equal(binding.clientId, "harness-node-node-one");
    // The provider, not the GUI, names where its administration console lives.
    assert.equal(binding.consoleUrl, "https://center.example/admin/node-one/console/");
    assert.equal(JSON.stringify(binding).includes("secret"), false);
    assert.equal("clientSecret" in binding || "accessToken" in binding || "refreshToken" in binding, false);
    const providerConfig = JSON.parse(readFileSync(path.join(userRoot, "rbac", "config.json"), "utf8")) as {
      readonly mode: string;
      readonly url?: string;
    };
    assert.equal(providerConfig.mode, "external");
    assert.equal(providerConfig.url, undefined, "login authority still comes from fleet discovery");
    assert.deepEqual(await request({ operation: "bootstrap-status", repoId: "node-one" }), {
      ...binding,
      required: false,
    });
    assert.deepEqual(
      revokedDevices,
      [],
      "login-begin, health, and bootstrap-status must not revoke active device sessions",
    );
    assert.equal((await oidc.requireSession(path.join(root, "node-one"))).personId, "ordinary-person");
    assert.equal((await request({ operation: "session-lifetime", repoId: "node-one" })).code, "authorization_denied");
    session = undefined;
    assert.equal((await request({ operation: "session" })).code, "oidc_center_required");
    assert.equal((await request({ operation: "health", repoId: "node-two" })).realm, "node-two");
    assert.equal((await request({ operation: "health", rootDir: path.join(root, "node-one") })).realm, "node-one");
    assert.equal((await request({ operation: "health", repoId: "unknown" })).code, "repo_namespace_unknown");
    assert.equal((await request({ operation: "health" })).code, "rbac_not_configured");
    realmStatus = 503;
    const unhealthy = await request({ operation: "health", repoId: "node-one" });
    assert.equal(unhealthy.ready, false);
    assert.equal(unhealthy.ok, false);
    assert.deepEqual(await request({ operation: "bootstrap-status", repoId: "node-one" }), {
      ...unhealthy,
      required: false,
    });
    for (const invalid of ["missing", "invalid"]) {
      discovery = invalid;
      const refused = await request({ operation: "health", repoId: "node-one" });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, "oidc_listener_required");
    }
    await center.close();
    const unavailable = await request({ operation: "health", repoId: "node-one" });
    assert.equal(unavailable.ok, false);
    assert.notEqual(unavailable.code, "rbac_not_configured");
    assert.equal(unavailable.ready, undefined);
    const bootstrapUnavailable = await request({ operation: "bootstrap-status", repoId: "node-one" });
    assert.equal(bootstrapUnavailable.ok, false);
    assert.notEqual(bootstrapUnavailable.code, "rbac_not_configured");
  });

  test("local and center repository health still reads the daemon's managed RBAC binding", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-local-binding-"));
    t.after(() => removeTempRepository(root));
    const realm = createServer((request, response) => {
      assert.equal(request.url, "/realms/local-realm");
      response.writeHead(200, { "x-keycloak-version": "fixture" }).end();
    });
    await new Promise<void>((resolve) => realm.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => realm.close(() => resolve())));
    const url = `http://127.0.0.1:${(realm.address() as AddressInfo).port}`;
    mkdirSync(path.join(root, "rbac"));
    writeFileSync(
      path.join(root, "rbac", "config.json"),
      JSON.stringify({
        schema: "harness-managed-rbac/v1",
        mode: "external",
        url,
        realm: "local-realm",
        clientId: "local-client",
      }),
    );
    const host = await openDaemonHost({ daemonId: "local-binding", userRoot: root });
    t.after(() => host.close());
    for (const mode of ["local", "remote-center"] as const) {
      const repo = path.join(root, mode);
      mkdirSync(path.join(repo, "harness"), { recursive: true });
      writeFileSync(path.join(repo, "harness", "harness.yaml"), "schema: harness-anything/v1\n");
      writeDaemonRegistryRepo({
        userRoot: root,
        canonicalRoot: repo,
        repoId: mode,
        mode,
        authoredBranch: "main",
        createConvenienceLinks: false,
      });
      const binding = await host.manageRbac({ operation: "health", repoId: mode }, auth);
      assert.equal(binding.ready, true);
      assert.equal(binding.url, url);
      assert.equal(binding.clientId, "local-client");
      assert.equal(binding.consoleUrl, `${url}/admin/local-realm/console/`);
      assert.equal(binding.source, undefined);
    }
  });

  test("built-in sessions bootstrap and sign in before any repository exists", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-builtin-first-login-")),
      userRoot = path.join(parent, "user"),
      host = await openDaemonHost({ userRoot, daemonId: "builtin-first-login", runtimeDiscover: () => [] });
    t.after(async () => {
      await host.close();
      removeTempRepository(parent);
    });
    const request = (params: Parameters<typeof host.manageRbac>[0]) => host.manageRbac(params, auth);
    assert.equal(host.status().repos.length, 0);
    assert.equal((await request({ operation: "session" })).authenticated, false);
    const health = await request({ operation: "health" });
    assert.equal(health.mode, "builtin");
    assert.equal(health.ready, true, "the GUI enables sign-in only for a ready provider");
    assert.equal((await request({ operation: "bootstrap-status" })).required, true);
    await request({
      operation: "bootstrap-admin",
      username: "owner",
      email: "owner@example.invalid",
      displayName: "Owner",
      password: "synthetic-first-login",
      personId: "person-owner",
    });
    assert.equal((await request({ operation: "bootstrap-status" })).required, false);
    const login = await request({ operation: "login-begin", redirectUri: "http://127.0.0.1:43123/callback" }),
      response = await fetch(String(login.authorizationUrl), {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ username: "owner", password: "synthetic-first-login", state: String(login.state) }),
      }),
      callback = new URL(response.headers.get("location")!);
    await request({
      operation: "login-complete",
      code: callback.searchParams.get("code")!,
      state: String(login.state),
    });
    assert.equal((await request({ operation: "session" })).authenticated, true);
    await request({ operation: "logout" });
    assert.equal((await request({ operation: "session" })).authenticated, false);
    const device = await request({ operation: "login" });
    assert.equal(device.pending, true);
    assert.equal((await request({ operation: "device-approval", code: String(device.userCode) })).pending, true);
    await assert.rejects(request({ operation: "session", repoId: "unknown" }), { code: "repo_namespace_unknown" });
    assert.equal(host.status().repos.length, 0);
  });
});
// --- Consolidated from deleted-worktree-attach.integration.test.ts ---
describe("deleted-worktree-attach", () => {
  for (const deletion of ["pr-merge-remove", "direct-rm"] as const) {
    test(`canonical survives ${deletion} of an observed task worktree in the same daemon`, async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-deleted-worktree-")),
        rootDir = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        repoId = `deleted-worktree-${deletion}`,
        taskId = "task_0123456789abcdef01234567";
      rosterRepo(rootDir, repoId);
      const checkout = await checkoutTaskWorktree(
        rootDir,
        taskId,
        { branch: taskId, path: `.worktrees/${taskId}` },
        { setup: [], setupStepTimeoutMs: 1000 },
      );
      assert.ok(checkout);
      registerDaemonRepo({
        canonicalRoot: rootDir,
        repoId,
        userRoot,
        createConvenienceLinks: false,
        runtimeInstances: [{ instanceId: definition.instanceId, enabled: true }],
      });
      signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
      // A real, separately owned process makes adoption exercise the live watcher path.
      // It has no provider output, credentials, or network access.
      const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: "pipe" });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      const resources: { host?: Awaited<ReturnType<typeof openDaemonHost>> } = {};
      t.after(async () => {
        await resources.host?.close();
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
          child.kill();
          await exited;
        }
        removeTempRepository(parent);
      });
      let cell: Awaited<ReturnType<typeof openRepoCell>>;
      const host = await openDaemonHost({
        daemonId: repoId,
        userRoot,
        openCell: async (input) => {
          cell = await openRepoCell({
            ...input,
            runtimeInstances: () => [
              {
                schemaVersion: 2,
                instanceId: definition.instanceId,
                name: "Deleted worktree fixture",
                kindId: definition.kindId,
                installationId: definition.installationId,
                providerId: definition.providerId,
                models: [definition.model],
                defaultModel: definition.model,
                enabled: true,
                permissionMode: "workspace-write",
                codex: {},
                authMode: definition.authMode,
                authState: "configured",
                authReadiness: { status: "ready", code: null, hint: null },
                isolationState: "enforced",
              },
            ],
            prepareRuntimeLaunch: async (_instanceId, request) => ({
              definition,
              installation,
              executablePath: installation.executablePath,
              args: [],
              env: process.env,
              cwd: request.cwd,
              prompt: request.prompt,
            }),
            runtimeLaunch: () => ({
              pid: child.pid!,
              onOutput: () => undefined,
              onErrorOutput: () => undefined,
              onExit: () => undefined,
              terminate: () => {
                child.kill();
              },
            }),
          });
          return cell;
        },
      });
      resources.host = host;
      await host.attachmentsSettled();
      const binding = withPolicyGroup(
          { actor: { principal: { personId: "writer" }, executor: null }, source: "local" as const },
          "admin",
        ),
        spawned = await cell!.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-relative", path: `.worktrees/${taskId}` },
            prompt: "Observe this task worktree",
            dispatchKey: "deleted-worktree",
          },
          binding,
        );
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
      appendRuntimeWorkerRecord(rootDir, String(spawned.dispatchId), { kind: "process_started", pid: child.pid! });
      // Delete outside the daemon while its canonical cell and workspace watcher are open.
      if (deletion === "pr-merge-remove") {
        // tools/pr-merge.mjs removeLocalBranch runs exactly this pair from the main checkout.
        execFileSync("git", ["worktree", "remove", checkout.cwd], { cwd: rootDir, stdio: "pipe" });
        execFileSync("git", ["branch", "-D", checkout.branch], { cwd: rootDir, stdio: "pipe" });
        assert.equal(
          execFileSync("git", ["branch", "--list", checkout.branch], { cwd: rootDir, encoding: "utf8" }).trim(),
          "",
        );
        assert.equal(
          execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: rootDir, encoding: "utf8" }).includes(
            checkout.cwd,
          ),
          false,
        );
      } else
        execFileSync(process.execPath, [
          "-e",
          "require('node:fs').rmSync(process.argv[1], {recursive:true, force:true})",
          checkout.cwd,
        ]);
      assert.equal(existsSync(checkout.cwd), false);
      assert.equal(await currentWorktreeHead(checkout.cwd), null, "a removed HEAD is unavailable, not an attach fault");
      if (deletion === "direct-rm")
        assert.match(
          execFileSync("git", ["-C", rootDir, "worktree", "list", "--porcelain"], { encoding: "utf8" }),
          /prunable/u,
          "direct deletion deliberately leaves stale Git registration",
        );
      assert.equal((await host.run(repoId, { kind: "task-list" }, auth)).outcome, "applied");
      assert.equal(
        (await host.run(repoId, { kind: "task-create", taskId: "task_after_delete", title: "After deletion" }, auth))
          .outcome,
        "applied",
      );
      // Reattach within this host, with the same durable dispatch and no daemon replacement.
      assert.equal((await host.admin({ kind: "update", repoId, state: "disabled" }, auth)).outcome, "applied");
      assert.equal((await host.admin({ kind: "update", repoId, state: "enabled" }, auth)).outcome, "applied");
      const status = host.status().repos.find((repo) => repo.repoId === repoId);
      const read = await host.run(repoId, { kind: "task-list" }, auth);
      assert.equal(read.outcome, "applied", JSON.stringify({ read, status }));
      assert.equal(host.status().repos.find((repo) => repo.repoId === repoId)?.state, "attached");
      assert.equal(
        (await host.run(repoId, { kind: "task-create", taskId: "task_after_attach", title: "After reattach" }, auth))
          .outcome,
        "applied",
      );
    });
  }
});

// --- Consolidated from edge-replica-read-entries-scale.test.ts ---
describe("edge-replica-read-entries-scale", () => {
  const cases = createEdgeReplicaReadEntriesScaleCases();
  test(
    "non-entry edge replica reads do not scan mirror entries, while negative control and doc previews do",
    cases.case0,
  );
  test("fleet mirror caches avoid repeated SQLite opens and follow WAL and generation changes", cases.case1);
  test("fleet mirror cut reads observe a WAL watermark update without filesystem stat invalidation", cases.case2);
});
