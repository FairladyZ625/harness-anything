// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  bindWriterGenerationToken,
  deriveBasePolicyGroups,
  effectivePolicyGroupScopes,
} from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createRealizedTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { daemonBuildStamp } from "../src/daemon-host/build-identity.ts";
import { requestDaemonJsonRpcAt } from "../src/daemon-host/client/local-json-rpc-client.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { commandDescriptorForAction } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { createJsonRpcProtocolServer } from "../src/daemon-host/protocol/json-rpc-server.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import { currentDaemonProtocolVersion } from "../src/daemon-host/protocol/version.ts";
import { bootstrapRepo, resolveRepoBootstrap } from "../src/daemon-host/repo-bootstrap.ts";
import { openRepoCell } from "../src/daemon-host/repo-cell-open.ts";
import { type RunningDaemon, startDaemon } from "../src/daemon-host/runtime.ts";
import { auth, rosterRepo } from "./daemon-host-recovery.fixture.ts";
import { initIngressRepo, spawnCli } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { policyTestCenter, signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import { openBootstrappedRepoCell, registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";
import { createTokenUsageDetailMultiCenterCases } from "./worker-catalog-reads.cases.ts";

// --- Original host: worker-catalog-reads.integration.test.ts ---
describe("worker-catalog-reads", () => {
  // The dispatched implementer's catalog reads (dec_9DFDC635180975FDFC0CDB33D7): the real daemon,
  // Keycloak fixture, spawned runtime credential, and CLI binary drive preset list/inspect,
  // vertical validate, and own-package doc show while writes and outside paths stay rejected.
  test(
    "dispatched implementers read the preset catalog and their own package documents",
    { timeout: 120_000 },
    async (t) => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-worker-reads-")),
        root = path.join(parent, "repo"),
        userRoot = path.join(parent, "user"),
        repoId = "worker-reads",
        daemonId = "worker-reads-test",
        realm = await serveKeycloak();
      let stop = async (): Promise<void> => {};
      t.after(async () => {
        if (existsSync(parent)) writeFileSync(path.join(parent, "all.finish"), "finish");
        await stop();
        await realm.close();
        removeTempRepository(parent);
      });
      initIngressRepo(root, process.getuid?.() ?? 0);
      execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: root });
      realm.bind(userRoot);
      realm.keycloak.account("owner");
      realm.keycloak.permit("owner", repoId, effectivePolicyGroupScopes(deriveBasePolicyGroups(), "admin"));
      signInAt(userRoot, "owner");
      registerBootstrappedDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });
      const executablePath = writeProviderExecutable(
        path.join(parent, "codex.mjs"),
        `
      import fs from "node:fs";
      import path from "node:path";
      if (process.argv[2] === "login" && process.argv[3] === "status") process.exit(0);
      fs.readFileSync(0, "utf8");
      const id = process.env.HARNESS_ACTOR.split(":").at(-1), dir = ${JSON.stringify(parent)};
      console.log(JSON.stringify({ type: "thread.started", thread_id: id }));
      const keys = ["HARNESS_EXECUTION_CREDENTIAL", "HARNESS_EXECUTION_EXPIRES_AT", "HARNESS_ACTOR", "HARNESS_DAEMON_USER_ROOT", "HARNESS_DAEMON_ID", "HARNESS_DAEMON_ENDPOINT", "HARNESS_DAEMON_REPO_ID", "HARNESS_CANONICAL_ROOT", "HARNESS_TASK_BOUND", "HARNESS_DAEMON_RELAY", "HARNESS_DAEMON_REMOTE_EDGE"];
      const envPath = path.join(dir, id + ".json");
      fs.writeFileSync(envPath + ".tmp", JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k]]))), { mode: 0o600 });
      fs.renameSync(envPath + ".tmp", envPath);
      const finish = () => { if (!fs.existsSync(path.join(dir, id + ".finish")) && !fs.existsSync(path.join(dir, "all.finish"))) return;
        watcher.close(); console.log(JSON.stringify({ type: "item.completed", item: { id: "final", type: "agent_message", text: "Reads exercised." } }));
        console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })); };
      const watcher = fs.watch(dir, finish); finish();
    `,
      );
      const opened = Promise.withResolvers<Awaited<ReturnType<typeof openRepoCell>>>();
      const daemon = await startDaemon({
        daemonId,
        userRoot,
        buildSupersessionEnabled: false,
        openCell: (input) => {
          const opening = openRepoCell(input);
          opened.resolve(opening);
          return opening;
        },
        runtimeDiscover: () => [
          {
            installationId: "codex-fixture",
            kindId: "codex",
            executablePath,
            version: "1.0",
            observedAt: new Date().toISOString(),
          },
        ],
      });
      assert.ok("stop" in daemon);
      stop = daemon.stop;
      const rpc = (method: string, params: JsonObject) =>
          requestDaemonJsonRpcAt(daemon.endpoint, method, params, 1000, 30_000),
        run = (action: JsonObject) => {
          const method = commandDescriptorForAction(String(action.kind)).method;
          const { kind: _kind, ...payload } = action;
          return rpc(method, {
            repo: { repoId },
            payload: ["repo.task.run", "repo.task.read", "repo.trace.read"].includes(method) ? { action } : payload,
          });
        };
      await opened.promise;
      const instance = await rpc("daemon.runtimeInstance.create", {
        payload: {
          instanceId: "codex-worker",
          name: "Catalog reader",
          kindId: "codex",
          installationId: "codex-fixture",
          providerId: "openai",
          models: ["fixture"],
          permissionMode: "workspace-write",
          isolationState: "enforced",
          authMode: "subscription",
        },
      });
      assert.equal(instance.ok, true, JSON.stringify(instance));
      const settings = await run({ kind: "settings-read" });
      assert.equal(settings.outcome, "applied", JSON.stringify(settings));
      const projectUse = await run({
        kind: "settings-update",
        runtimeAllowedInstances: [
          ...((settings.settings as { runtime?: { allowedInstances?: string[] } }).runtime?.allowedInstances ?? []),
          "codex-worker",
        ],
        expectedVersion: settings.entityRevision,
      });
      assert.equal(projectUse.outcome, "applied", JSON.stringify(projectUse));
      const taskId = "task-reads";
      await createRealizedTaskPlanFixture(
        root,
        async () => {
          const created = await run({
            kind: "task-create",
            taskId,
            title: "Worker catalog reads",
            presetId: "docs-task",
          });
          await run({
            kind: "receipt-show",
            opId: created.opId,
            waitFor: ["git_verified", "worktree_visible"],
            timeoutMs: 5000,
          });
          return created;
        },
        (planPath: string) => run({ kind: "doc-submit", paths: [planPath] }),
        "Worker catalog reads",
      );
      const started = await run({ kind: "task-start", taskId, executionId: "execution-reads" });
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const read = makeTaskProjection({ rootDir: root, eventStore: makeTaskEventReader({ rootDir: root, repoId }) }),
        packagePath = read.read(taskId).packagePath!;
      read.close();
      const spawned = await rpc("repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-worker",
          cwd: { scope: "repo-root" },
          taskId,
          prompt: "Exercise catalog reads.",
          dispatchKey: "worker-reads",
        },
      });
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
      const runtime = String(spawned.runtimeSessionId),
        env = await waitForArrival(
          async () =>
            existsSync(path.join(parent, `${runtime}.json`))
              ? (JSON.parse(readFileSync(path.join(parent, `${runtime}.json`), "utf8")) as NodeJS.ProcessEnv)
              : null,
          watchDirectoryArrival(parent),
        );
      assert.ok(env.HARNESS_EXECUTION_CREDENTIAL);
      if (process.platform === "win32") {
        assert.equal(env.HARNESS_DAEMON_RELAY, undefined);
        assert.match(String(env.HARNESS_DAEMON_ENDPOINT), /^\\\\\.\\pipe\\harness-anything-u-[a-f0-9]{16}$/u);
      } else {
        assert.equal(env.HARNESS_DAEMON_RELAY, "1");
        assert.match(String(env.HARNESS_DAEMON_ENDPOINT), /\/tmp\/harness-anything-\d+\/r-[a-f0-9]{24}\.sock$/u);
      }
      const cli = async (args: string[]) => {
        const response = await spawnCli(["--root", root, "--json", ...args], { ...process.env, ...env });
        assert.ok(response.stdout.trim(), response.stderr);
        return { receipt: JSON.parse(response.stdout) as JsonObject, status: response.status };
      };

      const catalog = await cli(["preset", "list"]);
      assert.equal(catalog.receipt.outcome, "applied", JSON.stringify(catalog.receipt));
      const inspected = await cli(["preset", "inspect", "docs-task"]);
      assert.equal(inspected.receipt.outcome, "applied", JSON.stringify(inspected.receipt));
      // An in-repository source runs the validator itself (its report owns availability).
      const validated = await cli(["vertical", "validate", "--source", "verticals/none"]);
      assert.equal(validated.receipt.outcome, "applied", JSON.stringify(validated.receipt));
      const plan = await cli(["doc", "show", "--path", `harness/${packagePath}/task_plan.md`]);
      assert.equal(plan.receipt.outcome, "applied", JSON.stringify(plan.receipt));
      assert.ok(String(plan.receipt.evidence).includes("Worker catalog reads"));

      writeFileSync(
        path.join(root, "harness", packagePath, "closeout.md"),
        "# Closeout\n\n## Summary\n\nThe worker submitted its own docs-task delivery through the daemon relay.\n\n" +
          "## Verification\n\nThe task-bound CLI submission completed from the dispatched worker environment.\n\n" +
          "## Residual Risk\n\nThe provider is a deterministic Codex fixture.\n\n" +
          "## Same Mechanism Elsewhere\n\nThe relay root is granted only to sealed workspace-write artifact dispatches.\n",
      );
      const closeout = await cli(["doc", "sync", "--submit", "--path", `harness/${packagePath}/closeout.md`]);
      assert.equal(closeout.status, 0, JSON.stringify(closeout.receipt));
      assert.equal(closeout.receipt.outcome, "applied", JSON.stringify(closeout.receipt));
      const submitted = await cli(["task", "submit", taskId, "--execution-id", "execution-reads"]);
      assert.equal(submitted.status, 0, JSON.stringify(submitted.receipt));
      assert.equal(submitted.receipt.outcome, "applied", JSON.stringify(submitted.receipt));

      // dec_CF96A3C910B31D2D7498F32DDD/CH2: foreign reads reach document lookup; foreign writes stay denied.
      const otherPlan = await cli(["doc", "show", "--path", "harness/tasks/task-other/task_plan.md"]);
      assert.equal(otherPlan.receipt.code, "document_not_found", JSON.stringify(otherPlan.receipt));

      for (const [args, label] of [
        [["preset", "install", "--source", "."], "catalog writes"],
        [["task", "progress", "append", "task-other", "--text", "foreign write"], "other task writes"],
        [["vertical", "validate", "--source", "/etc"], "sources outside the repository"],
        [["script", "run", "vertical:none:none"], "script execution"],
      ] as const) {
        const denied = await cli(args as unknown as string[]);
        assert.equal(
          denied.receipt.code,
          "execution_credential_rejected",
          `${label}: ${JSON.stringify(denied.receipt)}`,
        );
        assert.notEqual(denied.status, 0, `${label} must exit non-zero on an error receipt`);
      }
      // The per-dispatch relay socket lives only while the provider runs, so the worker completes
      // on this marker after the CLI reads; the early cleanup hook then stops the fixture daemon.
      writeFileSync(path.join(parent, `${runtime}.finish`), "finish");
      writeFileSync(path.join(parent, "all.finish"), "finish");
      const terminal = await waitForArrival(async () => {
        const value = await rpc("repo.agentRuntime.sessions.read", {
          repo: { repoId },
          payload: { runtimeSessionId: runtime },
        });
        const session = value.session as { readonly activity?: { readonly outcome?: string | null } } | undefined;
        return session?.activity?.outcome ? session : null;
      }, watchDirectoryArrival(parent));
      assert.ok(terminal.activity?.outcome);
    },
  );
});

// --- Consolidated from wait-handoff-successor.integration.test.ts ---
describe("wait-handoff-successor", () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  for (const execution of [false, true]) {
    test(
      `successor ${execution ? "execution" : "session"} authentication waits for managed resume on its real socket`,
      { timeout: 20_000 },
      async () => {
        const parent = mkdtempSync(path.join(tmpdir(), "ha-successor-resume-")),
          userRoot = path.join(parent, "user"),
          rootDir = path.join(parent, "repo"),
          repoId = "successor",
          resume = deferred(),
          center = await gatedCenter((await policyTestCenter()).url);
        rosterRepo(rootDir, repoId);
        registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
        signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
        writeFileSync(path.join(userRoot, "rbac/config.json"), JSON.stringify({ url: center.url, realm: "harness" }));
        const input = {
          daemonId: repoId,
          userRoot,
          buildSupersessionEnabled: false,
          managedRbac: {
            run: async () => ({ ok: true }),
            resume: () => resume.promise,
            stop: async () => ({ ok: true }),
          },
        };
        // Release the same registered slot through a real predecessor teardown before starting its successor.
        const predecessor = (await startDaemon({
          ...input,
          managedRbac: { ...input.managedRbac, resume: async () => undefined },
        })) as RunningDaemon;
        await predecessor.stop();
        const daemon = (await startDaemon(input)) as RunningDaemon;
        assert.equal(daemon.endpoint, predecessor.endpoint);
        const socket = net.createConnection(daemon.endpoint);
        const { JsonRpcLineClient } = await import("../src/daemon-host/client/local-json-rpc-client.ts");
        const client = new JsonRpcLineClient(socket, socket);
        let receipt: unknown;
        try {
          // Attachment progress is published by the successor daemon; the test timeout is the guard.
          await waitForArrival(async () => {
            const status = await requestDaemonJsonRpcAt(daemon.endpoint, "daemon.status", {}, 2_000, 2_000);
            return (status.repos as { state: string }[]).some((repo) => repo.state === "attached") ? true : null;
          }, watchDirectoryArrival(parent));
          await client.request(
            "protocol.hello",
            {
              protocolVersion: currentDaemonProtocolVersion,
              buildCommit: daemonBuildStamp().commit,
              ...(execution ? { executionCredential: "unknown-execution" } : {}),
            },
            2_000,
          );
          const pending = client
            .request(
              "repo.agentRuntime.sessions.await",
              { repo: { repoId }, payload: { runtimeSessionIds: ["unknown-runtime"] } },
              10_000,
            )
            .then((value) => {
              receipt = value;
              return value;
            });
          // A real control roundtrip demonstrates that the socket serves while the center is gated.
          const status = await requestDaemonJsonRpcAt(daemon.endpoint, "daemon.status", {}, 2_000, 2_000);
          assert.equal(status.ok, true);
          for (let turn = 0; turn < 20; turn++) await new Promise((done) => setImmediate(done));
          assert.equal(center.requests(), 0, "no successor authentication may consult the resuming center");
          assert.equal(receipt, undefined, "the await must remain pending behind resume");
          center.release();
          resume.resolve();
          const result = await pending;
          assert.equal(result.code === "bootstrap_failed", false, JSON.stringify(result));
          if (execution)
            assert.equal(
              result.code,
              "execution_credential_rejected",
              "unknown credentials remain rejected after resume",
            );
          else assert.equal(result.ok, true, JSON.stringify(result));
        } finally {
          resume.resolve();
          center.release();
          client.close();
          await daemon.stop();
          await center.close();
          removeTempRepository(parent);
        }
      },
    );
  }

  for (const phase of ["authentication", "read"]) {
    test(
      `managed center stop abandons parked ${phase} before resetting authorization`,
      { timeout: 20_000 },
      async () => {
        const parent = mkdtempSync(path.join(tmpdir(), "ha-stop-park-")),
          userRoot = path.join(parent, "user"),
          rootDir = path.join(parent, "repo"),
          repoId = "stop-park",
          readStarted = deferred(),
          reset = deferred(),
          stopStarted = deferred();
        rosterRepo(rootDir, repoId);
        registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
        signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
        const host = await openDaemonHost({
          daemonId: repoId,
          userRoot,
          managedRbac: {
            run: async () => ({ ok: true }),
            resume: async () => undefined,
            stop: async () => {
              stopStarted.resolve();
              reset.resolve();
            },
          },
          openCell: async (input) => {
            const cell = await openBootstrappedRepoCell(input);
            return {
              ...cell,
              read: async (...args: Parameters<typeof cell.read>) => {
                if (phase === "read" && args[0] === "repo.agentRuntime.sessions.read") {
                  readStarted.resolve();
                  await reset.promise;
                  throw new TypeError("fetch failed");
                }
                return cell.read(...args);
              },
            };
          },
        });
        await host.attachmentsSettled();
        const server = createJsonRpcProtocolServer({
          host,
          build: daemonBuildStamp(),
          authContext: { ...auth },
          emit: async () => undefined,
          ...(phase === "authentication"
            ? {
                sessionPrincipal: async () => {
                  readStarted.resolve();
                  await reset.promise;
                  throw new TypeError("fetch failed");
                },
              }
            : {}),
        });
        try {
          await server.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "protocol.hello",
            params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
          });
          const pending = server.handle({
            jsonrpc: "2.0",
            id: 2,
            method: "repo.agentRuntime.sessions.await",
            params: { repo: { repoId }, payload: { runtimeSessionIds: ["live"] } },
          });
          await readStarted.promise;
          const closing = host.close();
          await stopStarted.promise;
          assert.equal(
            await pending,
            undefined,
            "host abandonment must win before managedRbac.stop resets an in-flight read",
          );
          await closing;
        } finally {
          reset.resolve();
          server.close();
          await host.close();
          removeTempRepository(parent);
        }
      },
    );
  }

  test(
    "configure-only remount exposes warming throughout old-cell drain and new-cell open",
    { timeout: 30_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-bootstrap-warming-")),
        userRoot = path.join(parent, "user"),
        rootDir = path.join(parent, "repo"),
        repoId = "remount",
        closing = deferred(),
        drain = deferred(),
        opening = deferred(),
        publish = deferred();
      rosterRepo(rootDir, repoId);
      const writer = { workspaceId: repoId, ownerId: "remount-fixture", generation: 0 };
      const initialized = bootstrapRepo(
        resolveRepoBootstrap({ rootDir, repoId, personId: "writer" }, auth),
        writer,
        bindWriterGenerationToken(writer),
      );
      assert.equal(initialized.publication.ok, true, JSON.stringify(initialized));
      registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
      signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
      let initial = true;
      const host = await openDaemonHost({
        daemonId: repoId,
        userRoot,
        openCell: async (input) => {
          if (input.bootstrap) {
            opening.resolve();
            await publish.promise;
          }
          const cell = await openBootstrappedRepoCell(input);
          return {
            ...cell,
            close: async () => {
              if (initial) {
                initial = false;
                closing.resolve();
                await drain.promise;
              }
              await cell.close();
            },
          };
        },
      });
      await host.attachmentsSettled();
      let bootstrap: ReturnType<typeof host.bootstrap> | undefined;
      try {
        bootstrap = host.bootstrap({ rootDir, repoId, configureOnly: true }, auth);
        await closing.promise;
        assert.equal(host.status().repos.find((repo) => repo.repoId === repoId)?.state, "warming");
        drain.resolve();
        await opening.promise;
        let settled = false;
        const reading = host.read(repoId, "repo.agentRuntime.sessions.read", { runtimeSessionId: "absent" }, auth).then(
          () => {
            settled = true;
          },
          (error: { code: string }) => {
            settled = true;
            return error.code;
          },
        );
        for (let turn = 0; turn < 20; turn++) await new Promise((done) => setImmediate(done));
        assert.equal(settled, false, "reads must wait while the old cell is absent");
        publish.resolve();
        const result = await bootstrap;
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(await reading, "runtime_session_not_found");
        assert.equal(host.status().repos.find((repo) => repo.repoId === repoId)?.state, "attached");
      } finally {
        drain.resolve();
        publish.resolve();
        await bootstrap?.catch(() => undefined);
        await host.close();
        removeTempRepository(parent);
      }
    },
  );

  async function gatedCenter(upstreamUrl: string) {
    let ready = false,
      requests = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      if (!ready) {
        requests++;
        socket.end("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      const upstream = net.connect(Number(new URL(upstreamUrl).port), "127.0.0.1");
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.on("error", () => socket.destroy());
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    server.unref();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return {
      url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
      requests: () => requests,
      release: () => {
        ready = true;
      },
      close: () => {
        for (const socket of sockets) socket.destroy();
        return new Promise<void>((done) => server.close(() => done()));
      },
    };
  }

  for (const stopping of [false, true]) {
    test(`request admission with stopping=${stopping} preserves the correct authentication boundary`, async () => {
      let authentications = 0;
      const server = createJsonRpcProtocolServer({
        host: {} as Awaited<ReturnType<typeof openDaemonHost>>,
        build: daemonBuildStamp(),
        authContext: { ...auth },
        stopping: () => stopping,
        emit: async () => undefined,
        sessionPrincipal: async () => {
          authentications++;
          throw new TypeError("fetch failed");
        },
      });
      try {
        await server.handle({
          jsonrpc: "2.0",
          id: 1,
          method: "protocol.hello",
          params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
        });
        const response = await server.handle({
          jsonrpc: "2.0",
          id: 2,
          method: "repo.agentRuntime.sessions.await",
          params: { repo: { repoId: "handoff" }, payload: { runtimeSessionIds: ["live"] } },
        });
        assert.equal(
          (response as { result: { code: string } }).result.code,
          stopping ? "daemon_stopping" : "bootstrap_failed",
        );
        assert.equal(authentications, stopping ? 0 : 1);
      } finally {
        server.close();
      }
    });
  }

  test(
    "a failed remount releases warming and exposes the existing unavailable state",
    { timeout: 20_000 },
    async () => {
      const parent = mkdtempSync(path.join(tmpdir(), "ha-remount-failed-")),
        userRoot = path.join(parent, "user"),
        rootDir = path.join(parent, "repo"),
        repoId = "remount-failed";
      rosterRepo(rootDir, repoId);
      registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
      signInPolicyTestUser(userRoot, "writer", [repoId], "admin");
      const host = await openDaemonHost({
        daemonId: repoId,
        userRoot,
        openCell: async (input) => {
          if (input.bootstrap) throw Object.assign(new Error("remount open failed"), { code: "repo_unavailable" });
          return openBootstrappedRepoCell(input);
        },
      });
      try {
        await host.attachmentsSettled();
        await assert.rejects(host.bootstrap({ rootDir, repoId, configureOnly: true }, auth), /remount open failed/u);
        assert.equal(host.status().repos.find((repo) => repo.repoId === repoId)?.state, "unavailable");
      } finally {
        await host.close();
        removeTempRepository(parent);
      }
    },
  );

  test("daemon status and stop retain their transport authority while authentication is unavailable", async () => {
    let authentications = 0,
      stops = 0;
    const server = createJsonRpcProtocolServer({
      host: { status: () => ({ daemonId: "controls", pid: process.pid, repos: [] }) } as Awaited<
        ReturnType<typeof openDaemonHost>
      >,
      build: daemonBuildStamp(),
      authContext: { ...auth },
      emit: async () => undefined,
      sessionPrincipal: async () => {
        authentications++;
        throw new TypeError("fetch failed");
      },
      requestShutdown: () => {
        stops++;
      },
    });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: { protocolVersion: currentDaemonProtocolVersion, buildCommit: daemonBuildStamp().commit },
      });
      for (const method of ["daemon.status", "daemon.stop"]) {
        const response = await server.handle({ jsonrpc: "2.0", id: 2, method, params: {} });
        assert.equal((response as { result: { ok: boolean } }).result.ok, true);
      }
      assert.equal(authentications, 0);
      assert.equal(stops, 1);
    } finally {
      server.close();
    }
  });

  test("execution credentials cannot acquire daemon status or stop authority", async () => {
    let authentications = 0,
      stops = 0;
    const server = createJsonRpcProtocolServer({
      host: { status: () => ({ daemonId: "controls", pid: process.pid, repos: [] }) } as Awaited<
        ReturnType<typeof openDaemonHost>
      >,
      build: daemonBuildStamp(),
      authContext: { ...auth },
      emit: async () => undefined,
      executionPrincipal: async () => {
        authentications++;
        throw Object.assign(new Error("scoped"), { code: "execution_credential_rejected" });
      },
      requestShutdown: () => {
        stops++;
      },
    });
    try {
      await server.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "protocol.hello",
        params: {
          protocolVersion: currentDaemonProtocolVersion,
          buildCommit: daemonBuildStamp().commit,
          executionCredential: "dispatch",
        },
      });
      for (const method of ["daemon.status", "daemon.stop"]) {
        const response = await server.handle({ jsonrpc: "2.0", id: 2, method, params: {} });
        assert.equal((response as { result: { code: string } }).result.code, "execution_credential_rejected");
      }
      assert.equal(stops, 0);
      assert.equal(authentications, 0);
    } finally {
      server.close();
    }
  });
});

// --- Consolidated from token-usage-detail-multi-center.integration.test.ts ---
describe("token-usage-detail-multi-center", () => {
  const cases = createTokenUsageDetailMultiCenterCases();
  test(
    "F18 + F13: two real TLS Center listeners with distinct rootDirs, stateRoots, and TLS keys continue cursors seamlessly, reject wrong secret, and invalidate on pricing refresh",
    { timeout: 60_000 },
    cases.case0,
  );
  test(
    "F11 + F13 real SQLite: bounded late-event continuation scan stays constant under 10x late events AND preserves delivered-stopped=succeeded vs post-watermark delivery isolation",
    { timeout: 30_000 },
    cases.case1,
  );
  test(
    "F13 real SQLite: unsubmitted stopped dispatch at <= pinnedWatermark stays stopped even after post-watermark execution_submitted",
    { timeout: 30_000 },
    cases.case2,
  );
  test(
    "F11 + F13 real SQLite: live running session liveness flood reads 0 group_json bytes on continuation AND pre-watermark cancel + post-watermark exit folds to unknown (never running)",
    { timeout: 30_000 },
    cases.case3,
  );
  test(
    "F20 production wiring: prepareFleetCenterAdmission persists mode-0600 cursor-secret.key, honors HARNESS_FLEET_CURSOR_SECRET across replicas, and unconfigured listener fails closed",
    { timeout: 60_000 },
    cases.case4,
  );
});
