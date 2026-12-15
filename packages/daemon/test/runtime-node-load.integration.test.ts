// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import type { RuntimeInstanceSummary } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { RuntimeProcessStartRejected } from "../src/daemon-host/runtime-spawn-process.ts";
import { createRuntimeInstanceDispatchState } from "../src/daemon-host/runtime-instance-selection.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { cloneGoldenLedgerRepo } from "./fixtures/runtime-git.ts";
import { openBootstrappedRepoCell } from "./repo-settings.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { fixtureRuntimeProcess } from "./fixtures/runtime-process.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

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
