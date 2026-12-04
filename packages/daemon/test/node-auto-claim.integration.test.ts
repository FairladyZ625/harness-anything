// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { fleetEdgeHostFixture } from "./fleet-edge-host.fixture.ts";
import { catchUpReplica } from "./replica-catch-up.fixture.ts";
import { openNodeAutoClaimLoop } from "../src/daemon-host/node-auto-claim.ts";
import { readNodeAutoClaimDiagnostics, writeNodeAutoClaimPolicy } from "../src/daemon-host/node-auto-claim-config.ts";
import { fleetNodeClaimFixture, localAuthFixture } from "./fleet-node-claim.fixtures.ts";
import { eventually, eventuallyValue } from "./fixtures/runtime-ingress.ts";
import { probeSuccessExecutable } from "./fixtures/runtime-stub.ts";
import { registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("Fleet replies own disconnects while awaiting drain (30 controlled interleavings each)", () => {
  const fixture = fileURLToPath(new URL("./node-auto-claim-disconnect.fixture.ts", import.meta.url));
  // error-write: an error reply failure on a live peer must still surface, through onError.
  for (const mode of ["drain", "close", "error-close", "error-write"]) {
    const output = execFileSync(process.execPath, ["--unhandled-rejections=strict", fixture, mode], {
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.deepEqual(JSON.parse(output), {
      mode,
      rounds: 30,
      handlerErrors: mode === "close" || mode === "error-write" ? 30 : 0,
      unhandledRejections: 0,
    });
    console.log(output.trim());
  }
});

test("two same-owner nodes auto-claim through one canonical task lease", { timeout: 60_000 }, async (t) => {
  const fixture = await fleetNodeClaimFixture(t),
    userRoots = ["node-one", "node-two"].map((nodeId) => mkdtempSync(path.join(tmpdir(), `ha-auto-claim-${nodeId}-`))),
    taskId = "task-auto-claim-race";
  t.after(() => userRoots.forEach((userRoot) => removeTempRepository(userRoot)));
  assert.equal(
    (await fixture.command("node-one", { kind: "settings-update", fleetClaimScope: "reserved" })).outcome,
    "applied",
  );
  assert.equal(
    (await fixture.command("node-one", { kind: "task-create", taskId, title: "Auto-claim race" })).outcome,
    "applied",
  );
  const shown = await fixture.host.run("lease-repo", { kind: "task-show", taskId }, localAuthFixture()),
    snapshot = JSON.parse(String(shown.evidence)),
    expiresAt = new Date(Date.now() + 60_000).toISOString(),
    assigned = await fixture.command("node-one", {
      kind: "task-assign",
      taskId,
      personId: "person-one",
      expiresAt,
      expectedVersion: snapshot.revision,
    });
  assert.equal(assigned.outcome, "applied", JSON.stringify(assigned));

  for (const userRoot of userRoots)
    writeNodeAutoClaimPolicy(userRoot, {
      schema: "node-auto-claim/v1",
      enabled: true,
      allowedSources: { personIds: [], teamIds: [] },
      allowedAgentIds: ["auto-agent"],
      maxConcurrent: 1,
    });

  const started: { readonly nodeId: string; readonly outcome: string; readonly code?: string }[] = [];
  const claimCommands: Promise<Awaited<ReturnType<typeof fixture.command>>>[] = [];
  const loops = ["node-one", "node-two"].map((nodeId, index) =>
    openNodeAutoClaimLoop({
      userRoot: userRoots[index]!,
      now: () => new Date().toISOString(),
      ownerPersonIdFor: async () => "person-one",
      repos: () => ["lease-repo"],
      repoIdOf: (repo) => repo,
      candidates: async () => {
        const result = await fixture.host.read(
          "lease-repo",
          "repo.tasks.claimable",
          {},
          fixture.owners.auth({ nodeId }),
        );
        return result.tasks;
      },
      taskIdOf: (candidate) => candidate.taskId,
      assignmentOf: async (candidate) =>
        candidate.taskId === taskId
          ? { taskId, workspaceRevision: 1, expiresAt, assignedByPersonId: "person-one", assignedByTeamIds: [] }
          : null,
      activeTaskKeys: async () => [],
      agentIds: () => ["auto-agent"],
      claimAndRun: async (_repo, candidate) => {
        const command = fixture.command(nodeId, {
          kind: "task-start",
          taskId: candidate.taskId,
          executionId: `execution-${nodeId}`,
        });
        claimCommands.push(command);
        const receipt = await command;
        started.push({ nodeId, outcome: String(receipt.outcome), ...(receipt.code ? { code: receipt.code } : {}) });
      },
    }),
  );
  try {
    const candidates = await Promise.all(
      ["node-one", "node-two"].map((nodeId) =>
        fixture.host.read("lease-repo", "repo.tasks.claimable", {}, fixture.owners.auth({ nodeId })),
      ),
    );
    assert.deepEqual(
      candidates.map((result) => result.tasks.map((task) => task.taskId)),
      [[taskId], [taskId]],
    );
    await Promise.all(loops.map((loop) => loop.trigger("same-replica-candidate")));
    await Promise.all(claimCommands);
    assert.equal(started.filter((row) => row.outcome === "applied").length, 1, JSON.stringify(started));
    assert.equal(started.filter((row) => row.code === "lease_conflict").length, 1, JSON.stringify(started));
    const task = await fixture.host.run("lease-repo", { kind: "task-show", taskId }, localAuthFixture());
    assert.equal(JSON.parse(String(task.evidence)).lease.phase, "held");
  } finally {
    await Promise.all(loops.map((loop) => loop.close()));
  }
});

test(
  "node auto-claim loop skips depends-on downstream even with free concurrency slots and relays on upstream done",
  { timeout: 60_000 },
  async (t) => {
    const { waitForFleetPublication } = await import("./fleet-store.fixture.ts");
    const fixture = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true);
    const localAuth = localAuthFixture();
    const migrated = await fixture.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuth);
    assert.equal(migrated.outcome, "applied");
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-auto-claim-relay-"));
    t.after(() => removeTempRepository(userRoot));
    writeNodeAutoClaimPolicy(userRoot, {
      schema: "node-auto-claim/v1",
      enabled: true,
      allowedSources: { personIds: [], teamIds: [] },
      allowedAgentIds: ["auto-agent"],
      maxConcurrent: 2,
    });

    const createAndAssign = async (taskId: string, extraCreate: Record<string, unknown> = {}) => {
      const created = await fixture.command("node-one", {
        kind: "task-create",
        taskId,
        title: taskId,
        ...extraCreate,
      });
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      const shown = await fixture.host.run("lease-repo", { kind: "task-show", taskId }, localAuth);
      const revision = Number(JSON.parse(String(shown.evidence)).revision);
      const assigned = await fixture.command("node-one", {
        kind: "task-assign",
        taskId,
        nodeId: "node-one",
        expectedVersion: revision,
      });
      assert.equal(assigned.outcome, "applied", JSON.stringify(assigned));
      return String((created.receipt as Record<string, unknown>).packagePath);
    };

    const upstreamPackage = await createAndAssign("task-relay-upstream", {
      presetId: "docs-task",
      riskTier: "low",
    });
    await createAndAssign("task-relay-downstream");
    const depEdge = await fixture.command("node-one", {
      kind: "relation-relate",
      sourceRef: "task/task-relay-downstream",
      targetRef: "task/task-relay-upstream",
      relationType: "depends-on",
      rationale: "wait for upstream completion",
      expectedVersion: 0,
    });
    assert.equal(depEdge.outcome, "applied", JSON.stringify(depEdge));

    const claimed: string[] = [];
    let releaseUpstream!: () => void;
    const upstreamClaimed = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    let finishUpstreamRun!: () => void;
    const upstreamRunFinished = new Promise<void>((resolve) => {
      finishUpstreamRun = resolve;
    });
    let downstreamClaimedResolve!: () => void;
    const downstreamClaimed = new Promise<void>((resolve) => {
      downstreamClaimedResolve = resolve;
    });

    const loop = openNodeAutoClaimLoop({
      userRoot,
      now: () => new Date().toISOString(),
      ownerPersonIdFor: async () => "person-one",
      repos: () => ["lease-repo"],
      repoIdOf: (repo) => repo,
      candidates: async () => {
        const result = await fixture.host.readNodeAutoClaimCandidates(
          "lease-repo",
          fixture.owners.auth({ nodeId: "node-one" }),
        );
        return result.candidates;
      },
      taskIdOf: (candidate) => candidate.taskId,
      assignmentOf: async (candidate) => candidate.autoAssignment,
      activeTaskKeys: async () => [],
      agentIds: () => ["auto-agent"],
      claimAndRun: async (_repo, candidate) => {
        claimed.push(candidate.taskId);
        const started = await fixture.command("node-one", {
          kind: "task-start",
          taskId: candidate.taskId,
          executionId: `exe-${candidate.taskId}`,
        });
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        if (candidate.taskId === "task-relay-upstream") {
          releaseUpstream();
          await upstreamRunFinished;
        } else if (candidate.taskId === "task-relay-downstream") {
          downstreamClaimedResolve();
        }
      },
    });

    try {
      await loop.trigger("initial-scan");
      await upstreamClaimed;
      // Even with maxConcurrent=2, a second scan while upstream is active must not claim downstream.
      await loop.trigger("while-upstream-active");
      assert.deepEqual(claimed, ["task-relay-upstream"]);

      // Complete upstream -> done, then settle the upstream run so auto-claim triggers the next scan.
      const upstreamKey = upstreamPackage.replace(/^harness\//u, "");
      mkdirSync(path.join(fixture.repo, "harness", upstreamKey, "artifacts"), { recursive: true });
      writeFileSync(
        path.join(fixture.repo, "harness", upstreamKey, "artifacts", "deliverable.md"),
        "# Upstream Deliverable\nDone.\n",
      );
      writeFileSync(
        path.join(fixture.repo, "harness", upstreamKey, "closeout.md"),
        "## Summary\nRelay upstream done.\n## Verification\nVerified.\n",
      );
      const synced = await fixture.host.run(
        "lease-repo",
        {
          kind: "doc-submit",
          paths: [`${upstreamKey}/artifacts/deliverable.md`, `${upstreamKey}/closeout.md`],
        },
        localAuth,
      );
      assert.equal(synced.outcome, "applied", JSON.stringify(synced));
      if (synced.opId) await waitForFleetPublication(fixture.host, "lease-repo", String(synced.opId), localAuth);
      const submitted = await fixture.command("node-one", {
        kind: "task-submit",
        taskId: "task-relay-upstream",
        executionId: "exe-task-relay-upstream",
      });
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));

      finishUpstreamRun();
      await downstreamClaimed;
      assert.deepEqual(claimed, ["task-relay-upstream", "task-relay-downstream"]);
    } finally {
      finishUpstreamRun();
      await loop.close();
    }
  },
);

test(
  "production edge hosts enforce source policy and expiry, then run assigned work through Fleet settlement",
  { timeout: 180_000 },
  async (t) => {
    let phase = "create production center and edge fixtures";
    const monitor = (error: Error, origin: string) =>
      console.error(`[node-auto-claim integration uncaught during ${phase}; origin=${origin}]`, error);
    process.on("uncaughtExceptionMonitor", monitor);
    t.after(() => process.off("uncaughtExceptionMonitor", monitor));
    try {
      const probeRoot = mkdtempSync(path.join(tmpdir(), "ha-auto-claim-probe-"));
      t.after(() => removeTempRepository(probeRoot));
      const installation: RuntimeInstallationWitness = {
          installationId: "auto-claim-codex-installation",
          kindId: "codex",
          executablePath: probeSuccessExecutable(probeRoot),
          version: "1.0.0",
          observedAt: "2026-11-02T00:00:00.000Z",
        },
        fixture = await fleetNodeClaimFixture(t, undefined, undefined, undefined, undefined, true, {
          runtimeDiscover: () => [installation],
        }),
        localAuth = localAuthFixture(),
        runtime = {
          instanceId: "auto-claim-codex",
          name: "Auto Claim Codex",
          kindId: installation.kindId,
          installationId: installation.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          codex: { reasoningEffort: "medium" },
          authMode: "subscription",
        },
        launches: Array<{
          readonly taskId: string;
          readonly ready: Promise<void>;
          finish: () => Promise<void>;
          readonly child: ChildProcess;
        }> = [],
        launchWaiters = new Map<string, () => void>(),
        edgeHosts: { readonly name: string; readonly close: () => Promise<void> }[] = [];
      phase = "migrate center repository vertical declaration";
      const vertical = await fixture.host.run("lease-repo", { kind: "vertical-declaration-migrate" }, localAuth);
      assert.equal(vertical.outcome, "applied", JSON.stringify(vertical));
      t.after(async () => {
        await Promise.allSettled(launches.map((launch) => launch.finish()));
      });
      const runtimeLaunch = (
        prepared: Parameters<NonNullable<Parameters<typeof fleetEdgeHostFixture>[2]["runtimeLaunch"]>>[0],
      ) => {
        let output: ((chunk: string) => void) | undefined,
          exit: ((code: number | null) => void) | undefined,
          finishing: Promise<void> | null = null,
          readyResolve!: () => void,
          outputReady = false,
          exitReady = false;
        const ready = new Promise<void>((resolve) => {
          readyResolve = resolve;
        });
        const markReady = () => {
          if (outputReady && exitReady) readyResolve();
        };
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], {
            detached: true,
            stdio: ["ignore", "ignore", "ignore"],
          }),
          taskId = path.basename(prepared.cwd),
          launch = {
            taskId,
            ready,
            child,
            finish: () => {
              if (finishing) return finishing;
              finishing = (async () => {
                output?.(
                  `${JSON.stringify({ type: "thread.started", thread_id: `auto-claim-${taskId}` })}\n` +
                    `${JSON.stringify({ type: "item.completed", item: { id: "message", type: "agent_message", text: "done" } })}\n` +
                    `${JSON.stringify({ type: "turn.completed" })}\n`,
                );
                if (!child.pid) throw new Error("fixture runtime process did not expose a pid");
                if (child.exitCode === null && child.signalCode === null) {
                  const stopped = new Promise<void>((resolve) => child.once("exit", () => resolve()));
                  child.kill("SIGTERM");
                  await stopped;
                }
                exit?.(0);
              })();
              return finishing;
            },
          };
        if (!child.pid) throw new Error("fixture runtime process did not expose a pid");
        launches.push(launch);
        launchWaiters.get(taskId)?.();
        launchWaiters.delete(taskId);
        return {
          pid: child.pid,
          onOutput: (listener: (chunk: string) => void) => {
            output = listener;
            outputReady = true;
            markReady();
          },
          onErrorOutput: () => undefined,
          onExit: (listener: (code: number | null) => void) => {
            exit = listener;
            exitReady = true;
            markReady();
          },
          release: () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          },
          terminate: () => {
            void launch.finish();
          },
        };
      };
      const waitForLaunch = async (edge: Awaited<ReturnType<typeof fleetEdgeHostFixture>>, taskId: string) => {
        // A launch is an event of the edge runtime, not a poll deadline. Claiming crosses the edge
        // lease write, the center command and the center-to-edge spawn before runtimeLaunch fires;
        // no product hop promises to finish that chain within a wall-clock window. The test's own
        // timeout bounds this wait.
        await new Promise<void>((resolve) => {
          if (launches.some((candidate) => candidate.taskId === taskId)) resolve();
          else launchWaiters.set(taskId, resolve);
        });
        await launches.find((candidate) => candidate.taskId === taskId)!.ready;
      };
      const createAssignedTask = async (
        taskId: string,
        assigner: "node-one" | "node-two",
        assigneeNode: "node-one" | "node-two",
        expiresAt = new Date(Date.now() + 3_600_000).toISOString(),
      ) => {
        phase = `create and assign ${taskId}`;
        const created = await fixture.command("node-one", { kind: "task-create", taskId, title: taskId });
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const shown = await fixture.host.run("lease-repo", { kind: "task-show", taskId }, localAuth),
          revision = Number(JSON.parse(String(shown.evidence)).revision),
          assigned = await fixture.command(assigner, {
            kind: "task-assign",
            taskId,
            nodeId: assigneeNode,
            expiresAt,
            expectedVersion: revision,
          });
        assert.equal(assigned.outcome, "applied", JSON.stringify(assigned));
      };
      const source = path.join(fixture.repo, "source", "edge-worker");
      mkdirSync(source, { recursive: true });
      writeFileSync(
        path.join(source, "agent.json"),
        `${JSON.stringify({
          schema: "agent-declaration/v1",
          id: "edge-worker",
          name: "Edge Worker",
          instructions: "Complete the assigned task.",
          runtimes: [{ type: "codex" }],
          role: "worker",
        })}\n`,
      );
      phase = "register center runtime and install fixture Agent";
      await registerFixtureRuntimeInstance(fixture.host, "lease-repo", localAuth, runtime);
      phase = "install fixture Agent";
      const installed = await fixture.host.run(
        "lease-repo",
        { kind: "agent-install", packageSource: source, expectedVersion: 0, dispatchKey: "auto-claim-agent" },
        localAuth,
      );
      assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      const tasks = {
        offline: "task-00-offline-same-owner",
        denied: "task-10-different-owner",
        expired: "task-20-expired",
        next: "task-40-next-after-terminal",
      };
      await createAssignedTask(tasks.offline, "node-two", "node-one");
      fixture.owners.reassign("node-two", "person-two");
      await createAssignedTask(tasks.denied, "node-two", "node-one");
      await createAssignedTask(tasks.expired, "node-two", "node-one", new Date(Date.now() + 30_000).toISOString());
      const edgeNow = new Date(Date.now() + 60_000).toISOString();

      phase = "create edge git origin";
      const remote = path.join(fixture.root, "auto-claim-origin.git");
      execFileSync("git", ["-C", fixture.root, "clone", "--bare", "-q", fixture.repo, remote]);
      execFileSync("git", ["-C", fixture.repo, "remote", "add", "origin", remote]);
      execFileSync("git", ["-C", fixture.repo, "fetch", "-q", "origin"]);
      const branch = execFileSync("git", ["-C", fixture.repo, "branch", "--show-current"], { encoding: "utf8" }).trim(),
        setupEdgeGit = (edgeRoot: string) => {
          execFileSync("git", ["-C", edgeRoot, "remote", "add", "origin", remote]);
          execFileSync("git", ["-C", edgeRoot, "fetch", "-q", "origin"]);
          execFileSync("git", ["-C", edgeRoot, "branch", "--set-upstream-to", `origin/${branch}`]);
          execFileSync("git", ["-C", edgeRoot, "reset", "--hard", `origin/${branch}`]);
        };
      phase = "open foreign-owner production edge";
      const activeEdge = await fleetEdgeHostFixture(t, fixture, {
        name: "auto-claim-active-node",
        nodeId: "node-two",
        personId: "person-two",
        runtimeDiscover: () => [installation],
        runtimeLaunch,
        beforeOpen: setupEdgeGit,
      });
      edgeHosts.push({ name: "node-two", close: activeEdge.close });
      const catchUpEdge = async (
        edge: Awaited<ReturnType<typeof fleetEdgeHostFixture>>,
        nodeId: string,
        stage: string,
      ) => {
        try {
          return await catchUpReplica({
            readAccessToken: async () => `device-token-${nodeId}`,
            port: fixture.center.port,
            ca: readFileSync(path.join(fixture.root, "tls.crt")),
            nodeId,
            credential: `secret-${nodeId}`,
            repoId: "lease-repo",
            viewRoot: edge.viewRoot,
            diskQuotaBytes: 64 * 1024 * 1024,
          });
        } catch (cause) {
          throw new Error(`replica catch-up failed at ${stage} for ${nodeId}`, { cause });
        }
      };
      phase = "register runtime on foreign-owner edge";
      await registerFixtureRuntimeInstance(activeEdge.host, "lease-repo", localAuth, runtime, {
        allowHost: fixture.host,
      });

      phase = "open assigned-to production edge";
      const edge = await fleetEdgeHostFixture(t, fixture, {
        name: "auto-claim-node-one",
        nodeId: "node-one",
        now: () => edgeNow,
        runtimeDiscover: () => [installation],
        runtimeLaunch,
        beforeOpen: setupEdgeGit,
      });
      edgeHosts.push({ name: "node-one", close: edge.close });
      for (const edgeUser of [edge.edgeUser, activeEdge.edgeUser]) {
        assert.deepEqual(JSON.parse(readFileSync(path.join(edgeUser, "rbac/config.json"), "utf8")), {
          schema: "harness-managed-rbac/v1",
          mode: "external",
        });
        assert.equal(existsSync(path.join(edgeUser, "rbac/center-client-secret")), false);
      }
      phase = "register runtime on assigned-to edge";
      await registerFixtureRuntimeInstance(edge.host, "lease-repo", localAuth, runtime, { allowHost: fixture.host });
      phase = "catch up initial owner assignment";
      await catchUpEdge(edge, "node-one", "initial owner assignment");
      const configure = (allowedPersonIds: readonly string[], maxConcurrent = 1) =>
        edge.host.configureNodeAutoClaim(
          {
            schema: "node-auto-claim/v1",
            enabled: true,
            allowedSources: { personIds: [...allowedPersonIds], teamIds: [] },
            allowedAgentIds: ["edge-worker"],
            maxConcurrent,
          },
          localAuth,
        );

      phase = "configure policy and launch same-owner assignment";
      let bodyFailure: unknown = null;
      try {
        await configure([], 2);
        await waitForLaunch(edge, tasks.offline);
        assert.deepEqual(
          launches.map((launch) => launch.taskId),
          [tasks.offline],
        );

        phase = "catch up and spawn foreign-node held lease";
        await createAssignedTask("task-a-node-runtime", "node-two", "node-two");
        await catchUpEdge(activeEdge, "node-two", "foreign-node held lease");
        const activeTask = await activeEdge.host.fleet.edgeRuntime(
          {
            ...activeEdge.config,
            workspaceRoot: activeEdge.edgeRoot,
            method: "repo.agentRuntime.spawn",
            action: {
              agentId: "edge-worker",
              taskId: "task-a-node-runtime",
              dispatchKey: "node-two-active-runtime",
            },
          },
          localAuth,
        );
        assert.equal(activeTask.outcome, "applied", JSON.stringify(activeTask));
        phase = "read foreign-node lease and verify source denial";
        const otherNodeLease = await eventuallyValue(async () => {
          const context = await fixture.host.read(
            "lease-repo",
            "repo.tasks.runtimeContext.read",
            { taskId: "task-a-node-runtime" },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
          const lease = context.snapshot.lease;
          return lease?.phase === "held" &&
            lease.source &&
            typeof lease.source === "object" &&
            lease.source.nodeId === "node-two"
            ? context
            : null;
        });
        assert.equal(
          otherNodeLease.snapshot.lease?.source && typeof otherNodeLease.snapshot.lease.source === "object"
            ? otherNodeLease.snapshot.lease.source.nodeId
            : null,
          "node-two",
        );
        assert.equal(otherNodeLease.snapshot.lease?.phase, "held");
        phase = "settle same-owner runtime and observe denial";
        await launches.find((launch) => launch.taskId === tasks.offline)!.finish();
        await eventually(async () => {
          const status = await edge.host.system(localAuth);
          const autoClaim = status.nodeAutoClaim as {
            readonly recent: readonly { readonly taskId: string | null; readonly reason: string }[];
          };
          return autoClaim.recent.some((row) => row.taskId === tasks.denied && row.reason === "source_not_allowed");
        });
        try {
          await eventually(async () => {
            const context = await fixture.host.read(
              "lease-repo",
              "repo.tasks.runtimeContext.read",
              { taskId: tasks.offline },
              fixture.owners.auth({ nodeId: "node-one" }),
            );
            return context.snapshot.lease === null || context.snapshot.lease.phase === "released";
          });
        } catch (error) {
          const context = await fixture.host.read(
              "lease-repo",
              "repo.tasks.runtimeContext.read",
              { taskId: tasks.offline },
              fixture.owners.auth({ nodeId: "node-one" }),
            ),
            overview = await fixture.host.read(
              "lease-repo",
              "repo.agentRuntime.overview",
              { taskId: tasks.offline },
              fixture.owners.auth({ nodeId: "node-one" }),
            );
          throw new Error(
            `offline lease did not settle: ${error instanceof Error ? error.message : String(error)}; ` +
              `context=${JSON.stringify(context.snapshot)}; overview=${JSON.stringify(overview.sessions)}; ` +
              `diagnostics=${JSON.stringify(readNodeAutoClaimDiagnostics(edge.edgeUser).slice(-20))}`,
          );
        }
        assert.equal(
          launches.some((launch) => launch.taskId === tasks.denied),
          false,
        );
        assert.equal(
          launches.some((launch) => launch.taskId === tasks.expired),
          false,
        );

        await eventually(async () => {
          const overview = await fixture.host.read(
            "lease-repo",
            "repo.agentRuntime.overview",
            { taskId: tasks.offline },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
          return overview.sessions.some((session) => session.activity.outcome !== null);
        });
        phase = "launch explicitly allowed task";
        await configure(["person-two"], 2);
        await waitForLaunch(edge, tasks.denied);
        assert.deepEqual(
          launches.map((launch) => launch.taskId),
          [tasks.offline, "task-a-node-runtime", tasks.denied],
          "B starts its own task while A's runtime is still active, without charging A's lease against B",
        );
        phase = "settle foreign-node runtime";
        await launches.find((launch) => launch.taskId === "task-a-node-runtime")!.finish();
        await eventually(async () => {
          const overview = await fixture.host.read(
            "lease-repo",
            "repo.agentRuntime.overview",
            { taskId: "task-a-node-runtime" },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
          return overview.sessions.some((session) => session.activity.outcome !== null);
        });
        phase = "settle allowed runtime";
        await launches.find((launch) => launch.taskId === tasks.denied)!.finish();
        await eventually(async () => {
          const context = await fixture.host.read(
            "lease-repo",
            "repo.tasks.runtimeContext.read",
            { taskId: tasks.denied },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
          return context.snapshot.lease === null || context.snapshot.lease.phase === "released";
        });
        await eventually(async () => {
          const overview = await fixture.host.read(
            "lease-repo",
            "repo.agentRuntime.overview",
            { taskId: tasks.denied },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
          return overview.sessions.some((session) => session.activity.outcome !== null);
        });

        phase = "fill first concurrency slot";
        await configure(["person-two"], 1);
        await createAssignedTask(tasks.next, "node-one", "node-one");
        await catchUpEdge(edge, "node-one", "next queued assignment");
        await configure(["person-two"], 1);
        await waitForLaunch(edge, tasks.next);
        phase = "queue second concurrency slot";
        await createAssignedTask("task-50-waits-for-b-slot", "node-one", "node-one");
        await catchUpEdge(edge, "node-one", "concurrency-slot assignment");
        await configure(["person-two"], 1);
        assert.equal(
          launches.some((launch) => launch.taskId === "task-50-waits-for-b-slot"),
          false,
        );
        phase = "settle first concurrency slot";
        // The launch callback fires on the edge; the center session is a projection of that event.
        // Wait for the projected session instead of sampling the read once after the launch.
        const readOverview = (taskId: string) =>
          fixture.host.read(
            "lease-repo",
            "repo.agentRuntime.overview",
            { taskId },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
        await eventually(async () => (await readOverview(tasks.next)).sessions.length === 1);
        const predecessor = await readOverview(tasks.next);
        assert.equal(predecessor.sessions.length, 1);
        // Provider exit only starts Fleet settlement. Join its canonical terminal event before
        // applying the launch wait's budget to the successor; do not manually wake auto-claim.
        const settled = fixture.host.awaitRuntimeSessions(
          "lease-repo",
          { runtimeSessionIds: predecessor.sessions.map((session) => session.runtimeSessionId), mode: "all" },
          localAuth,
        );
        await launches.find((launch) => launch.taskId === tasks.next)!.finish();
        assert.equal((await settled).status, "ready");
        await waitForLaunch(edge, "task-50-waits-for-b-slot");
        const readContext = (taskId: string) =>
          fixture.host.read(
            "lease-repo",
            "repo.tasks.runtimeContext.read",
            { taskId },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
        const heldByNodeOne = (context: Awaited<ReturnType<typeof readContext>>) => {
          const lease = context.snapshot.lease;
          return {
            phase: lease?.phase,
            nodeId: lease?.source && typeof lease.source === "object" ? lease.source.nodeId : null,
          };
        };
        // The spawn writes the successor lease to the center before launching; the read here sees
        // the center projection of that write, so wait for the held state instead of racing it.
        let startedOnB: Awaited<ReturnType<typeof readContext>>;
        try {
          startedOnB = await eventuallyValue(async () => {
            const context = await readContext("task-50-waits-for-b-slot");
            const state = heldByNodeOne(context);
            return state.phase === "held" && state.nodeId === "node-one" ? context : null;
          });
        } catch (error) {
          throw new Error(
            `reading queued task lease failed: ${error instanceof Error ? error.message : String(error)}`,
            {
              cause: error,
            },
          );
        }
        assert.deepEqual(
          heldByNodeOne(startedOnB),
          { phase: "held", nodeId: "node-one" },
          "Fleet terminal settlement released B's first lease and admitted the next assigned task",
        );
        phase = "settle second concurrency slot";
        await launches.find((launch) => launch.taskId === "task-50-waits-for-b-slot")!.finish();
        await eventually(async () => {
          const overview = await fixture.host.read(
            "lease-repo",
            "repo.agentRuntime.overview",
            { taskId: "task-50-waits-for-b-slot" },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
          return overview.sessions.some((session) => session.activity.outcome !== null);
        });
        await eventually(async () => {
          const context = await fixture.host.read(
            "lease-repo",
            "repo.tasks.runtimeContext.read",
            { taskId: "task-50-waits-for-b-slot" },
            fixture.owners.auth({ nodeId: "node-one" }),
          );
          return context.snapshot.lease === null || context.snapshot.lease.phase === "released";
        });
        await catchUpEdge(edge, "node-one", "post-settlement assignment");
        await Promise.allSettled(launches.map((launch) => launch.finish()));
      } catch (cause) {
        bodyFailure = cause;
      }
      await Promise.allSettled(launches.map((launch) => launch.finish()));
      const closeResults = await Promise.allSettled(edgeHosts.map((edgeHost) => edgeHost.close())),
        failedIndex = closeResults.findIndex((result) => result.status === "rejected"),
        closeFailure = closeResults[failedIndex];
      if (bodyFailure !== null)
        throw new Error(`production edge auto-claim failed during ${phase}`, { cause: bodyFailure });
      if (closeFailure?.status === "rejected")
        throw new Error(`edge host ${edgeHosts[failedIndex]?.name ?? "unknown"} failed to close`, {
          cause: closeFailure.reason,
        });
    } catch (cause) {
      throw new Error(`production edge auto-claim failed during ${phase}`, { cause });
    }
  },
);
