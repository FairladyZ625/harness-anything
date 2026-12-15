// harness-test-tier: integration
import { waitForDurableValue } from "../../../tools/fixtures/event-arrival.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTaskEventReader } from "@harness-anything/storage";
import { submissionDigest } from "@harness-anything/kernel";

import { openFleetEdgeRuntime } from "../src/daemon-host/fleet-edge-runtime.ts";
import { readFleetOperationalClient } from "../src/daemon-host/fleet/peer.ts";
import { openNodeAutoDispatchLoop, parseNodeAutoDispatchSnapshot } from "../src/daemon-host/node-auto-dispatch.ts";
import { dualSyncFixture, ledgerRevision } from "./fleet-dual-sync.fixture.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { scheduleRuntimePorts, definition } from "./schedule-actions.fixtures.ts";
import * as fleetSubmitReviewCases from "./fleet-submit-review.cases.ts";

test(
  "edge settlement registers its carried review through the center before terminal outcome",
  { timeout: 90_000 },
  async (t) => {
    const fixture = await dualSyncFixture(scheduleRuntimePorts().runtimeInstances());
    t.after(() => fixture.close());
    const created = await fixture.createTask(
        "node-one",
        "task-edge-review-recovery",
        "Edge review recovery",
        "docs-task",
      ),
      executionId = "execution-edge-review-recovery",
      started = await fixture.edgeTask("node-one", { kind: "task-start", taskId: created.taskId, executionId });
    assert.equal(started.ok, true, JSON.stringify(started));
    writeFileSync(path.join(fixture.repo, "verification.md"), "Verified the center submitted cut.\n");
    const artifact = await fixture.centerRun({
      kind: "task-artifact-add",
      taskId: created.taskId,
      source: "verification.md",
      destination: "verification.md",
    });
    assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
    await fixture.waitPublished(String(artifact.opId));
    assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
    fixture.writeWorktree(
      "node-one",
      `${created.packagePath}/closeout.md`,
      "# Closeout\n\n## Summary\n\nSubmitted edge review recovery cut.\n\n" +
        "## Verification\n\nChecked the task artifact.\n\n## Residual Risk\n\nNone.\n\n" +
        "## Same Mechanism Elsewhere\n\nFleet review recovery.\n",
    );
    const submitted = await fixture.edgeTask("node-one", { kind: "task-submit", taskId: created.taskId, executionId });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    assert.equal((await fixture.edgeDocSync("node-one")).ok, true);

    const config = fixture.channel("node-one"),
      launched: { readonly output: (chunk: string) => void; readonly exit: (code: number | null) => void }[] = [];
    const runtime = openFleetEdgeRuntime({
      readBinding: () => fixture.owners.binding("node-one"),
      readAccessToken: fixture.owners.readAccessToken("node-one"),
      controlBinding: () => fixture.owners.binding("node-one"),
      resolveLocation: () => ({ ...config, method: "repo.agentRuntime.spawn", action: {} }),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "edge-user"),
        daemonId: "edge-review-recovery",
        endpoint: path.join(fixture.root, "edge-review-recovery.sock"),
      },
      ports: scheduleRuntimePorts(),
      launch: (_prepared, persistence) => {
        let output: ((chunk: string) => void) | null = null,
          exit: ((code: number | null) => void) | null = null;
        const launchedProcess = {
          output: (chunk: string) => output?.(chunk),
          exit: (code: number | null) => exit?.(code),
        };
        launched.push(launchedProcess);
        const pid = syntheticStoppedPid(launched.length);
        recordStoppedFixtureContainment(persistence, pid);
        return {
          pid,
          onOutput: (listener: (chunk: string) => void) => {
            output = listener;
          },
          onErrorOutput: () => undefined,
          onExit: (listener: (code: number | null) => void) => {
            exit = listener;
          },
          terminate: () => undefined,
        };
      },
    });
    fixture.track(() => runtime.close());
    const spawned = await runtime.run("repo.agentRuntime.spawn", {
      taskId: created.taskId,
      role: "reviewer",
      runtimeInstanceId: definition.instanceId,
      cwd: { scope: "repo-root" },
      prompt: "Review the submitted cut.",
      dispatchKey: "edge-review-recovery",
    });
    assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
    const dispatchId = String(spawned.dispatchId),
      runtimeSessionId = String(spawned.runtimeSessionId),
      reportPath = `${created.packagePath}/artifacts/reports/${dispatchId}.md`;
    fixture.writeWorktree("node-one", reportPath, "# Review\n\nVerified the submitted cut from the edge.\n");
    fixture.writeWorktree(
      "node-one",
      reportPath.replace(/\.md$/u, ".json"),
      JSON.stringify({
        verdict: "approved",
        reason: "Verified the submitted cut from the edge.",
        evidenceChecked: ["submitted execution", "closeout.md"],
        findings: [],
      }),
    );
    const recordedBefore = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo })
      .read()
      .events.filter(
        (event) => event.type === "review_recorded" && event.payload.review.reviewId === `review-${dispatchId}`,
      );
    assert.equal(recordedBefore.length, 0, "the test must begin settlement with no canonical Review");
    const provider = launched.at(-1)!;
    provider.output(`${JSON.stringify({ type: "thread.started", thread_id: "edge-review-provider" })}\n`);
    provider.output(
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Review completed." } })}\n`,
    );
    provider.output(`${JSON.stringify({ type: "turn.completed", usage: {} })}\n`);
    provider.exit(0);

    // The daemon-side parked wait is the settlement event: it returns when the center records the
    // session's terminal outcome, so the ledger read below cannot miss the append it waits for.
    await fixture.awaitRuntimeSessions([runtimeSessionId]);
    const events = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo }).read().events,
      review = events.find(
        (event) => event.type === "review_recorded" && event.payload.review.reviewId === `review-${dispatchId}`,
      ),
      terminal = events.find(
        (event) =>
          event.type === "runtime_session_outcome_observed" && event.payload.runtimeSessionId === runtimeSessionId,
      );
    assert.ok(review?.type === "review_recorded");
    assert.ok(terminal?.type === "runtime_session_outcome_observed");
    assert.equal(review.payload.review.actor.executor?.id, `runtime-session:${runtimeSessionId}`);
    assert.deepEqual(review.source, { kind: "node", nodeId: "node-one" });
    const submittedEvent = events.find(
      (event) => event.type === "execution_submitted" && event.payload.execution.executionId === executionId,
    );
    assert.ok(submittedEvent?.type === "execution_submitted" && submittedEvent.payload.execution.submission);
    assert.equal(review.payload.review.submissionDigest, submissionDigest(submittedEvent.payload.execution.submission));
    assert.ok(
      review.workspaceRevision < terminal.workspaceRevision,
      "the canonical Review must precede terminal outcome",
    );
    assert.equal(terminal.payload.outcome, "succeeded");
    assert.equal(
      readFileSync(path.join(fixture.repo, "harness", reportPath), "utf8"),
      "# Review\n\nVerified the submitted cut from the edge.\n",
    );
    assert.equal(
      JSON.parse(readFileSync(path.join(fixture.repo, "harness", reportPath.replace(/\.md$/u, ".json")), "utf8"))
        .verdict,
      "approved",
      "review settlement accepts the JSON packet together with its Markdown report",
    );
  },
);

test(
  "center leaves a node review pending and only the matching edge loop spawns it",
  { timeout: 90_000 },
  async (t) => {
    const fixture = await dualSyncFixture(scheduleRuntimePorts().runtimeInstances(), {
      runtimeDiscover: () => [
        {
          installationId: definition.installationId,
          kindId: definition.kindId,
          executablePath: "/opt/test/codex",
          version: "1.0.0",
          observedAt: "2026-08-26T00:00:00.000Z",
        },
      ],
    });
    t.after(() => fixture.close());
    await fixture.registerRuntimeInstance({
      instanceId: definition.instanceId,
      name: "Schedule Codex",
      kindId: definition.kindId,
      installationId: definition.installationId,
      providerId: definition.providerId,
      models: [definition.model],
      authMode: definition.authMode,
    });
    const installed = await fixture.centerRun({
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "fleet-reviewer",
        name: "Fleet reviewer",
        instructions: "Review the submitted cut.",
        runtimes: [{ type: "codex", model: definition.model }],
        role: "reviewer",
      },
    });
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    const alternateInstalled = await fixture.centerRun({
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "alternate-reviewer",
        name: "Alternate fleet reviewer",
        instructions: "Review the submitted cut as the explicitly selected reviewer.",
        runtimes: [{ type: "codex" }],
        role: "reviewer",
      },
    });
    assert.equal(alternateInstalled.outcome, "applied", JSON.stringify(alternateInstalled));
    const settings = await fixture.centerRun({
      kind: "settings-update",
      roles: { defaultReviewer: "fleet-reviewer" },
    });
    assert.equal(settings.outcome, "applied", JSON.stringify(settings));
    const created = await fixture.createTask(
      "node-one",
      "task-auto-dispatch-boundary",
      "Auto dispatch boundary",
      "docs-task",
    );
    const executionId = "execution-auto-dispatch-boundary";
    assert.equal(
      (await fixture.edgeTask("node-one", { kind: "task-start", taskId: created.taskId, executionId })).ok,
      true,
    );
    writeFileSync(path.join(fixture.repo, "verification.md"), "Verified node-bound review dispatch.\n");
    const artifact = await fixture.centerRun({
      kind: "task-artifact-add",
      taskId: created.taskId,
      source: "verification.md",
      destination: "verification.md",
    });
    assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
    await fixture.waitPublished(String(artifact.opId));
    assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
    fixture.writeWorktree(
      "node-one",
      `${created.packagePath}/closeout.md`,
      "# Closeout\n\n## Summary\n\nNode-bound review dispatch.\n\n## Verification\n\nChecked the artifact.\n\n## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nFleet review.\n",
    );
    const submitted = await fixture.edgeTask("node-one", { kind: "task-submit", taskId: created.taskId, executionId });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
    const channel = (nodeId: "node-one" | "node-two") => fixture.channel(nodeId),
      readCandidates = async (nodeId: "node-one" | "node-two") =>
        parseNodeAutoDispatchSnapshot(
          await readFleetOperationalClient({
            hostname: channel(nodeId).host,
            port: channel(nodeId).port,
            ca: readFileSync(channel(nodeId).caPath),
            servername: channel(nodeId).servername,
            nodeId: channel(nodeId).nodeId,
            credential: channel(nodeId).credential,
            repoId: channel(nodeId).repoId,
            readAccessToken: channel(nodeId).readAccessToken,
            method: "repo.tasks.autoDispatchCandidates",
            payload: {},
          }),
        ).candidates;
    let launchesOne = 0,
      launchesTwo = 0;
    const makeRuntime = (nodeId: "node-one" | "node-two") => {
      const config = channel(nodeId),
        daemonRoot = path.join(fixture.root, `${nodeId}-auto-dispatch`),
        runtime = openFleetEdgeRuntime({
          readBinding: () => fixture.owners.binding(nodeId),
          readAccessToken: fixture.owners.readAccessToken(nodeId),
          controlBinding: () => fixture.owners.binding(nodeId),
          resolveLocation: () => ({ ...config, method: "repo.agentRuntime.spawn", action: {} }),
          daemonGeneration: 1,
          daemonRoute: {
            userRoot: daemonRoot,
            daemonId: `${nodeId}-auto-dispatch`,
            endpoint: path.join(daemonRoot, "daemon.sock"),
          },
          ports: scheduleRuntimePorts(),
          launch: (_prepared, persistence) => {
            if (nodeId === "node-one") launchesOne += 1;
            else launchesTwo += 1;
            const pid = syntheticStoppedPid(launchesOne + launchesTwo);
            recordStoppedFixtureContainment(persistence, pid);
            return {
              pid,
              onOutput: () => undefined,
              onErrorOutput: () => undefined,
              onExit: () => undefined,
              terminate: () => undefined,
            };
          },
        });
      return runtime;
    };
    const nodeOneRuntime = makeRuntime("node-one"),
      nodeTwoRuntime = makeRuntime("node-two"),
      nodeOneLoop = openNodeAutoDispatchLoop({
        read: (_signal) => readCandidates("node-one"),
        spawn: async (candidate, signal) => {
          const result = await nodeOneRuntime.run("repo.agentRuntime.spawn", candidate.payload, signal);
          assert.equal(result.outcome, "applied", JSON.stringify(result));
        },
      }),
      nodeTwoLoop = openNodeAutoDispatchLoop({
        read: (_signal) => readCandidates("node-two"),
        spawn: async (candidate, signal) => {
          const result = await nodeTwoRuntime.run("repo.agentRuntime.spawn", candidate.payload, signal);
          assert.equal(result.outcome, "applied", JSON.stringify(result));
        },
      });
    fixture.track(async () => {
      await Promise.all([nodeOneLoop.close(), nodeTwoLoop.close()]);
      await Promise.all([nodeOneRuntime.close(), nodeTwoRuntime.close()]);
    });
    const before = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo })
      .read()
      .events.filter((event) => event.type === "runtime_dispatch_requested" && event.payload.taskId === created.taskId);
    assert.equal(before.filter((event) => event.payload.role === "reviewer").length, 0);
    const unavailable = await fixture.centerRun({
      kind: "task-dispatch-review",
      taskIds: [created.taskId],
      agentId: "missing-reviewer",
      runtimeInstanceId: definition.instanceId,
      model: definition.model,
      effort: "high",
      fast: true,
    });
    assert.equal(unavailable.outcome, "op_rejected", JSON.stringify(unavailable));
    assert.match(String(unavailable.rejectionExplanation), /not bundled or installed/u);
    const missingModel = await fixture.centerRun({
      kind: "task-dispatch-review",
      taskIds: [created.taskId],
      agentId: "alternate-reviewer",
      runtimeInstanceId: definition.instanceId,
      effort: "high",
    });
    assert.equal(missingModel.outcome, "op_rejected", JSON.stringify(missingModel));
    assert.match(String(missingModel.rejectionExplanation), /pass --model <model>/u);
    const defaultAfterUnavailable = (await readCandidates("node-one")).find(
      (candidate) => candidate.taskId === created.taskId,
    );
    assert.equal(defaultAfterUnavailable?.payload.agentId, "fleet-reviewer");
    const explicit = await fixture.centerRun({
      kind: "task-dispatch-review",
      taskIds: [created.taskId],
      agentId: "alternate-reviewer",
      runtimeInstanceId: definition.instanceId,
      model: definition.model,
      effort: "high",
      fast: true,
    });
    assert.equal(explicit.outcome, "pending", JSON.stringify(explicit));
    assert.equal(
      (explicit.dispatches as readonly Record<string, unknown>[] | undefined)?.[0]?.outcome,
      "pending",
      JSON.stringify(explicit),
    );
    const waiting = (await readCandidates("node-one")).find((candidate) => candidate.taskId === created.taskId);
    assert.equal(waiting?.kind, "review");
    assert.equal(waiting?.payload.agentId, "alternate-reviewer");
    // Without --to the dispatch stays on the remote implementation node, so the caller-scoped
    // instance name is never persisted into that node's queue: the edge resolves its own instance
    // for the agent. A same-node dispatch keeps the caller's --instance instead.
    assert.equal(waiting?.payload.runtimeInstanceId, undefined);
    assert.equal(waiting?.payload.model, definition.model);
    assert.equal(waiting?.payload.effort, "high");
    assert.equal(waiting?.payload.fast, true);
    await nodeTwoLoop.trigger("wrong-node");
    await nodeOneLoop.trigger("submit");
    await nodeOneLoop.trigger("duplicate-wake");
    assert.equal(launchesOne, 1);
    assert.equal(launchesTwo, 0);
    const inFlightReroute = await fixture.centerRun({
      kind: "task-dispatch-review",
      taskIds: [created.taskId],
      agentId: "fleet-reviewer",
      runtimeInstanceId: definition.instanceId,
      model: definition.model,
    });
    assert.equal(inFlightReroute.outcome, "op_rejected", JSON.stringify(inFlightReroute));
    assert.match(String(inFlightReroute.rejectionExplanation), /already holds review dispatch/u);
    assert.equal(launchesOne, 1, "an in-flight node review must reject a second explicit reviewer");
    const after = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo })
      .read()
      .events.filter((event) => event.type === "runtime_dispatch_requested" && event.payload.taskId === created.taskId);
    assert.equal(after.filter((event) => event.payload.role === "reviewer").length, 1);
    const reviewer = after.find(
      (event) => event.type === "runtime_dispatch_requested" && event.payload.role === "reviewer",
    );
    assert.deepEqual(reviewer?.source, { kind: "node", nodeId: "node-one" });
    assert.equal(reviewer?.payload.agentId, "alternate-reviewer");
    assert.equal(reviewer?.payload.instanceId, definition.instanceId);
    assert.equal(
      (reviewer?.payload.definitionSnapshot as { readonly model?: string } | undefined)?.model,
      definition.model,
    );
    assert.equal(
      (reviewer?.payload.definitionSnapshot as { readonly reasoningEffort?: string } | undefined)?.reasoningEffort,
      "high",
    );
    assert.equal((reviewer?.payload.definitionSnapshot as { readonly fast?: boolean } | undefined)?.fast, true);
  },
);

test(
  "concurrent edge task starts use distinct operation keys and preserve the center rejection",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await dualSyncFixture(scheduleRuntimePorts().runtimeInstances());
    t.after(() => fixture.close());
    const created = await fixture.createTask("node-one", "task-start-race", "Start race", "docs-task");
    const results = await Promise.all([
      fixture.edgeTask("node-one", { kind: "task-start", taskId: created.taskId }),
      fixture.edgeTask("node-one", { kind: "task-start", taskId: created.taskId }),
    ]);
    assert.equal(results.filter((result) => result.outcome === "applied").length, 1, JSON.stringify(results));
    assert.equal(
      results.filter((result) => result.outcome === "no_changes" && result.code === "no_changes").length,
      1,
      JSON.stringify(results),
    );
    assert.notEqual(results[0]!.opId, results[1]!.opId, "each edge request must have its own operation key");
  },
);

test(
  "edge reviewer binds each resubmitted canonical iteration and rejects historical explicit ids",
  { timeout: 90_000 },
  async (t) => {
    const fixture = await dualSyncFixture(scheduleRuntimePorts().runtimeInstances(), {
      runtimeDiscover: () => [
        {
          installationId: definition.installationId,
          kindId: definition.kindId,
          executablePath: "/opt/test/codex",
          version: "1.0.0",
          observedAt: "2026-08-26T00:00:00.000Z",
        },
      ],
    });
    t.after(() => fixture.close());
    await fixture.registerRuntimeInstance({
      instanceId: definition.instanceId,
      name: "Schedule Codex",
      kindId: definition.kindId,
      installationId: definition.installationId,
      providerId: definition.providerId,
      models: [definition.model],
      authMode: definition.authMode,
    });
    const installed = await fixture.centerRun({
      kind: "agent-install",
      declaration: {
        schema: "agent-declaration/v1",
        id: "fleet-reviewer",
        name: "Fleet reviewer",
        instructions: "Review the submitted cut.",
        runtimes: [{ type: "codex", model: definition.model }],
        role: "reviewer",
      },
    });
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    const reviewerSettings = await fixture.centerRun({
      kind: "settings-update",
      roles: { defaultReviewer: "fleet-reviewer" },
    });
    assert.equal(reviewerSettings.outcome, "applied", JSON.stringify(reviewerSettings));
    const created = await fixture.createTask("node-one", "task-rework", "Review rework", "docs-task");
    const readAutoDispatchCandidates = async (nodeId: "node-one" | "node-two") => {
      const channel = fixture.channel(nodeId);
      return parseNodeAutoDispatchSnapshot(
        await readFleetOperationalClient({
          hostname: channel.host,
          port: channel.port,
          ca: readFileSync(channel.caPath),
          servername: channel.servername,
          nodeId: channel.nodeId,
          credential: channel.credential,
          repoId: channel.repoId,
          readAccessToken: channel.readAccessToken,
          method: "repo.tasks.autoDispatchCandidates",
          payload: {},
        }),
      ).candidates;
    };
    const config = fixture.channel("node-one");
    let launches = 0;
    const launchedPrompts: string[] = [];
    const runtime = openFleetEdgeRuntime({
      readBinding: () => fixture.owners.binding("node-one"),
      readAccessToken: fixture.owners.readAccessToken("node-one"),
      controlBinding: () => fixture.owners.binding("node-one"),
      resolveLocation: () => ({ ...config, method: "repo.agentRuntime.spawn", action: {} }),
      daemonGeneration: 1,
      daemonRoute: {
        userRoot: path.join(fixture.root, "edge-user"),
        daemonId: "edge",
        endpoint: path.join(fixture.root, "edge.sock"),
      },
      ports: scheduleRuntimePorts(),
      launch: (prepared, persistence) => {
        launches += 1;
        launchedPrompts.push(prepared.prompt);
        const pid = syntheticStoppedPid(launches);
        recordStoppedFixtureContainment(persistence, pid);
        return {
          pid,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        };
      },
    });
    fixture.track(() => runtime.close());
    const spawn = (key: string, executionId?: string, role = "reviewer") =>
      runtime.run("repo.agentRuntime.spawn", {
        taskId: created.taskId,
        role,
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Review this submitted cut.",
        dispatchKey: key,
        ...(executionId === undefined ? {} : { executionId }),
      });
    const boundExecution = (dispatchId: unknown) => {
      const event = makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo })
        .read()
        .events.find((event) => event.type === "runtime_dispatch_requested" && event.payload.dispatchId === dispatchId);
      assert.ok(event && event.type === "runtime_dispatch_requested");
      return event.payload.executionId;
    };
    // A spawn receipt returns before the edge runtime's pending-work tail publishes the dispatch's
    // runtime_session_liveness_changed event, so a ledger sample taken straight after the receipt
    // still races that append. Wait for the discrete landed event instead of tolerating a drift.
    const waitLivenessPublished = async (runtimeSessionIds: readonly string[]): Promise<void> => {
      const live = () =>
        new Set(
          makeTaskEventReader({ repoId: "dual-repo", rootDir: fixture.repo })
            .read()
            .events.flatMap((event) =>
              event.type === "runtime_session_liveness_changed" && event.payload.liveness === "live"
                ? [event.payload.runtimeSessionId]
                : [],
            ),
        );
      await waitForDurableValue(() =>
        runtimeSessionIds.every((runtimeSessionId) => live().has(runtimeSessionId)) ? true : null,
      );
    };
    // A changes_requested review verdict reopens each rework round automatically
    // (dec_E369B861 CH3); the reviewer records under its own agent actor.
    const reviewAuth = {
      transportKind: "unix-socket" as const,
      unixSocketOwnerBoundary: {
        ownerUid: process.getuid?.() ?? 501,
        source: "unix-socket-filesystem-owner-boundary" as const,
      },
      sessionEnvironment: { HARNESS_ACTOR: "agent:fleet-reviewer" },
    };
    const recordVerdict = async (iteration: number, executionId: string, verdict: "approved" | "changes_requested") => {
      const stem = `rework-${iteration}`;
      mkdirSync(path.join(fixture.repo, "harness", created.packagePath, "artifacts", "reports"), { recursive: true });
      writeFileSync(
        path.join(fixture.repo, "harness", created.packagePath, "artifacts", "reports", `${stem}.md`),
        `# Review ${stem}\n\nEdge rework round verdict.\n`,
      );
      writeFileSync(
        path.join(fixture.repo, "harness", `${stem}.json`),
        JSON.stringify({
          verdict,
          reason: `Round ${iteration} verdict.`,
          evidenceChecked: ["closeout.md"],
          findings:
            verdict === "changes_requested"
              ? [{ findingId: "fixture-finding", blocking: true, text: "Fixture review requires another pass." }]
              : [],
          resolutions:
            iteration > 0
              ? [{ reviewId: `review-rework-${iteration - 1}`, findingId: "fixture-finding", resolution: "withdrawn" }]
              : [],
        }),
      );
      const reviewed = (await fixture.host.run(
        "dual-repo",
        {
          kind: "task-review-execution",
          taskId: created.taskId,
          executionId,
          reviewId: `review-${stem}`,
          fromFile: `harness/${stem}.json`,
        } as never,
        reviewAuth as never,
      )) as Record<string, unknown>;
      assert.equal(reviewed.outcome, "applied", JSON.stringify(reviewed).slice(0, 1200));
    };
    for (let iteration = 0; iteration < 3; iteration += 1) {
      const executionId = `execution-rework-${iteration}`;
      const started = await fixture.edgeTask("node-one", { kind: "task-start", taskId: created.taskId, executionId });
      assert.equal(started.ok, true, JSON.stringify(started));
      // Real artifacts and class-A submit cross TLS, not a fabricated task-show response.
      writeFileSync(path.join(fixture.repo, "verification.md"), `Verified iteration ${iteration}.\n`);
      const artifact = await fixture.centerRun({
        kind: "task-artifact-add",
        taskId: created.taskId,
        source: "verification.md",
        destination: `verification-${iteration}.md`,
      });
      assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
      await fixture.waitPublished(String(artifact.opId));
      assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
      fixture.writeWorktree(
        "node-one",
        `${created.packagePath}/closeout.md`,
        `# Closeout\n\n## Summary\n\nIteration ${iteration} delivery.\n\n## Verification\n\nChecked iteration ${iteration} artifact.\n\n## Residual Risk\n\nReal provider unverified.\n\n## Same Mechanism Elsewhere\n\nCanonical review selection.\n`,
      );
      if (iteration > 0) {
        const responded = await fixture.edgeTask("node-one", {
          kind: "task-respond-review",
          taskId: created.taskId,
          executionId,
          responses: [
            {
              reviewId: `review-rework-${iteration - 1}`,
              findingId: "fixture-finding",
              disposition: "rebut",
              rationale: `Iteration ${iteration} explains why the prior finding is not present in this cut.`,
            },
          ],
        });
        assert.equal(responded.ok, true, JSON.stringify(responded));
      }
      const submitted = await fixture.edgeTask("node-one", {
        kind: "task-submit",
        taskId: created.taskId,
        executionId,
      });
      assert.equal(submitted.ok, true, JSON.stringify(submitted));
      // The edge runtime answers from the resident replica after the center-side submit lands.
      assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
      const reviewCandidates = await readAutoDispatchCandidates("node-one"),
        otherNodeReviewCandidates = await readAutoDispatchCandidates("node-two"),
        reviewCandidate = reviewCandidates.find((candidate) => candidate.taskId === created.taskId);
      assert.equal(reviewCandidate?.kind, "review", JSON.stringify(reviewCandidates));
      assert.equal(reviewCandidate?.requiredNodeId, "node-one");
      assert.match(String(reviewCandidate?.payload.prompt), /Implementation node: node-one\. Reviewer node: node-one/u);
      assert.equal(
        otherNodeReviewCandidates.some((candidate) => candidate.taskId === created.taskId),
        false,
      );
      if (iteration === 0) {
        const explicit = await fixture.centerRun({
          kind: "task-dispatch-review",
          taskIds: [created.taskId],
          agentId: "fleet-reviewer",
          runtimeInstanceId: definition.instanceId,
          model: definition.model,
          effort: "high",
          fast: true,
        });
        assert.equal(explicit.outcome, "pending", JSON.stringify(explicit));
        assert.equal(
          (explicit.dispatches as readonly Record<string, unknown>[] | undefined)?.[0]?.outcome,
          "pending",
          JSON.stringify(explicit),
        );
        const pinned = (await readAutoDispatchCandidates("node-one")).find(
          (candidate) => candidate.taskId === created.taskId,
        );
        assert.equal(pinned?.kind, "review", JSON.stringify(pinned));
        assert.equal(pinned?.payload.agentId, "fleet-reviewer");
        // Center-run, untargeted: the reviewer runs on the remote implementation node, which
        // resolves its own instance, so the caller's --instance is not persisted there.
        assert.equal(pinned?.payload.runtimeInstanceId, undefined);
        assert.equal(pinned?.payload.model, definition.model);
        assert.equal(pinned?.payload.effort, "high");
        assert.equal(pinned?.payload.fast, true);
      }
      const reviewers: string[] = [];
      for (const explicit of [false, true]) {
        const result = await spawn(`review-${iteration}-${explicit}`, explicit ? executionId : undefined);
        assert.equal(result.outcome, "applied", JSON.stringify(result));
        assert.equal(boundExecution(result.dispatchId), executionId);
        reviewers.push(String(result.runtimeSessionId));
        assert.doesNotMatch(
          launchedPrompts.at(-1)!,
          /# Living Deliverable Protocol|最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实/u,
          "edge reviewer dispatches carry no worker delivery protocols",
        );
      }
      if (iteration === 1) {
        // A promptless reviewer derives its mission from the same mirrored package, but the
        // prior owner return belongs only to the implementation action.
        const derived = await runtime.run("repo.agentRuntime.spawn", {
          taskId: created.taskId,
          role: "reviewer",
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          dispatchKey: `derived-mission-${iteration}`,
        });
        assert.equal(derived.outcome, "applied", JSON.stringify(derived));
        // The derived dispatch is a third spawn in this iteration whose liveness append is
        // still queued behind the two explicit reviewer receipts; wait for it too.
        reviewers.push(String(derived.runtimeSessionId));
        const mission = launchedPrompts.at(-1)!;
        assert.doesNotMatch(mission, /# Owner rework instruction/u);
        assert.doesNotMatch(mission, /# Owner return for iteration 0/u);
        assert.doesNotMatch(mission, /Revise the delivery\./u);
        assert.doesNotMatch(
          mission,
          /# Living Deliverable Protocol|最终代码 commit 后先运行 `ha task submit <task-id>` 冻结交付事实/u,
        );
        assert.doesNotMatch(launchedPrompts[0]!, /# Owner rework instruction/u);
      }
      if (iteration > 0) {
        await waitLivenessPublished(reviewers);
        const before = ledgerRevision(fixture),
          launchCount = launches;
        await assert.rejects(spawn(`stale-${iteration}`, "execution-rework-0"), { code: "review_target_missing" });
        assert.equal(ledgerRevision(fixture), before);
        assert.equal(launches, launchCount);
      }
      // Below the budget the adverse verdict itself reopens the next round; the final round
      // approves and stays at the gate.
      await recordVerdict(iteration, executionId, iteration < 2 ? "changes_requested" : "approved");
      if (iteration < 2) {
        const reworkCandidates = await readAutoDispatchCandidates("node-one"),
          otherNodeReworkCandidates = await readAutoDispatchCandidates("node-two"),
          reworkCandidate = reworkCandidates.find((candidate) => candidate.taskId === created.taskId);
        assert.equal(reworkCandidate?.kind, "rework", JSON.stringify(reworkCandidates));
        assert.equal(reworkCandidate?.requiredNodeId, "node-one");
        assert.equal(
          otherNodeReworkCandidates.some((candidate) => candidate.taskId === created.taskId),
          false,
        );
      } else {
        const afterApprovalOne = await readAutoDispatchCandidates("node-one"),
          afterApprovalTwo = await readAutoDispatchCandidates("node-two");
        assert.equal(
          afterApprovalOne.some((candidate) => candidate.taskId === created.taskId),
          false,
          JSON.stringify(afterApprovalOne),
        );
        assert.equal(
          afterApprovalTwo.some((candidate) => candidate.taskId === created.taskId),
          false,
          JSON.stringify(afterApprovalTwo),
        );
      }
      assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
    }
    // No held implementation lease remains after submission.
    await assert.rejects(spawn("implementation", undefined, "implementation"), { code: "execution_missing" });
    assert.equal(launches, 7);
  },
);

test("an explicit --to target routes the review to the healthy node only", { timeout: 90_000 }, async (t) => {
  const fixture = await dualSyncFixture(scheduleRuntimePorts().runtimeInstances(), {
    runtimeDiscover: () => [
      {
        installationId: definition.installationId,
        kindId: definition.kindId,
        executablePath: "/opt/test/codex",
        version: "1.0.0",
        observedAt: "2026-08-26T00:00:00.000Z",
      },
    ],
  });
  t.after(() => fixture.close());
  await fixture.registerRuntimeInstance({
    instanceId: definition.instanceId,
    name: "Schedule Codex",
    kindId: definition.kindId,
    installationId: definition.installationId,
    providerId: definition.providerId,
    models: [definition.model],
    authMode: definition.authMode,
  });
  const installed = await fixture.centerRun({
    kind: "agent-install",
    declaration: {
      schema: "agent-declaration/v1",
      id: "fleet-reviewer",
      name: "Fleet reviewer",
      instructions: "Review the submitted cut.",
      runtimes: [{ type: "codex", model: definition.model }],
      role: "reviewer",
    },
  });
  assert.equal(installed.outcome, "applied", JSON.stringify(installed));
  const settings = await fixture.centerRun({
    kind: "settings-update",
    roles: { defaultReviewer: "fleet-reviewer" },
  });
  assert.equal(settings.outcome, "applied", JSON.stringify(settings));
  const created = await fixture.createTask("node-one", "task-cross-node-review", "Cross-node review", "docs-task"),
    executionId = "execution-cross-node-review",
    started = await fixture.edgeTask("node-one", { kind: "task-start", taskId: created.taskId, executionId });
  assert.equal(started.ok, true, JSON.stringify(started));
  writeFileSync(path.join(fixture.repo, "verification.md"), "Verified the cross-node review cut.\n");
  const artifact = await fixture.centerRun({
    kind: "task-artifact-add",
    taskId: created.taskId,
    source: "verification.md",
    destination: "verification.md",
  });
  assert.equal(artifact.outcome, "applied", JSON.stringify(artifact));
  await fixture.waitPublished(String(artifact.opId));
  assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
  fixture.writeWorktree(
    "node-one",
    `${created.packagePath}/closeout.md`,
    "# Closeout\n\n## Summary\n\nCross-node review routing cut.\n\n## Verification\n\nChecked the task artifact.\n\n" +
      "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nCross-node review routing.\n",
  );
  const submitted = await fixture.edgeTask("node-one", { kind: "task-submit", taskId: created.taskId, executionId });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal((await fixture.edgeDocSync("node-one")).ok, true);
  const readCandidates = async (nodeId: "node-one" | "node-two") => {
    const channel = fixture.channel(nodeId);
    return parseNodeAutoDispatchSnapshot(
      await readFleetOperationalClient({
        hostname: channel.host,
        port: channel.port,
        ca: readFileSync(channel.caPath),
        servername: channel.servername,
        nodeId: channel.nodeId,
        credential: channel.credential,
        repoId: channel.repoId,
        readAccessToken: channel.readAccessToken,
        method: "repo.tasks.autoDispatchCandidates",
        payload: {},
      }),
    ).candidates;
  };
  // A targeted dispatch is accepted and only the named node consumes it; the implementation
  // node's loop and queue stay empty for this cut.
  const routed = await fixture.centerRun({
    kind: "task-dispatch-review",
    taskIds: [created.taskId],
    agentId: "fleet-reviewer",
    targetNodeId: "node-two",
    model: definition.model,
  });
  assert.equal(routed.outcome, "pending", JSON.stringify(routed));
  const implementationNodeCandidates = await readCandidates("node-one"),
    targetNodeCandidates = await readCandidates("node-two");
  assert.equal(
    implementationNodeCandidates.some((candidate) => candidate.taskId === created.taskId),
    false,
    JSON.stringify(implementationNodeCandidates),
  );
  const routedCandidate = targetNodeCandidates.find((candidate) => candidate.taskId === created.taskId);
  assert.equal(routedCandidate?.kind, "review", JSON.stringify(targetNodeCandidates));
  assert.equal(routedCandidate?.requiredNodeId, "node-two");
  assert.equal(routedCandidate?.payload.role, "reviewer");
  assert.match(String(routedCandidate?.payload.prompt), /Reviewer node: node-two/u);
});

// Consolidated from fleet-submit-review.integration.test.ts
test(
  "an edge worker credential submits its cut and automatically dispatches its reviewer",
  { timeout: 90_000 },
  fleetSubmitReviewCases.case_1,
);
test(
  "the real edge host persists auto-review launch failures and dispatches after explicit retry",
  { timeout: 120_000 },
  fleetSubmitReviewCases.case_2,
);
test(
  "hosted edge automatic review publishes and confirms its frozen PR head before launch",
  { timeout: 90_000 },
  fleetSubmitReviewCases.case_3,
);
test(
  "hosted edge review resolves hosting credentials when execution uses declare-executor without runtime-session",
  { timeout: 120_000 },
  fleetSubmitReviewCases.case_4,
);
