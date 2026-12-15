// harness-test-tier: integration
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { Worker } from "node:worker_threads";
import { openPersistentWriterEpoch } from "@harness-anything/storage";
import { waitForDurableCondition } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openTerminalHost } from "../src/daemon-host/terminal-host.ts";
import { openWriterSupervisor, WRITER_IDLE_TIMEOUT_MS } from "../src/daemon-host/writer-supervisor.ts";
import { loadTmuxSessionRegistry } from "../src/runtime-engine/terminal-session-store.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { policyTestCenter, provisionPolicyTestRepository, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  fixtureFence,
  openBootstrappedRepoCell,
  seedSettingsEvent,
  settleSettingsEvent,
} from "./repo-settings.fixture.ts";
import { actor, initRepo } from "./task-surface.fixtures.ts";

// --- Original host: writer-supervisor-memory.integration.test.ts ---
describe("writer-supervisor-memory", () => {
  // dec_04A9211B073F29F0FC1E1CA573 CH2: min(950, ceil(391 * 1.10)) = 431 (reached 431/431 on main),
  // +3 KB S1 canonical domain/projection modules (kb-document-bundle, kb-document-event, kb-document-projection) -> 434,
  // +2 from cli-operational-policy domain split into leaf modules -> 436.
  // The same ratchet applies before and after writes; no lazy import can escape it.
  const WRITER_MODULE_BUDGET = 437;

  test("five attached writers report comparable mount and post-write working sets", { timeout: 120_000 }, async (t) => {
    console.log(
      "WRITER_MEMORY_ENV",
      JSON.stringify({
        node: process.version,
        lockfileSha256: createHash("sha256")
          .update(readFileSync(new URL("../../../package-lock.json", import.meta.url)))
          .digest("hex"),
        moduleBudget: WRITER_MODULE_BUDGET,
      }),
    );
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const retirements: Promise<unknown>[] = [];
    const parent = mkdtempSync(path.join(tmpdir(), "ha-writer-memory-")),
      supervisors: Awaited<ReturnType<typeof openWriterSupervisor>>[] = [],
      workers: Worker[] = [],
      bindings = [];
    const sample = async (phase: string) => {
      const isolates = await Promise.all(
        workers
          .filter((worker) => worker.threadId !== -1)
          .map(
            (worker) =>
              new Promise<Record<string, unknown>>((resolve) => {
                const listener = (message: Record<string, unknown>) => {
                  if (message.schema !== "writer-memory-probe/v1") return;
                  worker.off("message", listener);
                  resolve(message);
                };
                worker.on("message", listener);
                worker.postMessage("memory-probe");
              }),
          ),
      );
      console.log("WRITER_MEMORY", JSON.stringify({ phase, memory: process.memoryUsage(), isolates }));
      for (const isolate of isolates) {
        assert.ok(
          Number(isolate.modules) <= WRITER_MODULE_BUDGET,
          `${phase} writer import budget: ${String(isolate.modules)} > ${WRITER_MODULE_BUDGET}`,
        );
        assert.deepEqual(isolate.forbiddenModules, [], `${phase}: a writer cannot load host, query or driver modules`);
      }
      return isolates;
    };
    const idle = async (phase: string) => {
      for (;;) {
        const firstAttempt = retirements.length;
        t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
        await Promise.all(retirements.slice(firstAttempt));
        if (workers.every((worker) => worker.threadId === -1) || retirements.length === firstAttempt) break;
        // A real background owner may veto the first idle deadline. Its receipt, followed by
        // another event turn and deadline, drives the test without a wall-clock sleep.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return sample(phase);
    };
    try {
      await sample("zero");
      for (let index = 0; index < 5; index++) {
        const directory = path.join(parent, String(index));
        mkdirSync(directory);
        const rootDir = canonicalRoot(directory),
          repoId = workspaceId(`memory-${index}`);
        initRepo(rootDir);
        provisionPolicyTestRepository(repoId);
        const fence = fixtureFence(repoId, rootDir, path.join(parent, "epochs"));
        await seedSettingsEvent({ repoId, rootDir, writerEpochFence: fence, keepOpen: true })!.drain();
        bindings.push(
          withPolicyGroup(
            { actor, source: "local" as const, writerEpoch: fence.epoch, writerEpochFence: fence },
            "contributor",
          ),
        );
        supervisors.push(
          await openWriterSupervisor(
            {
              repoId,
              rootDir,
              ownerId: "memory",
              defaultWriterEpochFence: fence,
              authorizationCenter: policyTestCenter,
            },
            {
              createWorker: (url, options) => {
                const worker = new Worker(url, {
                  ...options,
                  execArgv: [
                    ...options.execArgv,
                    "--import",
                    new URL("./fixtures/writer-memory-probe.mjs", import.meta.url).href,
                  ],
                });
                worker.on("orchestration-post", (message: unknown) => {
                  const control = message as { command?: string; requestId?: string };
                  if (control.command === "hibernate")
                    retirements.push(
                      new Promise<void>((resolve) => {
                        const listener = (receipt: { requestId?: string; value?: unknown }) => {
                          if (receipt.requestId !== control.requestId) return;
                          worker.off("message", listener);
                          if (receipt.value === true) void once(worker, "exit").then(() => resolve());
                          else resolve();
                        };
                        worker.on("message", listener);
                      }),
                    );
                });
                workers.push(worker);
                return worker;
              },
            },
          ),
        );
      }
      const mounted = await sample("mounted-five");
      const generations = supervisors.map((supervisor) => supervisor.status().generation!);
      const idleMounted = await idle("idle-mounted-five");
      assert.equal(mounted.length, 5);
      for (const [index, supervisor] of supervisors.entries()) {
        const receipt = await supervisor.request<{ outcome: string }>(
          "run",
          {
            action: {
              kind: "fact-record",
              statement: `memory write ${index}`,
              evidenceSource: "test:writer-memory",
              confidence: "high",
              memoryClass: "semantic",
              memoryTags: [],
            },
          },
          bindings[index],
        );
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      }
      const written = await sample("written-five");
      assert.equal(written.length, 5);
      const idleWritten = await idle("idle-written-five");
      assert.equal(idleMounted.length, 0, "mounting does not permanently retain five isolates");
      assert.equal(idleWritten.length, 0, "completed writes do not permanently retain five isolates");
      for (const [index, supervisor] of supervisors.entries()) {
        assert.ok(supervisor.status().generation! > generations[index]!);
        assert.equal(supervisor.ledgerCut()?.revision, 2, "one accepted write per repository, no duplicates");
      }
    } finally {
      await Promise.all(supervisors.map((supervisor) => supervisor.close()));
      removeTempRepository(parent);
    }
  });
});

// --- Consolidated from writer-supervisor-queue-depth.integration.test.ts ---
describe("writer-supervisor-queue-depth", () => {
  test("writer supervisor observes internal runtime work draining to zero", { timeout: 60_000 }, async (context) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-writer-queue-depth-")),
      repoId = workspaceId("writer-queue-depth"),
      stateRoot = path.join(parent, "writer-epochs"),
      releasePath = path.join(parent, "release-provider"),
      executablePath = writeProviderExecutable(
        path.join(parent, "provider.mjs"),
        `import fs from "node:fs";
        await new Promise(resolve => { const watcher = fs.watch(${JSON.stringify(parent)}, () => {
          if (fs.existsSync(${JSON.stringify(releasePath)})) { watcher.close(); resolve(); }
        }); if (fs.existsSync(${JSON.stringify(releasePath)})) { watcher.close(); resolve(); } });
  ` +
          'console.log(JSON.stringify({ type: "thread.started", thread_id: "queue-depth-session" }));\n' +
          'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));\n',
      ),
      definition = {
        schema: "agent-definition-snapshot/v1" as const,
        configVersion: 1 as const,
        instanceId: "codex-queue-depth",
        installationId: "installation-queue-depth",
        kindId: "codex" as const,
        providerId: "openai",
        model: "codex-model",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription" as const,
      },
      installation = {
        installationId: definition.installationId,
        kindId: definition.kindId,
        executablePath,
        version: "1.0.0",
        observedAt: "2026-09-20T00:00:00.000Z",
      },
      instance = {
        schemaVersion: 2 as const,
        instanceId: definition.instanceId,
        name: "Queue Depth Runtime",
        kindId: definition.kindId,
        installationId: installation.installationId,
        providerId: definition.providerId,
        models: [definition.model],
        defaultModel: definition.model,
        enabled: true,
        permissionMode: "workspace-write" as const,
        codex: {},
        authMode: "subscription" as const,
        authState: "configured" as const,
        authReadiness: { status: "ready" as const, code: null, hint: null },
        isolationState: "enforced" as const,
      };
    let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined;
    try {
      const repoRoot = path.join(parent, "repo");
      mkdirSync(repoRoot);
      const rootDir = canonicalRoot(repoRoot);
      initRepo(rootDir);
      const authority = openPersistentWriterEpoch({ stateRoot, holderId: "writer-queue-depth" }),
        lease = authority.acquire(repoId),
        fence = {
          schema: "harness-writer-epoch-fence/v1" as const,
          stateRoot,
          repoId,
          epoch: lease.epoch,
          holderId: lease.holderId,
        };
      authority.close();
      await (
        await openBootstrappedRepoCell({
          repoId,
          rootDir,
          ownerId: "writer-queue-depth-seed",
          runtimeInstances: () => [instance],
          defaultWriterEpochFence: fence,
        })
      ).close();
      const runtimeExited = deferred<void>(),
        publishedQueueDepths: (number | null)[] = [];
      const binding = withPolicyGroup(
        { actor, source: "local" as const, writerEpoch: fence.epoch, writerEpochFence: fence },
        "contributor",
      );
      let runtimeSessionLookups = 0;
      context.mock.timers.enable({ apis: ["setTimeout"] });
      const idleReply = Promise.withResolvers<boolean>();
      supervisor = await openWriterSupervisor(
        {
          repoId,
          rootDir,
          ownerId: "writer-queue-depth",
          authorizationCenter: policyTestCenter,
          defaultWriterEpochFence: fence,
          identitySession: async () => {
            runtimeSessionLookups += 1;
            return binding.identityAuthorization.session;
          },
          runtimeInstances: () => [instance],
          prepareRuntimeLaunch: async (_instanceId, request) => ({
            definition,
            installation,
            executablePath,
            args: ["exec", "--json", "--model", definition.model, "-"],
            env: process.env,
            cwd: request.cwd,
            prompt: request.prompt,
          }),
          onRuntimeOutcome: (event) => {
            if (event.type === "runtime_session_outcome_observed") runtimeExited.resolve();
          },
        },
        {
          onPublishedStatus: (status) => publishedQueueDepths.push(status.queueDepth),
          createWorker: (url, options) => {
            const worker = new Worker(url, options);
            let idleRequest: string | undefined;
            worker.on("orchestration-post", (message: unknown) => {
              const control = message as { command?: string; requestId?: string };
              if (control.command === "hibernate") idleRequest = control.requestId;
            });
            worker.on("message", (message: { requestId?: string; value?: unknown }) => {
              if (idleRequest && message.requestId === idleRequest) idleReply.resolve(message.value === true);
            });
            return worker;
          },
        },
      );
      const spawned = await supervisor.request<{ readonly runtimeSessionId: string }>(
        "spawnRuntime",
        {
          runtimeInstanceId: instance.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Finish immediately",
          taskId: null,
          dispatchKey: "writer-queue-depth",
        },
        binding,
      );
      assert.equal(typeof spawned.runtimeSessionId, "string");
      context.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
      assert.equal(
        await idleReply.promise,
        false,
        "an idle RPC queue cannot retire a running provider or its settlement owner",
      );
      const lookupsBeforeExit = runtimeSessionLookups;
      writeFileSync(releasePath, "release");
      await runtimeExited.promise;
      // The response path decrements the local queue depth without necessarily publishing another
      // status, so the drained predicate is the durable read; `waitForDurableCondition` re-reads it
      // without a wall-clock deadline and the node:test timeout is the hang guard.
      await waitForDurableCondition(() => supervisor!.status().queueDepth === 0);
      assert.equal(supervisor.status().queueDepth, 0);
      assert.ok(
        runtimeSessionLookups > lookupsBeforeExit,
        "post-RPC runtime publication resolves the current user session through the host capability",
      );
      assert.ok(publishedQueueDepths.some((depth) => depth !== null && depth > 0));
      assert.equal(publishedQueueDepths.at(-1), 0, "the status callback witnesses the drained writer cut");
    } finally {
      await supervisor?.close();
      removeTempRepository(parent);
    }
  });

  function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    return { promise: new Promise<T>((settle) => (resolve = settle)), resolve };
  }
});

// --- Consolidated from writer-epoch-sigkill.integration.test.ts ---
describe("writer-epoch-sigkill", () => {
  test(
    "writer epoch acquisition recovers when its prior holder dies before publishing",
    { skip: process.platform === "win32" ? "requires POSIX SIGKILL semantics" : false },
    (context) => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-writer-epoch-sigkill-")),
        fixture = path.resolve("packages/daemon/test/writer-epoch-process.fixture.mjs"),
        source = path.resolve("packages/storage/src/writer-epoch.ts"),
        run = (arm: string) =>
          spawnSync(process.execPath, [fixture, source, root, arm], {
            encoding: "utf8",
            timeout: 5_000,
            killSignal: "SIGKILL",
          });
      try {
        const killed = run("kill-before-publish");
        assert.equal(killed.error, undefined, killed.stderr);
        assert.equal(killed.signal, "SIGKILL", killed.stderr);
        assert.match(killed.stdout, /exclusive-acquired-before-publish/u);

        const startedAt = performance.now(),
          recovered = run("acquire"),
          elapsedMs = performance.now() - startedAt;
        context.diagnostic(
          JSON.stringify({
            schema: "writer-epoch-sigkill-result/v1",
            killedSignal: killed.signal,
            recoveryStatus: recovered.status,
            recoverySignal: recovered.signal,
            recoveryError: recovered.error?.code ?? null,
            elapsedMs: Number(elapsedMs.toFixed(1)),
          }),
        );
        assert.equal(recovered.error, undefined, recovered.stderr);
        assert.equal(recovered.status, 0, recovered.stderr);
        assert.deepEqual(JSON.parse(recovered.stdout.trim()), { epoch: 1, holderId: "recovery" });
      } finally {
        removeTempRepository(root);
      }
    },
  );
});

// --- Consolidated from writer-terminal-registry.integration.test.ts ---
describe("writer-terminal-registry", () => {
  test(
    "writer retirement and drain preserve the host's newer durable terminal sessions",
    { timeout: 120_000 },
    async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const rootDir = canonicalRoot(mkdtempSync(path.join(tmpdir(), "ha-writer-terminal-registry-"))),
        repoId = workspaceId("writer-terminal-registry"),
        registry = path.join(rootDir, ".harness", "generated", "terminal-sessions.json"),
        workers: Worker[] = [],
        attempts: Promise<unknown>[] = [];
      let supervisor: Awaited<ReturnType<typeof openWriterSupervisor>> | undefined,
        host: ReturnType<typeof openTerminalHost> | undefined;
      const openHost = () => openTerminalHost({ repoId, rootDir, daemonGeneration: 1, ...terminalFixture() }),
        spawn = (owner: ReturnType<typeof openTerminalHost>, name: string) =>
          owner.spawn({ idempotencyKey: name, name, backend: "tmux", cwd: { scope: "repo-root" } });
      const assertRecoverable = async (phase: string, names: string[]) => {
        const stored = loadTmuxSessionRegistry(registry)
          .map((session) => session.name)
          .sort();
        t.diagnostic(JSON.stringify({ phase, stored }));
        assert.deepEqual(stored, names, "writer lifecycle must preserve the host's complete durable registry");
        // Open before the existing host closes or persists again: this is the recovery window
        // after a host crash, when only the on-disk registry can discover surviving tmux sessions.
        const restored = openHost();
        try {
          const rows = restored.list().sessions as { name: string; status: string; attachable: boolean }[];
          assert.deepEqual(rows.map((row) => row.name).sort(), names);
          assert.ok(rows.every((row) => row.status === "running" && row.attachable));
        } finally {
          await restored.close();
        }
      };
      const retire = async () => {
        const worker = workers.at(-1)!;
        while (worker.threadId !== -1) {
          const first = attempts.length;
          t.mock.timers.tick(WRITER_IDLE_TIMEOUT_MS);
          assert.ok(attempts.length > first, "the idle deadline must request hibernation");
          await Promise.all(attempts.slice(first));
          // A restoring background owner may veto the first deadline. Advance from the actual
          // hibernation receipt and an event turn, never from a wall-clock sleep.
          if (worker.threadId !== -1) await new Promise<void>((resolve) => setImmediate(resolve));
        }
      };
      try {
        initRepo(rootDir);
        provisionPolicyTestRepository(repoId);
        const fence = fixtureFence(repoId, rootDir, path.join(rootDir, ".harness", "fixture-writer-epochs"));
        await settleSettingsEvent({ repoId, rootDir, writerEpochFence: fence });
        const seed = openHost();
        spawn(seed, "A");
        await seed.close();
        host = openHost();
        supervisor = await openWriterSupervisor(
          {
            repoId,
            rootDir,
            ownerId: "terminal-registry",
            defaultWriterEpochFence: fence,
            authorizationCenter: policyTestCenter,
          },
          {
            createWorker: (url, options) => {
              const worker = new Worker(url, {
                ...options,
                execArgv: [
                  ...options.execArgv,
                  "--import",
                  new URL("./fixtures/writer-terminal-registry.mjs", import.meta.url).href,
                ],
              });
              const exited = once(worker, "exit");
              worker.on("orchestration-post", (message: unknown) => {
                const control = message as { command?: string; requestId?: string };
                if (control.command === "hibernate")
                  attempts.push(
                    new Promise<void>((resolve) => {
                      const listener = (receipt: { requestId?: string; value?: unknown }) => {
                        if (receipt.requestId !== control.requestId) return;
                        worker.off("message", listener);
                        if (receipt.value === true) void exited.then(() => resolve());
                        else resolve();
                      };
                      worker.on("message", listener);
                    }),
                  );
              });
              workers.push(worker);
              return worker;
            },
          },
        );
        const firstGeneration = supervisor.status().generation!;
        spawn(host, "B");
        await retire();
        await assertRecoverable("first-idle", ["A", "B"]);

        assert.equal(await supervisor.request("hasBuiltinExecutor", { claimFence: "none" }), false);
        assert.equal(workers.length, 1, "read-only hasBuiltinExecutor probe must not wake a hibernated writer");
        await supervisor.control("recover");
        assert.ok(supervisor.status().generation! > firstGeneration);
        spawn(host, "C");
        await retire();
        await assertRecoverable("second-idle", ["A", "B", "C"]);

        await supervisor.control("recover");
        spawn(host, "D");
        await supervisor.close();
        await assertRecoverable("drain", ["A", "B", "C", "D"]);
        assert.equal(workers.length, 3, "each wake creates exactly one successor");
        assert.ok(workers.every((worker) => worker.threadId === -1));
      } finally {
        await supervisor?.close();
        await host?.close();
        removeTempRepository(rootDir);
      }
    },
  );

  function terminalFixture(): Pick<Parameters<typeof openTerminalHost>[0], "tmux" | "spawnPty"> {
    return {
      tmux: {
        probe: () => ({ available: true, executable: "/fixture/tmux", version: "fixture" }),
        hasSession: () => true,
        killSession: () => {
          throw new Error("The fixture must preserve durable sessions.");
        },
      },
      spawnPty: (() => {
        let exit: ((event: { exitCode: number }) => void) | undefined;
        return {
          onData: () => ({ dispose: () => undefined }),
          onExit: (listener: typeof exit) => {
            exit = listener;
            return { dispose: () => undefined };
          },
          kill: () => exit?.({ exitCode: 0 }),
        };
      }) as never,
    };
  }
});
