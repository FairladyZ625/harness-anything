// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe, type TestContext } from "node:test";
import workerThreads, { type WorkerOptions } from "node:worker_threads";
import { openDaemonHost } from "@harness-anything/daemon/client";
import {
  type AgentDefinitionSnapshot,
  type AgentRuntimeEventV1,
  canonicalEventWritePlan,
  resolveHarnessLayout,
} from "@harness-anything/kernel";
import { makeTaskEventStore, registerDaemonRepo } from "@harness-anything/storage";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { validateAgentRuntimeSession } from "../src/daemon-host/agent-runtime-contract.ts";
import { discoverRuntimeInstallations } from "../src/daemon-host/agent-runtime-installation-discovery.ts";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instance-store.ts";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instance-types.ts";
import type { RuntimeInstanceSummary } from "../src/daemon-host/agent-runtime-instances.ts";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { writeFleetEdgeConfig } from "../src/daemon-host/client/fleet-edge-config.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import {
  validDispatchLifecycleSummary,
  validTaskDispatchAttempt,
} from "../src/daemon-host/protocol/daemon-protocol-validate-relation-query.ts";
import {
  canonicalRoot,
  validateDaemonTaskDispatches,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { createRuntimeInstanceDispatchState } from "../src/daemon-host/runtime-instance-selection.ts";
import { RuntimeProcessStartRejected } from "../src/daemon-host/runtime-spawn-process.ts";
import type { RuntimeProcess } from "../src/daemon-host/runtime-spawn-types.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { cloneGoldenLedgerRepo } from "./fixtures/runtime-git.ts";
import { definition, git, initIngressRepo, installation } from "./fixtures/runtime-ingress.ts";
import {
  fixtureRuntimeProcess,
  recordStoppedFixtureContainment,
  syntheticStoppedPid,
} from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  fixtureFence,
  openBootstrappedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  setFixtureAgentBinding,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";

function poolInstances(): RuntimeInstanceSummary[] {
  return ["pro-a", "pro-b"].map((instanceId) => ({
    schemaVersion: 2,
    instanceId,
    name: instanceId,
    kindId: "codex",
    installationId: "pool-installation",
    providerId: "openai",
    models: ["pool-model"],
    // dec_DA1602487428A58E8B446ECE38/CH2: the ready pool has observed account entitlements.
    availableModels: ["pool-model"],
    defaultModel: "pool-model",
    enabled: true,
    tier: 1,
    credentialSource: "instance",
    permissionMode: "bypass",
    authMode: "subscription",
    authState: "authenticated",
    authReadiness: { status: "ready", code: null, hint: null },
    isolationState: "enforced",
    configuration: {},
  }));
}

function poolDefinition(instanceId: string): AgentDefinitionSnapshot {
  return {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId,
    installationId: "pool-installation",
    kindId: "codex",
    providerId: "openai",
    model: "pool-model",
    reasoningEffort: null,
    endpointKind: "official",
    baseUrlHash: null,
    authMode: "subscription",
  };
}

async function openNodeLoadPair(
  t: TestContext,
  input: {
    readonly root: string;
    readonly prefix: string;
    readonly selectionStrategy: "sticky" | "lru";
    readonly state: ReturnType<typeof createRuntimeInstanceDispatchState>;
    readonly instances: readonly RuntimeInstanceSummary[];
    readonly version: string;
    readonly observedAt: string;
    readonly runtimeLaunch?: (
      prepared: Parameters<
        NonNullable<Parameters<typeof openBootstrappedRepoCell>[0]["prepareRuntimeLaunch"]>
      >[1] extends never
        ? never
        : { readonly args: readonly string[] },
      persistence: Parameters<NonNullable<Parameters<typeof openBootstrappedRepoCell>[0]["runtimeLaunch"]>>[1],
    ) => ReturnType<NonNullable<Parameters<typeof openBootstrappedRepoCell>[0]["runtimeLaunch"]>>;
  },
) {
  const cells: Awaited<ReturnType<typeof openBootstrappedRepoCell>>[] = [];
  for (const name of ["x", "y"]) {
    const repo = path.join(input.root, name);
    const repoId = workspaceId(`${input.prefix}-${name}`);
    cloneGoldenLedgerRepo(repo, repoId, { variant: "store" });
    mkdirSync(path.join(repo, "harness"), { recursive: true });
    writeFileSync(
      path.join(repo, "harness/harness.yaml"),
      `schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\nsettings:\n  runtime:\n    selectionStrategy: ${input.selectionStrategy}\n`,
    );
    cells.push(
      await openBootstrappedRepoCell({
        repoId,
        rootDir: canonicalRoot(repo),
        ownerId: `${input.prefix}-test`,
        runtimeInstanceDispatchState: input.state,
        runtimeInstances: () => [...input.instances],
        prepareRuntimeLaunch: (instanceId, request) => ({
          definition: poolDefinition(instanceId),
          installation: {
            installationId: "pool-installation",
            kindId: "codex",
            executablePath: "/fixture/codex",
            version: input.version,
            observedAt: input.observedAt,
          },
          executablePath: "/fixture/codex",
          args: request.providerSessionId ? [request.providerSessionId] : [],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch:
          input.runtimeLaunch ??
          ((_prepared, persistence) => ({
            ...fixtureRuntimeProcess(t, persistence),
            onOutput: () => undefined,
            onErrorOutput: () => undefined,
            onExit: () => undefined,
          })),
      }),
    );
  }
  return cells;
}

for (const selectionStrategy of ["sticky", "lru"] as const) {
  test(`F1: ${selectionStrategy} counts this node's running instances across repositories and releases settled attempts`, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-node-load-")),
      state = createRuntimeInstanceDispatchState(),
      instances = poolInstances(),
      binding = withPolicyGroup(
        { actor: { principal: { personId: "person-node-load" }, executor: null }, source: "local" },
        "admin",
      );
    const cells = await openNodeLoadPair(t, {
      root,
      prefix: `node-load-${selectionStrategy}`,
      selectionStrategy,
      state,
      instances,
      version: "0.147.0",
      observedAt: "2026-11-14T00:00:00.000Z",
    });
    try {
      const [repoX, repoY] = cells;
      let sequence = 0;
      const spawn = async (cell: NonNullable<typeof repoX>, instanceId?: string) => {
        const receipt = await cell.spawnRuntime(
          {
            ...(instanceId === undefined ? {} : { runtimeInstanceId: instanceId }),
            cwd: { scope: "repo-root" },
            prompt: "Keep this instance busy",
            taskId: null,
            dispatchKey: `node-load-${++sequence}`,
          },
          binding,
        );
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        return {
          instanceId: (receipt.runtimeSelection as { readonly instanceId: string }).instanceId,
          runtimeSessionId: String(receipt.runtimeSessionId),
        };
      };
      const running = [await spawn(repoX!, "pro-a")];
      if (selectionStrategy === "lru") {
        running.push(await spawn(repoX!, "pro-a"));
        running.push(await spawn(repoX!, "pro-b"));
      }
      const firstY = await spawn(repoY!);
      assert.equal(firstY.instanceId, "pro-b", "repo Y must see repo X's node-local active load");
      for (const { runtimeSessionId } of running) {
        await repoX!.cancelRuntime({ runtimeSessionId }, binding);
        await repoX!.awaitRuntimeOutcome(runtimeSessionId);
      }
      const secondY = await spawn(repoY!);
      assert.equal(secondY.instanceId, "pro-a", "settled repo X attempts must not leave phantom load");
      for (const { runtimeSessionId } of [firstY, secondY]) {
        await repoY!.cancelRuntime({ runtimeSessionId }, binding);
        await repoY!.awaitRuntimeOutcome(runtimeSessionId);
      }
      assert.equal(state.readActiveLoads().size, 0, "all settled attempts release the shared host load");
      const idleX = await spawn(repoX!);
      await repoX!.cancelRuntime({ runtimeSessionId: idleX.runtimeSessionId }, binding);
      await repoX!.awaitRuntimeOutcome(idleX.runtimeSessionId);
      const idleY = await spawn(repoY!);
      assert.equal(
        idleY.instanceId === idleX.instanceId,
        selectionStrategy === "sticky",
        "separate writer threads must share recency after the pool becomes idle",
      );
    } finally {
      for (const cell of cells) await cell.close();
      removeTempRepository(root);
    }
  });
}

for (const selectionStrategy of ["sticky", "lru"] as const)
  for (const phase of [
    "awaiting-confirmation",
    "failed-unproven",
    "failed-stopped",
    "launcher-unknown",
    "start-rejected",
  ] as const)
    test(`F2: ${selectionStrategy} counts cross-repository resume load while ${phase}`, async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-node-resume-load-")),
        state = createRuntimeInstanceDispatchState(),
        controllers: {
          sessionId: string;
          output: (chunk: string) => void;
          exit: (code: number) => void;
          pid: number;
        }[] = [],
        launched = Promise.withResolvers<void>(),
        pending: Promise<unknown>[] = [],
        resumeCount = 1,
        instances = poolInstances(),
        binding = withPolicyGroup(
          { actor: { principal: { personId: "person-resume-load" }, executor: null }, source: "local" },
          "admin",
        );
      let resumeLaunches = 0;
      const cells = await openNodeLoadPair(t, {
        root,
        prefix: `resume-load-${selectionStrategy}-${phase}`,
        selectionStrategy,
        state,
        instances,
        version: "1.0.0",
        observedAt: "2026-11-14T00:00:00.000Z",
        runtimeLaunch: (prepared, persistence) => {
          const sessionId = prepared.args[0];
          if (sessionId) resumeLaunches++;
          if (sessionId && phase === "start-rejected") {
            if (resumeLaunches === resumeCount) launched.resolve();
            throw new RuntimeProcessStartRejected(new Error("test proves no process was created"));
          }
          const child = fixtureRuntimeProcess(t, persistence);
          if (!sessionId)
            return {
              ...child,
              onOutput: () => undefined,
              onErrorOutput: () => undefined,
              onExit: () => undefined,
            };
          const controller = {
            sessionId,
            output: (_chunk: string) => {},
            exit: (_code: number) => {},
            pid: child.pid,
          };
          controllers.push(controller);
          if (phase === "launcher-unknown") {
            if (resumeLaunches === resumeCount) launched.resolve();
            throw new Error("launcher lost the new process handle");
          }
          return {
            ...child,
            ...(phase === "failed-unproven"
              ? { terminate: () => undefined, terminateTree: async () => undefined }
              : {}),
            onOutput: (listener) => {
              controller.output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              controller.exit = listener;
              if (controllers.length === resumeCount) launched.resolve();
            },
          };
        },
      });
      try {
        const [repoX, repoY] = cells;
        if (selectionStrategy === "lru")
          await repoY!.spawnRuntime(
            { runtimeInstanceId: "pro-b", prompt: "Hold pro-b", dispatchKey: "busy-b" },
            binding,
          );
        for (let index = 0; index < resumeCount; index++) {
          const sourceDispatchId = `dispatch_${String(index + 1).repeat(24)}`,
            sessionId = `provider-resume-${index}`;
          openDispatchStream(path.join(root, "x"), {
            dispatchId: sourceDispatchId,
            runtimeSessionId: `source-${index}`,
            instanceId: "pro-a",
            taskId: null,
            executionId: null,
            kindId: "codex",
            startedAt: "2026-11-14T00:00:00.000Z",
            cwd: path.join(root, "x"),
            prompt: "Resume the existing provider session",
            model: "pool-model",
          }).appendProviderBinding(sessionId, "2026-11-14T00:00:01.000Z");
          const resumed = repoX!.spawnRuntime(
            { dispatchId: sourceDispatchId, dispatchKey: `resume-${index}`, prompt: "Continue work" },
            binding,
          );
          void resumed.catch(() => undefined);
          pending.push(resumed);
        }
        if (phase === "launcher-unknown" || phase === "start-rejected") await launched.promise;
        else
          await Promise.race([
            launched.promise,
            ...pending.map((resumed) => resumed.then(() => assert.fail("resume confirmed before the test witness"))),
          ]);
        for (const controller of controllers)
          assert.equal(process.kill(controller.pid, 0), true, "a real child is running");
        if (phase !== "awaiting-confirmation") {
          for (const controller of controllers) controller.exit(1);
          for (const resumed of pending) await assert.rejects(resumed, { code: "runtime_resume_failed" });
        }
        const selected = await repoY!.spawnRuntime(
          { prompt: "Choose from the pool", dispatchKey: "selection" },
          binding,
        );
        assert.equal(
          (selected.runtimeSelection as { instanceId: string }).instanceId,
          phase === "failed-stopped" || phase === "start-rejected" ? "pro-a" : "pro-b",
          "an unconfirmed or unproven-stop resume must count; a proven stop must release load",
        );
        assert.equal(
          state.readActiveLoads().get("pro-a") ?? 0,
          phase === "failed-stopped" || phase === "start-rejected" ? 1 : resumeCount,
        );
      } finally {
        for (const controller of controllers)
          controller.output(JSON.stringify({ type: "thread.started", thread_id: controller.sessionId }) + "\n");
        await Promise.allSettled(pending);
        for (const cell of cells) await cell.close();
        removeTempRepository(root);
      }
    });

// Consolidated verbatim from packages/daemon/test/runtime-instance-list-read-path.test.ts
describe("runtime-instance-list-read-path", () => {
  const codexWitness: RuntimeInstallationWitness = {
    installationId: "codex_read_path",
    kindId: "codex",
    executablePath: "/opt/not-a-real/codex",
    executableEntryPath: "/opt/not-a-real/codex",
    version: "codex 1.2.3",
    observedAt: "2026-10-25T00:00:00.000Z",
  };

  async function listed(host: Awaited<ReturnType<typeof openDaemonHost>>, payload: Record<string, unknown>) {
    const receipt = (await host.runtimeInstance("daemon.runtimeInstance.list", payload, auth)) as Record<
      string,
      unknown
    >;
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    return receipt as {
      readonly nodeId: string;
      readonly installations: readonly Record<string, unknown>[];
      readonly instances: readonly {
        readonly authReadiness: { readonly code: string | null };
        readonly providerHealth?: { readonly nodeId: string };
      }[];
    };
  }

  test("runtime instance list serves the recorded observations instead of re-witnessing the machine", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-list-read-path-")),
      userRoot = path.join(parent, "user");
    let discoveries = 0;
    const host = await openDaemonHost({
      daemonId: "runtime-list-read-path",
      userRoot,
      runtimeDiscover: () => {
        discoveries += 1;
        return [codexWitness];
      },
    });
    try {
      // A machine that has never recorded an installation observes it exactly once, so the first
      // catalog is not a lie. That bootstrap is the only list call allowed to witness.
      assert.deepEqual((await listed(host, { all: true })).installations, [
        {
          installationId: codexWitness.installationId,
          kindId: codexWitness.kindId,
          version: codexWitness.version,
          observedAt: codexWitness.observedAt,
        },
      ]);
      assert.equal((await listed(host, { all: true })).nodeId, "center");
      assert.equal(discoveries, 1, "the first list records the machine's installations");
      discoveries = 0;
      for (let round = 0; round < 5; round += 1) {
        const receipt = await listed(host, { all: true });
        assert.equal(receipt.installations.length, 1);
        assert.equal(receipt.installations[0]!.installationId, codexWitness.installationId);
        // The record never carries host paths; the receipt contract keeps them out of every reply.
        assert.equal(JSON.stringify(receipt.installations).includes("executablePath"), false);
      }
      assert.equal(discoveries, 0, "a recorded catalog is read, never re-witnessed");

      const created = (await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-read-path",
          name: "Codex read path",
          kindId: "codex",
          installationId: codexWitness.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          authMode: "subscription",
        },
        auth,
      )) as Record<string, unknown>;
      assert.equal(created.ok, true, JSON.stringify(created));
      assert.equal(discoveries, 1, "create binds an installation id, so it witnesses");

      discoveries = 0;
      const read = await listed(host, { all: true });
      assert.equal(discoveries, 0);
      assert.equal(read.nodeId, "center");
      // A list that is not asked to probe reports the cached readiness; probing would have replaced
      // this code with the process-backed result.
      assert.equal(read.instances[0]!.authReadiness.code, "runtime_auth_not_checked");

      // --probe keeps its meaning: observe the machine, then verify authentication against it.
      await listed(host, { all: true, probe: true });
      assert.equal(discoveries, 1, "--probe still refreshes the witness snapshot");
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("runtime instance list scopes its node identity to the selected Fleet edge repository", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-list-edge-node-")),
      userRoot = path.join(parent, "user"),
      repoRoot = path.join(parent, "repo"),
      repoId = "runtime-list-edge";
    mkdirSync(userRoot, { recursive: true });
    mkdirSync(path.join(repoRoot, "harness"), { recursive: true });
    writeFileSync(path.join(repoRoot, "harness", "harness.yaml"), "schema: harness-anything/v1\n", "utf8");
    writeFileSync(path.join(parent, "fleet.crt"), "test fleet certificate\n", "utf8");
    execFileSync("git", ["-C", repoRoot, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repoRoot, "config", "user.name", "Runtime List Test"]);
    execFileSync("git", ["-C", repoRoot, "config", "user.email", "runtime-list@example.invalid"]);
    execFileSync("git", ["-C", repoRoot, "add", "harness/harness.yaml"]);
    execFileSync("git", ["-C", repoRoot, "commit", "-qm", "initialize harness repository"]);
    const host = await openDaemonHost({
      daemonId: "runtime-list-edge-node",
      userRoot,
      runtimeDiscover: () => [codexWitness],
    });
    try {
      registerDaemonRepo({
        canonicalRoot: repoRoot,
        repoId,
        mode: "remote-edge",
        userRoot,
        createConvenienceLinks: false,
      });
      writeFleetEdgeConfig(userRoot, repoId, {
        repoId,
        host: "center.example.invalid",
        port: 7443,
        caPath: path.join(parent, "fleet.crt"),
        nodeId: "edge-runtime-node",
        credential: "test-fleet-credential",
        viewRoot: path.join(parent, "view"),
        quotaBytes: 1_048_576,
      });
      const created = (await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-edge-node",
          name: "Codex edge node",
          kindId: "codex",
          installationId: codexWitness.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          authMode: "subscription",
        },
        auth,
      )) as Record<string, unknown>;
      assert.equal(created.ok, true, JSON.stringify(created));
      const listedOnEdge = (await host.runtimeInstance(
        "daemon.runtimeInstance.list",
        { all: true },
        auth,
        repoId,
      )) as Record<string, unknown>;
      assert.equal(listedOnEdge.nodeId, "edge-runtime-node");
      assert.equal(
        (listedOnEdge.instances as readonly { readonly providerHealth: { readonly nodeId: string } }[])[0]!
          .providerHealth.nodeId,
        "edge-runtime-node",
      );
      let forwardedRepoId: string | undefined;
      const server = createJsonRpcProtocolServer({
        host: {
          status: () => ({
            daemonId: "runtime-list-edge-node",
            pid: process.pid,
            startedAt: "2026-11-19T00:00:00.000Z",
            entry: "test",
            build: daemonBuildStamp(),
            connections: [],
            repos: [{ repoId, state: "enabled", mode: "remote-edge" }],
            summary: "test daemon",
          }),
          runtimeInstance: async (
            _method: string,
            _payload: Record<string, unknown>,
            _auth: unknown,
            scopedRepoId?: string,
          ) => {
            forwardedRepoId = scopedRepoId;
            return { ok: true, nodeId: scopedRepoId === undefined ? "center" : "edge-runtime-node" };
          },
        } as never,
        build: daemonBuildStamp(),
        authContext: auth,
        emit: async () => undefined,
      });
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "daemon.runtimeInstance.list",
        params: { repo: { repoId }, payload: { all: true } },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response);
      const receipt = response.result as Record<string, unknown>;
      assert.equal(forwardedRepoId, repoId);
      assert.equal(receipt.nodeId, "edge-runtime-node");
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("a config-only update reuses the recorded witness; only an installation binding re-witnesses", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-update-read-path-")),
      userRoot = path.join(parent, "user");
    let discoveries = 0;
    const host = await openDaemonHost({
      daemonId: "runtime-update-read-path",
      userRoot,
      runtimeDiscover: () => {
        discoveries += 1;
        return [codexWitness];
      },
    });
    try {
      const created = (await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-config-only",
          name: "Codex config only",
          kindId: "codex",
          installationId: codexWitness.installationId,
          providerId: "openai",
          models: ["gpt-5.6-sol"],
          authMode: "subscription",
        },
        auth,
      )) as Record<string, unknown>;
      assert.equal(created.ok, true, JSON.stringify(created));
      discoveries = 0;

      // Enabling/disabling and renaming never read the witness snapshot: the toggle is a config
      // write, so re-running every provider CLI here only delays the receipt behind a catalog reread.
      for (const patch of [{ enabled: false }, { enabled: true }, { name: "Codex renamed" }]) {
        const updated = (await host.runtimeInstance(
          "daemon.runtimeInstance.update",
          { instanceId: "codex-config-only", ...patch },
          auth,
        )) as Record<string, unknown>;
        assert.equal(updated.ok, true, JSON.stringify(updated));
        assert.equal(discoveries, 0, `config-only update ${JSON.stringify(patch)} must not re-witness`);
      }

      // Binding an installation is the one update that consumes a fresh witness.
      const rebound = (await host.runtimeInstance(
        "daemon.runtimeInstance.update",
        { instanceId: "codex-config-only", installationId: codexWitness.installationId },
        auth,
      )) as Record<string, unknown>;
      assert.equal(rebound.ok, true, JSON.stringify(rebound));
      assert.equal(discoveries, 1, "an installation binding still observes the machine");
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("the first update on a machine with no recorded witness still observes the machine", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-update-bootstrap-")),
      userRoot = path.join(parent, "user");
    // An instance can predate the recorded-installations file (the store's create writes instances,
    // not witnesses). Its first update must still see the witness so legacy identity migration can
    // run; only once the machine has a record may config-only updates skip discovery.
    const seed = openRuntimeInstanceStore({ userRoot, discover: () => [codexWitness] });
    seed.command({
      kind: "runtime-instance-create",
      instanceId: "codex-legacy-first-update",
      name: "Codex legacy",
      kindId: "codex",
      installationId: codexWitness.installationId,
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      authMode: "subscription",
    });
    let discoveries = 0;
    const host = await openDaemonHost({
      daemonId: "runtime-update-bootstrap",
      userRoot,
      runtimeDiscover: () => {
        discoveries += 1;
        return [codexWitness];
      },
    });
    try {
      const first = (await host.runtimeInstance(
        "daemon.runtimeInstance.update",
        { instanceId: "codex-legacy-first-update", enabled: false },
        auth,
      )) as Record<string, unknown>;
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(discoveries, 1, "the first update on an unrecorded machine still observes");

      discoveries = 0;
      const second = (await host.runtimeInstance(
        "daemon.runtimeInstance.update",
        { instanceId: "codex-legacy-first-update", enabled: true },
        auth,
      )) as Record<string, unknown>;
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.equal(discoveries, 0, "a recorded witness makes later config-only updates cheap");
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("a steady-state list starts no provider process, and a probe still does", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-list-no-spawn-")),
      userRoot = path.join(parent, "user"),
      binRoot = path.join(parent, "bin"),
      marker = path.join(parent, "spawned");
    mkdirSync(binRoot, { recursive: true });
    writeProviderExecutable(
      path.join(binRoot, "codex"),
      `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x"); console.log("codex 1.2.3");\n`,
    );
    let discoveries = 0;
    const host = await openDaemonHost({
      daemonId: "runtime-list-no-spawn",
      userRoot,
      // Discovery is the only spawn site on this path, so a real PATH scan plus a real stub
      // executable makes "no subprocess" observable instead of inferred.
      runtimeDiscover: () => {
        discoveries += 1;
        return discoverRuntimeInstallations({
          // Keep the inventory to this fixture. The provider script's shebang uses the absolute
          // Node executable, so PATH does not need the host runtime directory (which may contain
          // another Codex installation on shared test workers).
          env: { PATH: binRoot },
        });
      },
    });
    try {
      const bootstrapped = await listed(host, { all: true });
      assert.equal(bootstrapped.installations.length, 1);
      assert.equal(discoveries, 1);
      assert.ok(existsSync(marker), "the bootstrap witness runs the provider CLI");
      rmSync(marker, { force: true });
      discoveries = 0;

      for (let round = 0; round < 3; round += 1) await listed(host, { all: true });
      assert.equal(discoveries, 0);
      assert.equal(existsSync(marker), false, "a recorded list must not start a provider process");
      assert.equal(existsSync(path.join(userRoot, "runtime-installations.json")), true);

      await listed(host, { all: true, probe: true });
      assert.equal(discoveries, 1);
      assert.ok(existsSync(marker), "--probe still observes the machine");
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  test("the store reads recorded installations without discovering or probing", async () => {
    const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-list-store-"));
    let discoveries = 0,
      refreshes = 0,
      probes = 0;
    try {
      const store = openRuntimeInstanceStore({
        userRoot,
        discover: () => {
          discoveries += 1;
          return [codexWitness];
        },
        refreshDiscovery: async () => {
          refreshes += 1;
          return [codexWitness];
        },
        subscriptionReady: () => {
          probes += 1;
          return { status: "ready", code: null, hint: null };
        },
      });
      store.command({
        kind: "runtime-instance-create",
        instanceId: "codex-recorded",
        name: "Codex recorded",
        kindId: "codex",
        installationId: codexWitness.installationId,
        providerId: "openai",
        models: ["gpt-5.6-sol"],
        authMode: "subscription",
      });
      await store.refreshInstallations();
      const record = JSON.parse(readFileSync(path.join(userRoot, "runtime-installations.json"), "utf8")) as {
        readonly schema: string;
        readonly installations: readonly Record<string, unknown>[];
      };
      assert.equal(record.schema, "runtime-installations/v1");
      assert.deepEqual(record.installations, [
        {
          installationId: codexWitness.installationId,
          kindId: codexWitness.kindId,
          version: codexWitness.version,
          observedAt: codexWitness.observedAt,
        },
      ]);
      assert.equal(JSON.stringify(record).includes("executablePath"), false, "the record holds no host paths");

      discoveries = 0;
      refreshes = 0;
      probes = 0;
      const listed = store.command({ kind: "runtime-instance-list", all: true }) as {
        readonly installations: readonly Record<string, unknown>[];
        readonly instances: readonly { readonly authReadiness: { readonly code: string | null } }[];
      };
      assert.deepEqual(listed.installations, record.installations);
      assert.deepEqual([discoveries, refreshes, probes], [0, 0, 0], "list discovers nothing and probes nothing");
      assert.equal(listed.instances[0]!.authReadiness.code, "runtime_auth_not_checked");

      const probed = (await store.command({ kind: "runtime-instance-list", all: true, probe: true })) as {
        readonly instances: readonly { readonly authReadiness: { readonly code: string | null } }[];
      };
      assert.equal(refreshes, 0, "the store's probe reads the snapshot the host refreshed");
      assert.equal(probes, 1, "--probe still verifies authentication");
      assert.equal(probed.instances[0]!.authReadiness.code, null);
    } finally {
      removeTempRepository(userRoot);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/runtime-dispatch-permission-read.integration.test.ts
describe("runtime-dispatch-permission-read", () => {
  function initGitRepo(root: string): void {
    git(root, "init", "-q");
    git(root, "config", "user.name", "Permission Test");
    git(root, "config", "user.email", "perm-test@example.invalid");
    writeFileSync(path.join(root, "README.md"), "fixture\n", "utf8");
    git(root, "add", "README.md");
    git(root, "commit", "-qm", "base");
  }

  function makeInstance(
    instanceId: string,
    permissionMode: "read-only" | "workspace-write" | "bypass" | null,
  ): RuntimeInstanceSummary {
    return {
      schemaVersion: 2,
      instanceId,
      name: `Codex ${instanceId}`,
      kindId: "codex",
      installationId: "installation-codex",
      providerId: "openai",
      models: ["gpt-5.6-sol"],
      defaultModel: "gpt-5.6-sol",
      enabled: true,
      permissionMode,
      authMode: "subscription",
      authState: "authenticated",
      authReadiness: { status: "ready", code: null, hint: null },
      isolationState: "enforced",
      configuration: {},
    };
  }

  function makeDefinition(instanceId: string): AgentDefinitionSnapshot {
    return {
      schema: "agent-definition-snapshot/v1",
      configVersion: 1,
      instanceId,
      installationId: "installation-codex",
      kindId: "codex",
      providerId: "openai",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      endpointKind: "official",
      baseUrlHash: null,
      authMode: "subscription",
    };
  }

  async function installOrUpdateAgent(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    owner: ReturnType<typeof withPolicyGroup>,
    id: string,
    instanceId: string,
    permissionMode?: "read-only" | "workspace-write" | "bypass",
  ): Promise<void> {
    setFixtureAgentBinding(cell.status().rootDir, id, instanceId);
    const res = await cell.run(
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id,
          name: `Agent ${id}`,
          instructions: "Follow task contract.",
          runtimes: [{ type: "codex", model: "gpt-5.6-sol" }],
          ...(permissionMode === undefined ? {} : { permissionMode }),
        },
      },
      owner,
    );
    assert.equal(res.outcome, "applied", JSON.stringify(res));
    await waitForFixturePublication(cell, res.opId, owner);
  }

  async function rpcCall(
    cell: Awaited<ReturnType<typeof openRepoCell>>,
    repoId: string,
    method: "repo.agentRuntime.sessions.read" | "repo.task.dispatches",
    payload: Record<string, unknown>,
    auth: {
      readonly transportKind: "unix-socket";
      readonly personId?: string;
      readonly policyGroups?: readonly string[];
    } = { transportKind: "unix-socket", personId: "person-owner", policyGroups: ["admin"] },
  ): Promise<Record<string, unknown>> {
    const server = createJsonRpcProtocolServer({
      host: {
        read: (
          requestedRepoId: string,
          requestedMethod: string,
          requestedPayload: Record<string, unknown>,
          binding: unknown,
        ) => {
          if (requestedRepoId !== repoId) {
            throw Object.assign(new Error(`Unknown repository ${requestedRepoId}`), { code: "unknown_repo" });
          }
          return cell.read(requestedMethod as never, requestedPayload as never, binding as never);
        },
        remoteProxy: { route: () => false },
      } as never,
      build: daemonBuildStamp(),
      authContext: auth as never,
      emit: async () => undefined,
    });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "protocol.dispatchLifecycle.enable",
        params: {},
      });
      const response = await server.handle({
        jsonrpc: "2.0",
        id: 3,
        method,
        params: { repo: { repoId }, payload },
      });
      assert.ok(response && !Array.isArray(response) && "result" in response, JSON.stringify(response));
      return (response as { result: Record<string, unknown> }).result;
    } finally {
      server.close();
    }
  }

  test("effective permission mode and source are snapshotted at admission across all 4 sources, survive config mutation and restart, and reject cross-scope reads", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-perm-read-"));
    const repoId = workspaceId("perm-read");
    const owner = withPolicyGroup(
      { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" as const },
      "admin",
    );
    const installation: RuntimeInstallationWitness = {
      installationId: "installation-codex",
      kindId: "codex",
      executablePath: "/opt/witnessed/codex",
      version: "1.0.0",
      observedAt: "2026-11-18T00:00:00.000Z",
    };

    let mutableInstanceModes: Record<string, "read-only" | "workspace-write" | "bypass" | null> = {
      "inst-dispatch": "bypass",
      "inst-agent": "bypass",
      "inst-instance": "read-only",
      "inst-default": null,
    };
    let mutableAgentModes: Record<string, "read-only" | "workspace-write" | "bypass" | undefined> = {
      "agent-dispatch": "workspace-write",
      "agent-agent": "workspace-write",
      "agent-instance": undefined,
      "agent-default": undefined,
    };

    const openConfiguredCell = () =>
      openRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "perm-read-owner",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user-root"),
          daemonId: "perm-test",
          endpoint: path.join(root, ".daemon.sock"),
        },
        runtimeInstances: () => [
          makeInstance("inst-dispatch", mutableInstanceModes["inst-dispatch"]!),
          makeInstance("inst-agent", mutableInstanceModes["inst-agent"]!),
          makeInstance("inst-instance", mutableInstanceModes["inst-instance"]!),
          makeInstance("inst-default", mutableInstanceModes["inst-default"]!),
        ],
        prepareRuntimeLaunch: (instanceId, request) => ({
          definition: makeDefinition(instanceId),
          installation,
          protocolFamily: "codex",
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: { OPENAI_API_KEY: "sk-secret-do-not-expose" },
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: () => ({
          pid: syntheticStoppedPid(0),
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        }),
      });

    try {
      initGitRepo(root);
      let cell = await openConfiguredCell();
      try {
        await installOrUpdateAgent(cell, owner, "agent-dispatch", "inst-dispatch", mutableAgentModes["agent-dispatch"]);
        await installOrUpdateAgent(cell, owner, "agent-agent", "inst-agent", mutableAgentModes["agent-agent"]);
        await installOrUpdateAgent(cell, owner, "agent-instance", "inst-instance", mutableAgentModes["agent-instance"]);
        await installOrUpdateAgent(cell, owner, "agent-default", "inst-default", mutableAgentModes["agent-default"]);
        const cases = [
          {
            taskId: "task-perm-dispatch",
            agentId: "agent-dispatch",
            explicitPermissionMode: "read-only" as const,
            expectedEffective: "read-only" as const,
            expectedRequested: "read-only" as const,
            expectedSource: "dispatch" as const,
          },
          {
            taskId: "task-perm-agent",
            agentId: "agent-agent",
            explicitPermissionMode: undefined,
            expectedEffective: "workspace-write" as const,
            expectedRequested: null,
            expectedSource: "agent" as const,
          },
          {
            taskId: "task-perm-instance",
            agentId: "agent-instance",
            explicitPermissionMode: undefined,
            expectedEffective: "read-only" as const,
            expectedRequested: null,
            expectedSource: "instance" as const,
          },
          {
            taskId: "task-perm-default",
            agentId: "agent-default",
            explicitPermissionMode: undefined,
            expectedEffective: "bypass" as const,
            expectedRequested: null,
            expectedSource: "default" as const,
          },
        ];

        const dispatched: Array<(typeof cases)[number] & { dispatchId: string; runtimeSessionId: string }> = [];

        for (const entry of cases) {
          const created = await cell.run(
            { kind: "task-create", taskId: entry.taskId, title: `Task ${entry.taskId}` },
            owner,
          );
          assert.equal(created.outcome, "applied", JSON.stringify(created));
          await waitForFixturePublication(cell, created.opId, owner);
          await realizeTaskPlanFixture(
            canonicalRoot(root),
            String((created as Record<string, unknown>).packagePath),
            async (planPath: string) => {
              const sub = await cell.run({ kind: "doc-submit", paths: [planPath] }, owner);
              if (sub.outcome === "applied") await waitForFixturePublication(cell, sub.opId, owner);
              return sub;
            },
          );
          const started = await cell.run(
            { kind: "task-start", taskId: entry.taskId, executionId: `exe-${entry.taskId}` },
            owner,
          );
          assert.equal(started.outcome, "applied", JSON.stringify(started));
          await waitForFixturePublication(cell, started.opId, owner);

          const receipt = await cell.spawnRuntime(
            {
              agentId: entry.agentId,
              taskId: entry.taskId,
              cwd: { scope: "repo-root" },
              prompt: `Run ${entry.taskId}`,
              dispatchKey: `key-${entry.taskId}`,
              ...(entry.explicitPermissionMode === undefined ? {} : { permissionMode: entry.explicitPermissionMode }),
            },
            owner,
          );
          assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
          dispatched.push({
            ...entry,
            dispatchId: String(receipt.dispatchId),
            runtimeSessionId: String(receipt.runtimeSessionId),
          });
        }

        const verifyReads = async (activeCell: Awaited<ReturnType<typeof openRepoCell>>, label: string) => {
          for (const item of dispatched) {
            const sessionRead = await rpcCall(activeCell, repoId, "repo.agentRuntime.sessions.read", {
              runtimeSessionId: item.runtimeSessionId,
            });
            assert.deepEqual(validateAgentRuntimeSession(sessionRead), [], `${label} session valid`);
            const sessionDto = sessionRead.session as Record<string, any>;
            assert.equal(sessionDto.runtimeSessionId, item.runtimeSessionId, label);
            assert.equal(sessionDto.effectivePermissionMode, item.expectedEffective, `${label} ${item.taskId} session`);
            assert.equal(
              sessionDto.requestedPermissionMode,
              item.expectedRequested,
              `${label} ${item.taskId} session req`,
            );
            assert.equal(sessionDto.permissionModeSource, item.expectedSource, `${label} ${item.taskId} session src`);
            assert.equal(sessionDto.lifecycle?.dispatchId, item.dispatchId, label);
            assert.equal(sessionDto.lifecycle?.effectivePermissionMode, item.expectedEffective, label);
            assert.equal(sessionDto.lifecycle?.requestedPermissionMode, item.expectedRequested, label);
            assert.equal(sessionDto.lifecycle?.permissionModeSource, item.expectedSource, label);
            assert.equal(validDispatchLifecycleSummary(sessionDto.lifecycle), true, label);
            assert.equal(sessionDto.attemptChain?.attempts?.[0]?.dispatchId, item.dispatchId, label);
            assert.equal(sessionDto.attemptChain?.attempts?.[0]?.runtimeSessionId, item.runtimeSessionId, label);
            assert.equal(
              sessionDto.attemptChain?.attempts?.[0]?.effectivePermissionMode,
              item.expectedEffective,
              label,
            );
            assert.equal(
              sessionDto.attemptChain?.attempts?.[0]?.requestedPermissionMode,
              item.expectedRequested,
              label,
            );
            assert.equal(sessionDto.attemptChain?.attempts?.[0]?.permissionModeSource, item.expectedSource, label);
            assert.equal(validTaskDispatchAttempt(sessionDto.attemptChain?.attempts?.[0]), true, label);
            assert.equal(
              JSON.stringify(sessionRead).includes("sk-secret-do-not-expose"),
              false,
              "no secrets in session",
            );

            const dispatchesRead = await rpcCall(activeCell, repoId, "repo.task.dispatches", { taskId: item.taskId });
            assert.deepEqual(validateDaemonTaskDispatches(dispatchesRead), [], `${label} dispatches valid`);
            const row = (dispatchesRead.dispatches as Array<Record<string, any>>)[0]!;
            assert.equal(row.dispatchId, item.dispatchId, label);
            assert.equal(row.runtimeSessionId, item.runtimeSessionId, label);
            assert.equal(row.taskId, item.taskId, label);
            assert.equal(row.executionId, `exe-${item.taskId}`, label);
            assert.equal(row.effectivePermissionMode, item.expectedEffective, `${label} ${item.taskId} row`);
            assert.equal(row.requestedPermissionMode, item.expectedRequested, `${label} ${item.taskId} row req`);
            assert.equal(row.permissionModeSource, item.expectedSource, `${label} ${item.taskId} row src`);
            assert.equal(row.lifecycle?.effectivePermissionMode, item.expectedEffective, label);
            assert.equal(
              JSON.stringify(dispatchesRead).includes("sk-secret-do-not-expose"),
              false,
              "no secrets in row",
            );
          }
        };

        await verifyReads(cell, "initial");

        // Mutate agent and instance permission configurations after admission: historical dispatches must not change.
        mutableInstanceModes = {
          "inst-dispatch": "read-only",
          "inst-agent": "read-only",
          "inst-instance": "bypass",
          "inst-default": "workspace-write",
        };
        mutableAgentModes = {
          "agent-dispatch": "bypass",
          "agent-agent": "bypass",
          "agent-instance": "bypass",
          "agent-default": "read-only",
        };
        await installOrUpdateAgent(cell, owner, "agent-dispatch", "inst-dispatch", mutableAgentModes["agent-dispatch"]);
        await installOrUpdateAgent(cell, owner, "agent-agent", "inst-agent", mutableAgentModes["agent-agent"]);
        await installOrUpdateAgent(cell, owner, "agent-instance", "inst-instance", mutableAgentModes["agent-instance"]);
        await installOrUpdateAgent(cell, owner, "agent-default", "inst-default", mutableAgentModes["agent-default"]);
        await verifyReads(cell, "after-config-mutation");

        // Cross-scope refusal check via RPC server.
        const unauthServer = createJsonRpcProtocolServer({
          host: {
            read: (
              requestedRepoId: string,
              requestedMethod: string,
              requestedPayload: Record<string, unknown>,
              binding: unknown,
            ) => {
              if (requestedRepoId !== repoId) {
                throw Object.assign(new Error(`Unknown repository ${requestedRepoId}`), { code: "unknown_repo" });
              }
              return cell.read(requestedMethod as never, requestedPayload as never, binding as never);
            },
            remoteProxy: { route: () => false },
          } as never,
          build: daemonBuildStamp(),
          authContext: { transportKind: "unix-socket", personId: "person-owner", policyGroups: ["admin"] } as never,
          emit: async () => undefined,
        });
        try {
          await unauthServer.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "protocol.hello",
            params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
          });
          const crossScope = await unauthServer.handle({
            jsonrpc: "2.0",
            id: 2,
            method: "repo.task.dispatches",
            params: { repo: { repoId: "other-unauthorized-repo" }, payload: { taskId: "task-perm-agent" } },
          });
          assert.ok(crossScope && !Array.isArray(crossScope) && "result" in crossScope);
          assert.equal((crossScope.result as Record<string, unknown>).ok, false);
          assert.equal((crossScope.result as Record<string, unknown>).code, "unknown_repo");
        } finally {
          unauthServer.close();
        }

        // Close cell, wipe projection SQLite to force cold rebuild on restart, then reopen and verify immutability.
        await cell.close();
        removeTempRepository(path.join(resolveHarnessLayout(root).localRoot, "projections"));
        cell = await openConfiguredCell();
        await verifyReads(cell, "after-restart-cold-rebuild");
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  });

  test("historical runtime_dispatch_requested without permission fields projects as unknown even when current config sets modes", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-perm-historical-"));
    const repoId = workspaceId("perm-historical");
    try {
      initGitRepo(root);
      const fence = fixtureFence(
        repoId,
        canonicalRoot(root),
        path.join(resolveHarnessLayout(root).localRoot, "fixture-writer-epochs"),
      );
      const setupCell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "perm-historical-owner",
        defaultWriterEpochFence: fence,
        runtimeInstances: () => [makeInstance("inst-hist", "workspace-write")],
      });
      const owner = withPolicyGroup(
        { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" as const },
        "admin",
      );
      try {
        await installOrUpdateAgent(setupCell, owner, "agent-hist", "inst-hist", "bypass");
        const createdHist = await setupCell.run(
          { kind: "task-create", taskId: "task-hist", title: "Historical" },
          owner,
        );
        assert.equal(createdHist.outcome, "applied", JSON.stringify(createdHist));
        await waitForFixturePublication(setupCell, createdHist.opId, owner);
        await realizeTaskPlanFixture(
          canonicalRoot(root),
          String((createdHist as Record<string, unknown>).packagePath),
          async (planPath: string) => {
            const sub = await setupCell.run({ kind: "doc-submit", paths: [planPath] }, owner);
            if (sub.outcome === "applied") await waitForFixturePublication(setupCell, sub.opId, owner);
            return sub;
          },
        );
        const startedHist = await setupCell.run(
          { kind: "task-start", taskId: "task-hist", executionId: "exe-hist" },
          owner,
        );
        assert.equal(startedHist.outcome, "applied", JSON.stringify(startedHist));
        await waitForFixturePublication(setupCell, startedHist.opId, owner);
      } finally {
        await setupCell.close();
      }

      const store = makeTaskEventStore({
        repoId,
        rootDir: canonicalRoot(root),
        writerFence: () => fence,
      });
      const stream = store.read();
      const def = makeDefinition("inst-hist");
      const historicalEvent: AgentRuntimeEventV1 = {
        schema: "agent-runtime-event/v1",
        eventId: "event-hist-dispatch-1",
        workspaceRevision: stream.revision + 1,
        opId: "op-hist-dispatch-1",
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: "local",
        occurredAt: "2026-08-01T00:00:00.000Z",
        type: "runtime_dispatch_requested",
        payload: {
          dispatchId: "dispatch_a1b2c3d4e5f6a1b2c3d4e5f6",
          runtimeSessionId: "runtime_a1b2c3d4e5f6a1b2c3d4e5f6",
          instanceId: "inst-hist",
          installationId: "installation-codex",
          kindId: "codex",
          dispatchKey: "historical-key",
          definitionSnapshotRef: "artifact:runtime-definition/hist",
          definitionSnapshot: def,
          taskId: "task-hist",
          executionId: "exe-hist",
          attemptGroupId: "dispatch_a1b2c3d4e5f6a1b2c3d4e5f6",
          attemptIndex: 0,
          agentId: "agent-hist",
          agentName: "Agent agent-hist",
        },
      };
      const startedEvent: AgentRuntimeEventV1 = {
        schema: "agent-runtime-event/v1",
        eventId: "event-hist-start-1",
        workspaceRevision: stream.revision + 2,
        opId: "op-hist-start-1",
        actor: { principal: { personId: "person-owner" }, executor: null },
        source: "local",
        occurredAt: "2026-08-01T00:00:01.000Z",
        type: "runtime_session_started",
        payload: {
          runtimeSessionId: "runtime_a1b2c3d4e5f6a1b2c3d4e5f6",
          instanceId: "inst-hist",
          installationId: "installation-codex",
          kindId: "codex",
          definitionSnapshotRef: "artifact:runtime-definition/hist",
          launchGeneration: 1,
          attachable: false,
        },
      };
      store.append({
        event: historicalEvent,
        plan: canonicalEventWritePlan(historicalEvent, "agent-runtime/v1", historicalEvent.opId),
        blobs: [],
      });
      store.append({
        event: startedEvent,
        plan: canonicalEventWritePlan(startedEvent, "agent-runtime/v1", startedEvent.opId),
        blobs: [],
      });
      await store.drain();

      const cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "perm-historical-owner-2",
        defaultWriterEpochFence: fence,
        runtimeInstances: () => [makeInstance("inst-hist", "workspace-write")],
      });
      try {
        const sessionRead = await rpcCall(cell, repoId, "repo.agentRuntime.sessions.read", {
          runtimeSessionId: "runtime_a1b2c3d4e5f6a1b2c3d4e5f6",
        });
        assert.deepEqual(validateAgentRuntimeSession(sessionRead), []);
        const sessionDto = sessionRead.session as Record<string, any>;
        assert.equal(sessionDto.effectivePermissionMode, "unknown");
        assert.equal(sessionDto.requestedPermissionMode, null);
        assert.equal(sessionDto.permissionModeSource, "unknown");
        assert.equal(sessionDto.lifecycle?.effectivePermissionMode, "unknown");
        assert.equal(sessionDto.attemptChain?.attempts?.[0]?.effectivePermissionMode, "unknown");
        assert.equal(sessionDto.attemptChain?.attempts?.[0]?.requestedPermissionMode, null);
        assert.equal(sessionDto.attemptChain?.attempts?.[0]?.permissionModeSource, "unknown");

        const dispatchesRead = await rpcCall(cell, repoId, "repo.task.dispatches", { taskId: "task-hist" });
        assert.equal(dispatchesRead.ok, true, JSON.stringify(dispatchesRead));
        assert.deepEqual(validateDaemonTaskDispatches(dispatchesRead), []);
        const row = (dispatchesRead.dispatches as Array<Record<string, any>>)[0]!;
        assert.equal(row.effectivePermissionMode, "unknown");
        assert.equal(row.requestedPermissionMode, null);
        assert.equal(row.permissionModeSource, "unknown");
        assert.equal(row.lifecycle?.effectivePermissionMode, "unknown");
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  });

  test("dispatch overrides and scheduled Squads never exceed declared Agent permissionMode ceilings", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-perm-ceiling-"));
    const repoId = workspaceId("perm-ceiling");
    const owner = withPolicyGroup(
      { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" as const },
      "admin",
    );
    const installation: RuntimeInstallationWitness = {
      installationId: "installation-codex",
      kindId: "codex",
      executablePath: "/opt/witnessed/codex",
      version: "1.0.0",
      observedAt: "2026-11-18T00:00:00.000Z",
    };
    const preparedModes: Array<{ readonly prompt: string; readonly permissionMode: string | undefined }> = [];
    try {
      initGitRepo(root);
      const cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "perm-ceiling-owner",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user-root"),
          daemonId: "perm-ceiling",
          endpoint: path.join(root, ".daemon.sock"),
        },
        runtimeInstances: () => [makeInstance("inst-bypass", "bypass")],
        prepareRuntimeLaunch: (instanceId, request) => {
          preparedModes.push({ prompt: request.prompt, permissionMode: request.permissionMode });
          return {
            definition: makeDefinition(instanceId),
            installation,
            protocolFamily: "codex",
            executablePath: installation.executablePath,
            args: ["exec", "--json", "-"],
            env: {},
            cwd: request.cwd,
            prompt: request.prompt,
          };
        },
        runtimeLaunch: () => ({
          pid: syntheticStoppedPid(1),
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: () => undefined,
          terminate: () => undefined,
        }),
      });
      try {
        await installOrUpdateAgent(cell, owner, "ro-leader", "inst-bypass", "read-only");
        await installOrUpdateAgent(cell, owner, "ro-worker", "inst-bypass", "read-only");
        await installOrUpdateAgent(cell, owner, "bypass-leader", "inst-bypass", "bypass");

        const directClamped = await cell.spawnRuntime(
          {
            agentId: "ro-leader",
            cwd: { scope: "repo-root" },
            prompt: "Attempt bypass escalation on read-only agent.",
            permissionMode: "bypass",
            dispatchKey: "direct-clamped-bypass",
          },
          owner,
        );
        assert.equal(directClamped.outcome, "applied", JSON.stringify(directClamped));
        assert.equal(preparedModes.at(-1)?.permissionMode, "read-only");
        const directSession = await rpcCall(cell, repoId, "repo.agentRuntime.sessions.read", {
          runtimeSessionId: String(directClamped.runtimeSessionId),
        });
        assert.equal((directSession.session as Record<string, unknown>).effectivePermissionMode, "read-only");
        assert.equal((directSession.session as Record<string, unknown>).requestedPermissionMode, "bypass");
        assert.equal((directSession.session as Record<string, unknown>).permissionModeSource, "agent");

        for (const [squadId, leader, workers] of [
          ["ro-squad", "ro-leader", ["ro-worker"]],
          ["open-squad", "bypass-leader", ["ro-worker"]],
        ] as const) {
          const installedSquad = await cell.run(
            {
              kind: "squad-install",
              declaration: {
                schema: "squad-declaration/v1",
                id: squadId,
                name: squadId,
                leader,
                workers: [...workers],
                leaderTurnBudget: 2,
                roster: "Observe and report.",
              },
            },
            owner,
          );
          assert.equal(installedSquad.outcome, "applied", JSON.stringify(installedSquad));
        }

        const remediateSquadSchedule = await cell.run(
          {
            kind: "schedule-create",
            scheduleId: "squad-ro-remediate",
            name: "Squad RO Remediate",
            mode: "remediate",
            everyMs: 300_000,
            squadId: "ro-squad",
            mission: "Honor read-only leader ceiling in remediate.",
            idempotencyKey: "create-squad-ro-remediate",
          },
          owner,
        );
        assert.equal(remediateSquadSchedule.outcome, "applied", JSON.stringify(remediateSquadSchedule));
        const remediateStarted = await cell.run(
          { kind: "schedule-run-now", scheduleId: "squad-ro-remediate", idempotencyKey: "run-squad-ro-remediate" },
          owner,
        );
        assert.equal(remediateStarted.outcome, "applied", JSON.stringify(remediateStarted));
        assert.equal(preparedModes.at(-1)?.permissionMode, "read-only");

        const detectSquadSchedule = await cell.run(
          {
            kind: "schedule-create",
            scheduleId: "squad-bypass-detect",
            name: "Squad Bypass Detect",
            mode: "detect",
            everyMs: 300_000,
            squadId: "open-squad",
            mission: "Detect clamps bypass leader to read-only.",
            idempotencyKey: "create-squad-bypass-detect",
          },
          owner,
        );
        assert.equal(detectSquadSchedule.outcome, "applied", JSON.stringify(detectSquadSchedule));
        const detectStarted = await cell.run(
          { kind: "schedule-run-now", scheduleId: "squad-bypass-detect", idempotencyKey: "run-squad-bypass-detect" },
          owner,
        );
        assert.equal(detectStarted.outcome, "applied", JSON.stringify(detectStarted));
        assert.equal(preparedModes.at(-1)?.permissionMode, "read-only");
      } finally {
        await cell.close();
      }
    } finally {
      removeTempRepository(root);
    }
  });
});

// Consolidated verbatim from packages/daemon/test/runtime-observation-fault.integration.test.ts
describe("runtime-observation-fault", () => {
  test(
    "an asynchronous workspace fault cannot kill the canonical writer or a sibling runtime",
    { timeout: 60_000 },
    async (t) => {
      const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-writer-watch-fault-")));
      initIngressRepo(root, 0);
      const rawFaultCwd = path.join(root, "faulted-workspace"),
        rawSiblingCwd = path.join(root, "sibling-workspace"),
        watcherReady = path.join(root, "watcher-ready");
      mkdirSync(rawFaultCwd);
      mkdirSync(rawSiblingCwd);
      const faultCwd = realpathSync.native(rawFaultCwd),
        siblingCwd = realpathSync.native(rawSiblingCwd);
      const originalWorker = workerThreads.Worker;
      const writers: InstanceType<typeof originalWorker>[] = [];
      const writerFailed = Promise.withResolvers<Error>(),
        observationFailed = Promise.withResolvers<string>();
      const terminationStarted = Promise.withResolvers<void>(),
        finishTermination = Promise.withResolvers<void>();
      const failedOutcome = Promise.withResolvers<{ outcome: string; reasonCode?: string | null }>();
      const siblingOutcome = Promise.withResolvers<{ outcome: string }>();
      const controls = new Map<
        string,
        {
          output: Parameters<RuntimeProcess["onOutput"]>[0];
          exit: Parameters<RuntimeProcess["onExit"]>[0];
          terminated: number;
          exited: boolean;
        }
      >();
      // The orchestration host's nested monitor inherits this preload; trigger a native watcher error
      // only after both runtimes are attached and the test changes the faulted workspace.
      const preload = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const nativeWatch = fs.watch;
const canonicalize = (target) => {
  try {
    return fs.realpathSync.native(String(target));
  } catch {
    return String(target);
  }
};
fs.watch = function(...args) {
  const watcher = nativeWatch.apply(this, args);
  if (canonicalize(args[0]) === ${JSON.stringify(faultCwd)}) {
    watcher.once("change", () => watcher.emit("error", Object.assign(new Error("native watcher permission denied"), {code:"EACCES"})));
    fs.writeFileSync(${JSON.stringify(watcherReady)}, "ready");
  }
  return watcher;
};
syncBuiltinESMExports();
`;
      t.mock.method(
        workerThreads,
        "Worker",
        class extends originalWorker {
          constructor(filename: string | URL, options: WorkerOptions = {}) {
            const writer = String(filename).includes("repo-writer-worker.") && options.workerData?.role !== "reader";
            const orchestration = String(filename).includes("repo-orchestration-worker.");
            super(
              filename,
              orchestration
                ? {
                    ...options,
                    execArgv: [
                      ...(options.execArgv ?? []),
                      "--import",
                      `data:text/javascript,${encodeURIComponent(preload)}`,
                    ],
                  }
                : options,
            );
            if (writer) {
              writers.push(this);
              this.on("error", writerFailed.resolve);
            }
          }
        },
      );
      syncBuiltinESMExports();
      const resources: { cell?: Awaited<ReturnType<typeof openRepoCell>> } = {};
      t.after(async () => {
        finishTermination.resolve();
        await resources.cell?.close();
        t.mock.restoreAll();
        syncBuiltinESMExports();
        removeTempRepository(root);
      });
      const survive = <T>(work: Promise<T>): Promise<T> =>
        Promise.race([
          work,
          writerFailed.promise.then((error) => {
            throw error;
          }),
        ]);
      const binding = withPolicyGroup(
        {
          actor: { principal: { personId: "observation-operator" }, executor: null },
          source: "local" as const,
        },
        "admin",
      );
      let failedId = "",
        siblingId = "";
      const cell = await openRepoCell({
        repoId: workspaceId("observation-fault"),
        rootDir: canonicalRoot(root),
        ownerId: "observation-fault",
        recordLifecycle: (entry) => {
          if (entry.event === "runtime_observation_failed") observationFailed.resolve(entry.error ?? "");
        },
        onRuntimeOutcome: (event) => {
          if (event.payload.runtimeSessionId === failedId) failedOutcome.resolve(event.payload);
          if (event.payload.runtimeSessionId === siblingId) siblingOutcome.resolve(event.payload);
        },
        runtimeInstances: () => [
          {
            schemaVersion: 2,
            instanceId: definition.instanceId,
            name: "Observation fault fixture",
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
        prepareRuntimeLaunch: async (_id, request) => ({
          definition,
          installation,
          executablePath: installation.executablePath,
          args: [],
          env: process.env,
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: (request, persistence) => {
          const pid = 2_147_483_647;
          const control = {
            output: (_chunk: string) => undefined as void,
            exit: (_code: number | null) => undefined as void,
            terminated: 0,
            exited: false,
          };
          controls.set(request.cwd, control);
          return {
            pid,
            onOutput: (listener) => {
              control.output = listener;
            },
            onErrorOutput: () => undefined,
            onExit: (listener) => {
              control.exit = (code) => {
                control.exited = true;
                recordStoppedFixtureContainment(persistence, pid);
                listener(code);
              };
            },
            terminate: () => assert.fail("tree termination is available"),
            terminateTree: async () => {
              if (control.exited) return;
              control.terminated += 1;
              if (request.cwd === faultCwd) {
                terminationStarted.resolve();
                await finishTermination.promise;
              }
              recordStoppedFixtureContainment(persistence, pid);
            },
          };
        },
      });
      resources.cell = cell;
      for (const cwd of ["faulted-workspace", "sibling-workspace"]) {
        const spawned = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-relative", path: cwd },
            prompt: "observe workspace",
            dispatchKey: cwd,
          },
          binding,
        );
        assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
        if (cwd === "faulted-workspace") failedId = String(spawned.runtimeSessionId);
        else siblingId = String(spawned.runtimeSessionId);
      }
      assert.equal(writers.length, 1);
      const writer = writers[0]!,
        threadId = writer.threadId;
      await waitForFile(watcherReady, t.signal);
      writeFileSync(path.join(faultCwd, "trigger.txt"), "change");
      assert.match(await survive(observationFailed.promise), /EACCES.*native watcher permission denied/u);
      await survive(terminationStarted.promise);
      // The runtime's termination is intentionally pending: neither ledger reads nor writes may wait for it.
      assert.equal((await survive(cell.run({ kind: "task-list" }, binding))).outcome, "applied");
      assert.equal(
        (
          await survive(
            cell.run({ kind: "task-create", taskId: "task_after_watch_fault", title: "Writer survived" }, binding),
          )
        ).outcome,
        "applied",
      );
      assert.equal(controls.get(siblingCwd)!.terminated, 0);
      finishTermination.resolve();
      const failed = await survive(failedOutcome.promise);
      assert.equal(failed.outcome, "failed");
      assert.equal(failed.reasonCode, "runtime_observation_failed");
      const sibling = controls.get(siblingCwd)!;
      sibling.output(
        [
          { type: "thread.started", thread_id: "sibling-provider-session" },
          { type: "item.completed", item: { id: "answer", type: "agent_message", text: "Sibling is still working." } },
          { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
        ]
          .map((frame) => JSON.stringify(frame))
          .join("\n") + "\n",
      );
      sibling.exit(0);
      assert.notEqual((await survive(siblingOutcome.promise)).outcome, "failed");
      assert.equal((await survive(cell.run({ kind: "task-list" }, binding))).outcome, "applied");
      assert.equal(writers.length, 1, "no replacement writer may disguise the failure");
      assert.equal(writer.threadId, threadId);
      assert.equal(controls.get(faultCwd)!.terminated, 1);
      assert.equal(sibling.terminated, 0);
    },
  );

  function waitForFile(file: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (existsSync(file)) {
        resolve();
        return;
      }
      if (signal?.aborted) {
        reject(signal.reason ?? new Error(`Aborted while waiting for ${file}`));
        return;
      }
      const onAbort = () => {
        watcher.close();
        reject(signal?.reason ?? new Error(`Aborted while waiting for ${file}`));
      };
      const watcher = watch(path.dirname(file), () => {
        if (existsSync(file)) {
          signal?.removeEventListener("abort", onAbort);
          watcher.close();
          resolve();
        }
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (existsSync(file)) {
        signal?.removeEventListener("abort", onAbort);
        watcher.close();
        resolve();
      }
    });
  }
});
