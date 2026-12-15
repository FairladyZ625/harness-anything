// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { applyFleetMirrorCut } from "../src/daemon-host/fleet-edge-mirror.ts";
import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { dualSyncFixture } from "./fleet-dual-sync.fixture.ts";
import { runtimeProcessFixture } from "./fixtures/runtime-process.ts";
import { fleetFixture, git, initRepo } from "./fleet-runtime-recovery.fixtures.ts";
import { catchUpReplica, startResidentReplicaSync } from "./replica-catch-up.fixture.ts";
import { definition, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";

const replicaQuota = 64 * 1024 * 1024;

test(
  "edge dispatch issues 1 WAN runtimeContext.read across center_task_start and caches workspace_preflight until git mutates",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await fleetFixture(t, undefined, [], "local", undefined, undefined, false);
    t.after(() => fixture.close());

    let runtimeContextReadCalls = 0;
    const originalRead = fixture.host.read;
    Object.defineProperty(fixture.host, "read", {
      configurable: true,
      value: async (...args: Parameters<typeof originalRead>) => {
        if (args[1] === "repo.tasks.runtimeContext.read") runtimeContextReadCalls += 1;
        return originalRead(...args);
      },
    });

    const center = await fixture.center(),
      viewRoot = path.join(fixture.root, "p10-edge-replica"),
      workspaceRoot = path.join(fixture.root, "p10-edge-workspace"),
      remote = path.join(fixture.root, "p10-remote.git"),
      includedConfig = path.join(fixture.root, "p10-included-remote.gitconfig");
    writeFileSync(path.join(fixture.repo, "tracked.txt"), "original\n");
    git(fixture.repo, "add", "tracked.txt");
    git(fixture.repo, "commit", "-qm", "add tracked file");
    git(fixture.root, "clone", "--bare", "-q", fixture.repo, remote);
    git(fixture.repo, "remote", "add", "origin", remote);
    git(fixture.repo, "fetch", "-q", "origin");
    const branch = git(fixture.repo, "branch", "--show-current");
    git(fixture.repo, "remote", "set-head", "origin", branch);
    git(fixture.root, "clone", "-c", "core.autocrlf=false", "-q", remote, workspaceRoot);
    git(workspaceRoot, "branch", `--set-upstream-to=origin/${branch}`);
    writeFileSync(includedConfig, "");
    git(workspaceRoot, "config", "--local", "include.path", includedConfig);
    writeFileSync(path.join(workspaceRoot, ".git/info/exclude"), "/harness/\n/.harness/\n/.worktrees/\n");
    mkdirSync(path.join(workspaceRoot, "harness"), { recursive: true });
    writeFileSync(
      path.join(workspaceRoot, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: p10-edge\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
    );

    await catchUpReplica({
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    assert.equal(applyFleetMirrorCut(viewRoot, fixture.subject.repoId, workspaceRoot, "pull").outcome, "applied");
    const replicaSync = startResidentReplicaSync({
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      port: center.port,
      ca: fixture.cert,
      nodeId: fixture.subject.nodeId,
      credential: "machine-secret",
      repoId: fixture.subject.repoId,
      viewRoot,
      diskQuotaBytes: replicaQuota,
    });
    t.after(() => replicaSync.close());

    const ownerBinding = await fixture.owners.binding(fixture.subject.nodeId);
    const runtime = openFleetEdgeRuntime({
      readBinding: () => ownerBinding,
      readAccessToken: fixture.owners.readAccessToken(fixture.subject.nodeId),
      controlBinding: () => ownerBinding,
      resolveLocation: () => ({
        host: "127.0.0.1",
        port: center.port,
        caPath: fixture.certFile,
        nodeId: fixture.subject.nodeId,
        credential: "machine-secret",
        repoId: fixture.subject.repoId,
        viewRoot,
        quotaBytes: replicaQuota,
        workspaceRoot,
        method: "repo.agentRuntime.spawn",
        action: {},
      }),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "p10-edge-user"),
        daemonId: "p10-edge-daemon",
        endpoint: path.join(fixture.root, "p10-edge.sock"),
      },
      ports: scheduleRuntimePorts(),
      launch: (_prepared, persistence) => {
        const proc = runtimeProcessFixture(t, persistence);
        let output: ((chunk: string) => void) | null = null;
        return {
          ...proc,
          onOutput: (listener) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            proc.onExit(listener);
            queueMicrotask(() => {
              output?.(
                `${JSON.stringify({ type: "thread.started", thread_id: "p10-edge-thread" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "done" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
              );
              proc.exit(0);
            });
          },
        };
      },
    });
    fixture.track(() => runtime.close());

    // First dispatch starts the unstarted task via center_task_start.
    // It must issue only ONE WAN repo.tasks.runtimeContext.read (not two).
    runtimeContextReadCalls = 0;
    const first = await runtime.run("repo.agentRuntime.spawn", {
      runtimeInstanceId: definition.instanceId,
      cwd: { scope: "repo-root" },
      prompt: "P10 first edge dispatch.",
      taskId: fixture.subject.taskId,
      dispatchKey: "p10-edge-first",
    });
    assert.equal(first.outcome, "applied", JSON.stringify(first));
    assert.equal(
      runtimeContextReadCalls,
      1,
      "fresh edge dispatch triggering center_task_start must issue 1 WAN repo.tasks.runtimeContext.read, not 2",
    );

    // Negative control 1: mutating origin pushurl inside an include.path file (leaving .git/config,
    // HEAD, and branch tip unchanged) must immediately invalidate the 60s workspace_preflight cache
    // and reject with edge_push_url_mismatch.
    const wrongPushSource = path.join(fixture.root, "wrong-push-source"),
      wrongPush = path.join(fixture.root, "wrong-push.git");
    mkdirSync(wrongPushSource);
    initRepo(wrongPushSource);
    git(fixture.root, "clone", "--bare", "-q", wrongPushSource, wrongPush);
    git(wrongPush, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(includedConfig, `[remote "origin"]\n\tpushurl = ${wrongPush.replace(/\\/gu, "/")}\n`);
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Must fail git preflight after include.path pushurl mutation.",
        dispatchKey: "p10-edge-include-mismatch",
      }),
      { code: "edge_push_url_mismatch" },
    );
    writeFileSync(includedConfig, "");

    // Wait for both center_task_start and the first runtime's exit archive/outcome to settle
    // before committing directly to fixture.repo, so we never race the center Git follower's HEAD lock.
    await fixture.host.awaitRuntimeSessions(
      fixture.subject.repoId,
      { runtimeSessionIds: [String(first.runtimeSessionId)] },
      { ...fixture.auth, connectionSignal: t.signal },
    );
    await fixture.host.settleMaterialization(
      fixture.subject.repoId,
      "settle center_task_start and first runtime publication before advancing center repo",
    );

    // Negative control 2: when a clean edge root checkout is behind origin, consecutive dispatches
    // on the same runtime must still reject tracked edits and untracked files within the 60s TTL.
    writeFileSync(path.join(fixture.repo, "center-advance.txt"), "advance\n");
    git(fixture.repo, "add", "center-advance.txt");
    git(fixture.repo, "commit", "-qm", "center advances");
    git(fixture.repo, "push", "-q", "origin", branch);
    git(workspaceRoot, "fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    const cleanBehind = await runtime.run("repo.agentRuntime.spawn", {
      runtimeInstanceId: definition.instanceId,
      cwd: { scope: "repo-root" },
      prompt: "Clean behind root populates preflight cache.",
      dispatchKey: "p10-edge-clean-behind-1",
    });
    assert.equal(cleanBehind.outcome, "applied", JSON.stringify(cleanBehind));

    writeFileSync(path.join(workspaceRoot, "tracked.txt"), "edited\n");
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Must fail git preflight on tracked edit while behind origin.",
        dispatchKey: "p10-edge-dirty-tracked",
      }),
      { code: "edge_root_checkout_dirty" },
    );

    git(workspaceRoot, "checkout", "--", "tracked.txt");
    const cleanBehindAgain = await runtime.run("repo.agentRuntime.spawn", {
      runtimeInstanceId: definition.instanceId,
      cwd: { scope: "repo-root" },
      prompt: "Restored clean behind root repopulates preflight cache.",
      dispatchKey: "p10-edge-clean-behind-2",
    });
    assert.equal(cleanBehindAgain.outcome, "applied", JSON.stringify(cleanBehindAgain));

    writeFileSync(path.join(workspaceRoot, "new.txt"), "untracked\n");
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Must fail git preflight on untracked file while behind origin.",
        dispatchKey: "p10-edge-dirty-untracked",
      }),
      { code: "edge_root_checkout_dirty" },
    );
    rmSync(path.join(workspaceRoot, "new.txt"), { force: true });

    // Negative control 3: direct git remote set-url --push mutation must also reject immediately.
    git(workspaceRoot, "remote", "set-url", "--push", "origin", wrongPush);
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Must fail git preflight after pushurl mutation.",
        dispatchKey: "p10-edge-mismatch",
      }),
      { code: "edge_push_url_mismatch" },
    );
  },
);

test(
  "edge review dispatch issues 1 WAN runtimeContext.read per spawn and reads fresh context on subsequent dispatches",
  { timeout: 120_000 },
  async (t) => {
    const fixture = await dualSyncFixture(scheduleRuntimePorts().runtimeInstances());
    t.after(() => fixture.close());

    let runtimeContextReadCalls = 0;
    const originalRead = fixture.host.read;
    Object.defineProperty(fixture.host, "read", {
      configurable: true,
      value: async (...args: Parameters<typeof originalRead>) => {
        if (args[1] === "repo.tasks.runtimeContext.read") runtimeContextReadCalls += 1;
        return originalRead(...args);
      },
    });

    const created = await fixture.createTask(
        "node-one",
        "task-p12-review-read",
        "P12 review read ratchet",
        "docs-task",
      ),
      executionId = "execution-p12-review-read";
    assert.equal(
      (await fixture.edgeTask("node-one", { kind: "task-start", taskId: created.taskId, executionId })).ok,
      true,
    );
    writeFileSync(path.join(fixture.repo, "p12-review-evidence.md"), "Verified cut.\n");
    const artifact = await fixture.centerRun({
      kind: "task-artifact-add",
      taskId: created.taskId,
      source: "p12-review-evidence.md",
      destination: "p12-review-evidence.md",
    });
    assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
    await fixture.waitPublished(String(artifact.opId));
    assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
    fixture.writeWorktree(
      "node-one",
      `${created.packagePath}/closeout.md`,
      "# Closeout\n\n## Summary\n\nP12 review dispatch read ratchet.\n\n" +
        "## Verification\n\nChecked artifact.\n\n## Residual Risk\n\nNone.\n\n" +
        "## Same Mechanism Elsewhere\n\nNone.\n",
    );
    assert.equal(
      (await fixture.edgeTask("node-one", { kind: "task-submit", taskId: created.taskId, executionId })).ok,
      true,
    );
    assert.equal((await fixture.edgeDocSync("node-one")).ok, true);

    const config = fixture.channel("node-one");
    const runtime = openFleetEdgeRuntime({
      readBinding: () => fixture.owners.binding("node-one"),
      readAccessToken: fixture.owners.readAccessToken("node-one"),
      controlBinding: () => fixture.owners.binding("node-one"),
      resolveLocation: () => ({ ...config, method: "repo.agentRuntime.spawn", action: {} }),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "p12-review-user"),
        daemonId: "p12-review-daemon",
        endpoint: path.join(fixture.root, "p12-review.sock"),
      },
      ports: scheduleRuntimePorts(),
      launch: (_prepared, persistence) => {
        const proc = runtimeProcessFixture(t, persistence);
        let output: ((chunk: string) => void) | null = null;
        return {
          ...proc,
          onOutput: (listener) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            proc.onExit(listener);
            queueMicrotask(() => {
              output?.(
                `${JSON.stringify({ type: "thread.started", thread_id: "p12-review-thread" })}\n${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "reviewed" } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
              );
              proc.exit(0);
            });
          },
        };
      },
    });
    fixture.track(() => runtime.close());

    runtimeContextReadCalls = 0;
    const firstReview = await runtime.run("repo.agentRuntime.spawn", {
      taskId: created.taskId,
      executionId,
      role: "reviewer",
      runtimeInstanceId: definition.instanceId,
      cwd: { scope: "repo-root" },
      prompt: "Review the submitted cut.",
      dispatchKey: "p12-review-read-1",
    });
    assert.equal(firstReview.outcome, "applied", JSON.stringify(firstReview));
    assert.equal(
      runtimeContextReadCalls,
      1,
      "single edge review dispatch must issue strictly 1 WAN repo.tasks.runtimeContext.read, not 2",
    );

    // Negative control: a second distinct review dispatch must perform a fresh read (no stale cross-dispatch cache)
    // and reject a mismatched reviewTarget digest with review_cut_superseded.
    await assert.rejects(
      runtime.run("repo.agentRuntime.spawn", {
        taskId: created.taskId,
        executionId,
        role: "reviewer",
        reviewTarget: {
          kind: "task",
          taskId: created.taskId,
          executionId,
          digest: `sha256:${"0".repeat(64)}`,
        },
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Review stale cut digest.",
        dispatchKey: "p12-review-read-stale-digest",
      }),
      { code: "review_cut_superseded" },
    );
    assert.equal(
      runtimeContextReadCalls,
      2,
      "each distinct review dispatch must read fresh runtimeContext from center without cross-dispatch stale caching",
    );
  },
);
