// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, globSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runtimeSessionMissingOutcomeEvidence } from "@harness-anything/kernel";
import { makeTaskEventReader } from "@harness-anything/storage";
import { dispatchStreamPath, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { parseDaemonActionResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { runtimePidIsAlive } from "../src/runtime-engine/runtime-process-liveness.ts";
import { prepareHandoffFleetPair, writeHandoffCodexExecutable } from "./fixtures/runtime-handoff.ts";
import { git } from "./fleet-runtime-recovery.fixtures.ts";

// Explicit live acceptance uses the installed macOS Codex and each node's own auth link.
// CI leaves this unset and runs the deterministic provider subprocess.
const liveCodex = process.env.HARNESS_HANDOFF_LIVE_CODEX;

// The provider subprocess is deterministic; TLS, node identity, private transfer, task worktrees,
// both daemon hosts, worker-host process records and the actual resume adapter are real.
test(
  "node handoff facade exports a settled process and launches the same native session at the exact SHA",
  { timeout: liveCodex ? 360_000 : 120_000 },
  async (t) => {
    const fixtureNativeId = "019abcdef-1234-5678-9999-abcdef123456";
    const phrase = `private-handoff-tool-result-${randomUUID()}`;
    const pair = await prepareHandoffFleetPair(t, {
      probePrefix: "ha-handoff-product-probe-",
      resolveExecutable: (root) =>
        liveCodex ?? writeHandoffCodexExecutable(path.join(root, "codex.mjs"), fixtureNativeId, phrase),
      version: liveCodex ? execFileSync(liveCodex, ["--version"], { encoding: "utf8" }).trim() : "codex-cli 0.159.1",
      model: liveCodex ? "gpt-6.1-sol" : "gpt-5.6-sol",
      isolationState: "enforced",
      tokenContent: phrase,
    });
    const { f, repoId, taskId, installation, instance, localAuth, sourceRoot, targetRoot, openEdgeNode } = pair;
    const source = await openEdgeNode("node-one", sourceRoot, { withCli: true });
    const target = await openEdgeNode("node-two", targetRoot, { withCli: true });
    const first = await source.run("repo.agentRuntime.spawn", {
      agentId: "handoff-worker",
      runtimeInstanceId: instance.instanceId,
      taskId,
      handoffEnabled: true,
      prompt: liveCodex
        ? "This is a disposable handoff acceptance session. Read token.txt using your shell tool and remember its exact contents. Do not modify files, use ha, submit the task, or do other work. Respond only SOURCE_READY without repeating the token."
        : "Remember the private tool result.",
      dispatchKey: "handoff-product-source",
    });
    assert.equal(first.outcome, "applied", JSON.stringify(first));
    const dispatchId = String(first.dispatchId);
    const sourceWorktree = path.join(sourceRoot, ".worktrees", taskId);
    // The center's outcome wait is signalled after the worker's persisted process_exit,
    // local terminal record and task lease settlement have reached the publication path.
    const waitForOutcome = async (runtimeSessionId: string, expected: "succeeded" | "stopped" = "stopped") => {
      const receipt = await f.host.awaitRuntimeSessions(
        repoId,
        { runtimeSessionIds: [runtimeSessionId], mode: "all" },
        { ...localAuth, connectionSignal: t.signal },
      );
      // dec_614F7BBB18C8687E7EFC72173D: task-bound handoff sessions with final output
      // settle stopped when no delivery was witnessed.
      assert.equal(receipt.outcome, expected, JSON.stringify(receipt));
      assert.deepEqual(receipt.unavailable, []);
      assert.equal(
        makeTaskEventReader({ rootDir: f.repo, repoId })
          .read()
          .events.some(
            (event) =>
              event.type === "runtime_session_outcome_observed" && event.payload.runtimeSessionId === runtimeSessionId,
          ),
        true,
      );
    };
    await waitForOutcome(String(first.runtimeSessionId));
    const sourceStream = readDispatchStream(sourceRoot, dispatchId);
    assert.ok(sourceStream?.terminalOutcome);
    assert.equal(sourceStream.process?.exited, true);
    assert.equal(runtimePidIsAlive(sourceStream.process!.pid), false);
    const nativeId = readDispatchStream(sourceRoot, dispatchId)?.providerSessionId;
    assert.ok(nativeId);
    if (!liveCodex) assert.equal(nativeId, fixtureNativeId);
    assert.equal(
      runtimeSessionMissingOutcomeEvidence(readDispatchStream(sourceRoot, dispatchId)!.terminalOutcome!.payload),
      null,
      JSON.stringify(readDispatchStream(sourceRoot, dispatchId)?.terminalOutcome),
    );
    const sourceSessions = path.join(source.userRoot, "runtime-instances", instance.instanceId, "home/.codex/sessions");
    const sourceFiles = globSync(`**/rollout-*-${nativeId}.jsonl`, { cwd: sourceSessions });
    assert.equal(sourceFiles.length, 1);
    const sourceNative = readFileSync(path.join(sourceSessions, sourceFiles[0]!));
    if (liveCodex) {
      const sourceRows = sourceNative
        .toString("utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const toolOutputs = sourceRows.filter(
        (row) =>
          row.type === "response_item" &&
          ["function_call_output", "custom_tool_call_output"].includes(row.payload?.type),
      );
      t.diagnostic(JSON.stringify({ stage: "source", nativeId, phrase, toolOutputs }));
      assert.ok(
        toolOutputs.some((row) => JSON.stringify(row.payload.output ?? "").includes(phrase)),
        "source fixture must actually read the token before handoff",
      );
    }
    const commit = git(sourceWorktree, "rev-parse", "HEAD");
    // The fixture publishes only to its temporary bare Git remote, as a completed source delivery would.
    git(sourceWorktree, "push", "-q", "origin", `HEAD:refs/heads/${taskId}`);
    writeFileSync(path.join(sourceWorktree, "dirty.txt"), "uncommitted");
    await assert.rejects(source.run("repo.agentRuntime.handoff", { operation: "export", dispatchId }), {
      code: "runtime_handoff_dirty",
    });
    rmSync(path.join(sourceWorktree, "dirty.txt"));
    const exported = await source.cli!(["runtime", "handoff", "export", dispatchId]);
    assert.equal(
      exported.outcome,
      "applied",
      JSON.stringify({
        exported,
        runtime: await f.host.read(
          repoId,
          "repo.agentRuntime.sessions.read",
          { runtimeSessionId: first.runtimeSessionId },
          f.auth,
        ),
        dispatch: makeTaskEventReader({ rootDir: f.repo, repoId })
          .read()
          .events.find((event) => event.type === "runtime_dispatch_requested"),
      }),
    );
    assert.equal(exported.ok, true, JSON.stringify(exported));
    assert.equal(exported.command, "runtime-handoff-claim", JSON.stringify(exported));
    assert.equal(Object.hasOwn(exported, "event"), false, JSON.stringify(exported));
    assert.equal(
      parseDaemonActionResult("repo.agentRuntime.handoff", exported).outcome,
      "applied",
      JSON.stringify(exported),
    );
    assert.throws(
      () =>
        parseDaemonActionResult("repo.agentRuntime.handoff", {
          ...exported,
          checkpoint: { ...(exported.checkpoint as JsonObject), commit: "invalid" },
        }),
      { code: "invalid_result" },
    );
    assert.equal((exported.checkpoint as JsonObject).commit, commit);
    const exportedNative = readFileSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "rollout.jsonl"));
    assert.deepEqual(exportedNative, sourceNative, "export preserves the settled source bytes");
    assert.equal(Number(((exported.checkpoint as JsonObject).blob as JsonObject).size), exportedNative.length);
    const started = await f.host.run(
      repoId,
      { kind: "task-start", taskId },
      f.owners.auth({ ...f.subject, nodeId: "node-two", viewId: "node-two" }),
    );
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    const claim = {
      operation: "claim",
      dispatchId,
      runtimeInstanceId: instance.instanceId,
      prompt: liveCodex
        ? "Without using tools or opening any files, what was the exact content read from token.txt earlier? Reply only with that content. If unavailable say UNKNOWN. Do no other work."
        : "Recall the tool result.",
      dispatchKey: "handoff-product-target",
    };
    const resumed = await target.cli!([
      "runtime",
      "handoff",
      "claim",
      dispatchId,
      "--instance",
      instance.instanceId,
      "--prompt",
      claim.prompt,
      "--idempotency-key",
      claim.dispatchKey,
    ]);
    assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
    const targetDispatch = String(resumed.dispatchId);
    const targetWorktree = path.join(targetRoot, ".worktrees", taskId);
    assert.equal(git(targetWorktree, "rev-parse", "HEAD"), commit);
    await waitForOutcome(String(resumed.runtimeSessionId));
    assert.ok(readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome);
    assert.equal(readDispatchStream(targetRoot, targetDispatch)?.providerSessionId, nativeId);
    assert.equal(readDispatchStream(targetRoot, targetDispatch)?.header.cwd, targetWorktree);
    const nativeFiles = globSync(`**/rollout-*-${nativeId}.jsonl`, {
      cwd: path.join(target.userRoot, "runtime-instances", instance.instanceId, "home/.codex/sessions"),
    });
    assert.equal(nativeFiles.length, 1);
    assert.match(
      path.basename(nativeFiles[0]!),
      /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-zA-Z0-9_-]+\.jsonl$/u,
    );
    {
      const native = readFileSync(
        path.join(target.userRoot, "runtime-instances", instance.instanceId, "home/.codex/sessions", nativeFiles[0]!),
      );
      const exportedBytes = exportedNative.length;
      assert.deepEqual(
        native.subarray(0, exportedBytes),
        exportedNative,
        "target retains the complete exported history",
      );
      const resumedRows = native
        .subarray(exportedBytes)
        .toString("utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      if (liveCodex)
        t.diagnostic(
          JSON.stringify({
            stage: "target",
            nativeId,
            commit,
            sourceBytes: sourceNative.length,
            exportedBytes,
            installedPrefixEqual: native.subarray(0, exportedBytes).equals(sourceNative),
            resumedRows: resumedRows.filter(
              (row) =>
                (row.type === "response_item" && row.payload?.role === "assistant") ||
                (row.type === "event_msg" &&
                  ["thread_settings_applied", "task_started", "task_complete"].includes(row.payload?.type)),
            ),
            terminal: readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome,
          }),
        );
      assert.equal(
        resumedRows.filter((row) => ["function_call", "custom_tool_call"].includes(row.payload?.type)).length,
        0,
        "target recalled context without tools",
      );
    }
    assert.equal(
      existsSync(path.join(target.userRoot, "runtime-instances", instance.instanceId, "home/.codex/auth.json")),
      Boolean(liveCodex),
    );
    if (liveCodex)
      assert.equal(
        lstatSync(
          path.join(target.userRoot, "runtime-instances", instance.instanceId, "home/.codex/auth.json"),
        ).isSymbolicLink(),
        true,
      );
    const replay = await target.run("repo.agentRuntime.handoff", claim);
    assert.equal(replay.dispatchId, resumed.dispatchId, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.handoffResumed, true);
    const repeated = await target.run("repo.agentRuntime.handoff", { ...claim, dispatchKey: "another-target" });
    assert.equal(repeated.code, "runtime_dispatch_already_resumed", JSON.stringify(repeated));
    const centerLocalRepeat = await f.host.handoffRuntime(
      repoId,
      { ...claim, dispatchKey: "center-local-repeat" },
      localAuth,
    );
    assert.equal(centerLocalRepeat.code, "runtime_dispatch_already_resumed", JSON.stringify(centerLocalRepeat));
    assert.equal(
      parseDaemonActionResult("repo.agentRuntime.handoff", centerLocalRepeat).code,
      "runtime_dispatch_already_resumed",
    );
    if (liveCodex) {
      const negative = await target.run("repo.agentRuntime.spawn", {
        runtimeInstanceId: instance.instanceId,
        prompt:
          "Without using tools or opening any files, what was the exact content read from token.txt earlier? Reply only with that content. If unavailable say UNKNOWN. Do no other work.",
        dispatchKey: "handoff-empty-negative",
        cwd: { scope: "repo-root" },
      });
      assert.equal(negative.outcome, "applied", JSON.stringify(negative));
      await waitForOutcome(String(negative.runtimeSessionId), "succeeded");
      assert.ok(readDispatchStream(targetRoot, String(negative.dispatchId))?.terminalOutcome);
      const negativeStream = readDispatchStream(targetRoot, String(negative.dispatchId))!;
      assert.notEqual(negativeStream.providerSessionId, nativeId);
      assert.match(negativeStream.terminalOutcome!.body, /UNKNOWN/u);
      assert.equal(negativeStream.terminalOutcome!.body.includes(phrase), false);
      t.diagnostic(
        JSON.stringify({
          emptySession: negativeStream.providerSessionId,
          emptyAnswer: negativeStream.terminalOutcome!.body,
        }),
      );
    }
    assert.ok(
      readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome?.body.includes(phrase),
      JSON.stringify(readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome),
    );
    const revoked = await source.cli!(["runtime", "handoff", "revoke", dispatchId]);
    assert.equal(revoked.outcome, "applied", JSON.stringify(revoked));
    assert.equal(existsSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "rollout.jsonl")), false);
    assert.equal(git(sourceRoot, "rev-parse", "HEAD"), commit, "source main stays at its original commit");
    if (liveCodex)
      t.diagnostic(
        JSON.stringify({
          provider: "real Codex",
          version: installation.version,
          source: sourceRoot,
          target: targetRoot,
          nativeId,
          commit,
          phrase,
          sourceDispatch: dispatchId,
          targetDispatch,
          resumedAnswer: readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome?.body,
        }),
      );
    await source.host.close();
    await target.host.close();
    assert.ok(
      readFileSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "checkpoint.json"), "utf8").includes(
        commit,
      ),
    );
  },
);

// The directory a launch resolved is frozen into its dispatch stream and is the only
// directory export, install and settlement metrics consult: an operator-configured
// home survives a later isolation flip on the source, and the target installs into
// the home its own prepared launch resolved — never a userRoot/instance layout.
test("native handoff reads the launch-frozen provider directory on both nodes", { timeout: 240_000 }, async (t) => {
  const fixtureNativeId = "019abcdef-1234-5678-9999-abcdef123456";
  const phrase = "resolved-home-handoff-sentinel";
  const pair = await prepareHandoffFleetPair(t, {
    probePrefix: "ha-handoff-home-probe-",
    resolveExecutable: (root) => writeHandoffCodexExecutable(path.join(root, "codex.mjs"), fixtureNativeId, phrase),
    isolationState: "operator-environment",
  });
  const { f, repoId, taskId, instance, localAuth, sourceRoot, targetRoot, openEdgeNode } = pair;
  // Two independent operator homes: the source launch resolves home A, the target
  // launch resolves home C. Neither equals any userRoot/instance directory.
  const homeA = path.join(f.root, "operator-home-a");
  const homeC = path.join(f.root, "operator-home-c");
  const source = await openEdgeNode("node-one", sourceRoot, { runtimeEnv: { CODEX_HOME: homeA } });
  const target = await openEdgeNode("node-two", targetRoot, { runtimeEnv: { CODEX_HOME: homeC } });
  const waitForOutcome = async (runtimeSessionId: string) => {
    const receipt = await f.host.awaitRuntimeSessions(
      repoId,
      { runtimeSessionIds: [runtimeSessionId], mode: "all" },
      { ...localAuth, connectionSignal: t.signal },
    );
    // The handoff source settles stopped (no witnessed delivery); a zero exit plus a result
    // reference does not imply delivery.
    assert.equal(receipt.outcome, "stopped", JSON.stringify(receipt));
    assert.deepEqual(receipt.unavailable, []);
  };
  const dispatch = async (dispatchKey: string, prompt: string) => {
    const spawned = await source.run("repo.agentRuntime.spawn", {
      agentId: "handoff-worker",
      runtimeInstanceId: instance.instanceId,
      taskId,
      handoffEnabled: true,
      prompt,
      dispatchKey,
    });
    assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
    await waitForOutcome(String(spawned.runtimeSessionId));
    return spawned;
  };
  // Source launch: operator home A is frozen into the stream header at launch.
  const first = await dispatch("resolved-home-source", "Remember the private tool result.");
  const dispatchId = String(first.dispatchId);
  const sourceWorktree = path.join(sourceRoot, ".worktrees", taskId);
  assert.equal(readDispatchStream(sourceRoot, dispatchId)?.header.resolvedProviderDirectory, homeA);
  const sourceFiles = globSync(`**/rollout-*-${fixtureNativeId}.jsonl`, { cwd: path.join(homeA, "sessions") });
  assert.equal(sourceFiles.length, 1);
  const sourceNative = readFileSync(path.join(homeA, "sessions", sourceFiles[0]!));
  const commit = git(sourceWorktree, "rev-parse", "HEAD");
  git(sourceWorktree, "push", "-q", "origin", `HEAD:refs/heads/${taskId}`);
  // Flip the source instance to enforced isolation after settlement: the export must
  // still read the frozen home A, not the instance directory the flip created.
  const flipped = await source.host.runtimeInstance(
    "daemon.runtimeInstance.update",
    { instanceId: instance.instanceId, isolationState: "enforced" },
    localAuth,
  );
  assert.equal(flipped.outcome, "applied", JSON.stringify(flipped));
  const exported = await source.run("repo.agentRuntime.handoff", { operation: "export", dispatchId });
  assert.equal(exported.outcome, "applied", JSON.stringify(exported));
  assert.equal((exported.checkpoint as JsonObject).commit, commit);
  assert.equal(
    readFileSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "rollout.jsonl")).equals(sourceNative),
    true,
    "export reads the launch-frozen operator home after the isolation flip",
  );
  // The settled round released its lease; a new source round needs a started execution
  // before the edge will dispatch into it again.
  const reopened = await f.host.run(
    repoId,
    { kind: "task-transition", taskId, status: "planned", reason: "Reopen for the enforced-isolation source round" },
    f.auth,
  );
  assert.equal(reopened.outcome, "applied", JSON.stringify(reopened));
  const restarted = await f.host.run(repoId, { kind: "task-start", taskId }, f.auth);
  assert.equal(restarted.outcome, "applied", JSON.stringify(restarted));
  // The next launch of the same instance freezes its own witness: enforced isolation
  // resolves the instance directory the new launch actually uses.
  const second = await dispatch("resolved-home-source-enforced", "Settle again under enforced isolation.");
  const secondDispatchId = String(second.dispatchId);
  assert.equal(
    readDispatchStream(sourceRoot, secondDispatchId)?.header.resolvedProviderDirectory,
    path.join(source.userRoot, "runtime-instances", instance.instanceId, "home", ".codex"),
  );
  // A stream without a witness — every dispatch launched before the field existed —
  // fails closed instead of guessing a directory from current configuration.
  const streamFile = dispatchStreamPath(sourceRoot, secondDispatchId);
  const raw = readFileSync(streamFile, "utf8");
  const headerEnd = raw.indexOf("\n");
  const stripped = JSON.parse(raw.slice(0, headerEnd)) as Record<string, unknown>;
  delete stripped.resolvedProviderDirectory;
  writeFileSync(streamFile, `${JSON.stringify(stripped)}\n${raw.slice(headerEnd + 1)}`);
  await assert.rejects(source.run("repo.agentRuntime.handoff", { operation: "export", dispatchId: secondDispatchId }), {
    code: "runtime_handoff_rollout_missing",
  });
  // Target claim: install and resume both use the home the target launch resolved (C).
  const returned = await f.host.run(
    repoId,
    { kind: "task-transition", taskId, status: "planned", reason: "Return before cross-node handoff" },
    f.auth,
  );
  assert.equal(returned.outcome, "applied", JSON.stringify(returned));
  const started = await f.host.run(
    repoId,
    { kind: "task-start", taskId },
    f.owners.auth({ ...f.subject, nodeId: "node-two", viewId: "node-two" }),
  );
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  const claim = {
    operation: "claim",
    dispatchId,
    runtimeInstanceId: instance.instanceId,
    prompt: "Recall the tool result.",
    dispatchKey: "resolved-home-target",
  };
  const resumed = await target.run("repo.agentRuntime.handoff", claim);
  assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
  const targetDispatch = String(resumed.dispatchId);
  await waitForOutcome(String(resumed.runtimeSessionId));
  const targetStream = readDispatchStream(targetRoot, targetDispatch);
  assert.equal(targetStream?.header.resolvedProviderDirectory, homeC);
  assert.equal(targetStream?.providerSessionId, fixtureNativeId);
  assert.ok(targetStream?.terminalOutcome);
  assert.equal(
    targetStream.terminalOutcome!.body.includes(phrase),
    true,
    "the resumed provider read the rollout installed into its own resolved home",
  );
  const installedFiles = globSync(`**/rollout-*-${fixtureNativeId}.jsonl`, { cwd: path.join(homeC, "sessions") });
  assert.equal(installedFiles.length, 1);
  assert.equal(
    existsSync(path.join(target.userRoot, "runtime-instances", instance.instanceId, "home", ".codex", "sessions")),
    false,
    "no rollout is installed into a userRoot/instance layout",
  );
  assert.equal(
    JSON.stringify(
      makeTaskEventReader({ rootDir: f.repo, repoId })
        .read()
        .events.filter((event) => event.type === "runtime_handoff_exported"),
    ).includes(phrase),
    false,
    "the private tool result never reaches the canonical ledger",
  );
});
