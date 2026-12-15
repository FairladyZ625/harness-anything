// harness-test-tier: integration
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { RuntimeSession, TaskProjection } from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell as openRepoCell, waitForFixturePublication } from "./repo-settings.fixture.ts";
import { withPolicyGroup, revokeTestPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  appendRuntimeWorkerRecord,
  openDispatchStream,
  readDispatchStreamSummary,
} from "../src/daemon-host/dispatch-stream.ts";
import { launchNative, RuntimeProcessStartRejected } from "../src/daemon-host/runtime-spawn-process.ts";
import { binding } from "../src/daemon-host/daemon-host-binding.ts";
import { createIdentitySession } from "../src/daemon-host/authorization-provider.ts";
import { makeAgentRuntimeReadModel } from "../src/daemon-host/agent-runtime-read.ts";
import { serveKeycloak, signInAt } from "./keycloak.fixtures.ts";
import { auth } from "./daemon-host-recovery.fixture.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { cloneGoldenGitRepo } from "./fixtures/runtime-git.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test(
  "default host proxy ends an already parked wait and refuses attach after archive authorization is revoked",
  { timeout: 30000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-proxy-exit-")),
      release = path.join(root, "release"),
      ready = path.join(root, "ready"),
      executablePath = writeProviderExecutable(
        path.join(root, "provider.mjs"),
        `
      import fs from "node:fs";
      fs.readFileSync(0, "utf8");
      console.log(JSON.stringify({ type: "thread.started", thread_id: "proxy-provider" }));
      fs.writeFileSync(${JSON.stringify(ready)}, "ready");
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(release)})) return;
        clearInterval(timer);
        console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
      }, 10);
    `,
      ),
      definition = {
        schema: "agent-definition-snapshot/v1" as const,
        configVersion: 1,
        instanceId: "codex-proxy",
        installationId: "installation-codex",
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
        observedAt: new Date().toISOString(),
      };
    const until = (check: () => boolean): Promise<void> =>
      waitForArrival(() => (check() ? true : null), watchDirectoryArrival(root));
    cloneGoldenGitRepo(root, { variant: "store" });
    const cell = await openRepoCell({
      repoId: workspaceId("proxy-exit"),
      rootDir: canonicalRoot(root),
      ownerId: "proxy-test",
      runtimeDaemonRoute: {
        userRoot: path.join(root, "user"),
        daemonId: "proxy-test",
        endpoint: path.join(root, "test.sock"),
      },
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: definition.instanceId,
          name: "Codex Attached Tail",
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
      prepareRuntimeLaunch: async (_instanceId, request) => {
        return {
          definition,
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: process.env,
          cwd: request.cwd,
          prompt: request.prompt,
        };
      },
    });
    try {
      const binding = withPolicyGroup(
          { actor: { principal: { personId: "proxy-owner" }, executor: null }, source: "local" as const },
          "admin",
        ),
        taskId = "task-proxy-exit",
        created = await cell.run(
          { kind: "task-create", taskId, title: "Proxy archive", presetId: "docs-task" },
          binding,
        );
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(
        root,
        String(created.packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        "Proxy archive",
      );
      assert.equal((await cell.run({ kind: "task-start", taskId }, binding)).outcome, "applied");
      const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Wait for release",
            taskId,
            dispatchKey: "proxy-exit",
          },
          binding,
        ),
        runtimeSessionId = String(receipt.runtimeSessionId),
        dispatchId = String(receipt.dispatchId);
      await until(() => existsSync(ready));
      const live = await cell.attach(runtimeSessionId);
      assert.equal(live.initial.ok, true);
      let returned = false;
      const wait = cell.awaitRuntimeOutcome(runtimeSessionId).then(() => {
        returned = true;
      });
      // The original promise is still awaited below; observe cleanup rejection so a
      // primary assertion cannot be replaced by an unhandled waiter after cell.close().
      void wait.catch(() => undefined);
      assert.equal(returned, false);
      revokeTestPolicyGroup("proxy-owner", "admin");
      writeFileSync(release, "exit");
      await until(() => Boolean(readDispatchStreamSummary(root, dispatchId)?.terminalOutcome));
      const stream = readDispatchStreamSummary(root, dispatchId)!;
      assert.equal(stream.process?.exited, true);
      assert.equal(stream.process?.exitCode, 0);
      assert.equal(stream.terminalOutcome?.payload.outcome, "failed");
      assert.match(stream.terminalOutcome!.body, /Runtime archive publication failed:/);
      // The process stream crosses IPC independently of the local archive file. Observe
      // its public EOF, rather than treating a filesystem marker as the host stream cut.
      let frame = await live.next();
      while (frame !== null && frame.type !== "exit") frame = await live.next();
      assert.equal(frame?.type, "exit", "a denied publication must still end the physical stream");
      live.detach();
      const stopped = await cell.attach(runtimeSessionId);
      stopped.detach();
      assert.equal(stopped.initial.ok, false);
      assert.equal(returned, false, "a denied local terminal stream must not settle the lifecycle waiter");
      const projection = makeTaskProjection({
        rootDir: root,
        eventStore: makeTaskEventReader({ repoId: "proxy-exit", rootDir: root }),
      });
      try {
        assert.equal(
          projection.readRuntimeSession(runtimeSessionId)?.outcome,
          null,
          "denied publication must not become canonical success",
        );
      } finally {
        projection.close();
      }
      const observed = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
      assert.equal(observed.session.liveness, "live", "public query retains the last center-accepted observation");
      assert.equal(observed.settlement, null, "denied publication cannot become a canonical settlement");
      assert.equal(observed.result, null);
      assert.equal(stream.terminalOutcome?.payload.outcome, "failed");
      assert.equal(stream.terminalOutcome?.payload.reasonCode, "runtime_archive_failed");
      const terminal = stream.terminalOutcome!,
        canonicalAction = {
          kind: "event" as const,
          type: "runtime_session_outcome_observed" as const,
          opId: "proxy-canonical-outcome",
          payload: { ...terminal.payload, outcome: "cancelled" as const },
          resultBody: terminal.body,
        };
      await assert.rejects(cell.runtimeIngress(canonicalAction, binding), { code: "authorization_denied" });
      const restored = withPolicyGroup(binding, "admin");
      const exited = await cell.runtimeIngress(
        {
          kind: "event" as const,
          type: "runtime_session_exited" as const,
          opId: "proxy-canonical-exited",
          payload: { runtimeSessionId },
        },
        restored,
      );
      assert.equal(exited.outcome, "applied", JSON.stringify(exited));
      const published = await cell.runtimeIngress(canonicalAction, restored);
      assert.equal(published.outcome, "applied", JSON.stringify(published));
      await wait;
      assert.equal(returned, true, "the parked runtime wait settles after the center accepts the outcome");
      const canonical = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
      assert.equal(
        canonical.session.activity.outcome,
        "cancelled",
        "canonical outcome must beat the local failed stream",
      );
      assert.equal(readDispatchStreamSummary(root, dispatchId)?.terminalOutcome?.payload.outcome, "failed");
    } finally {
      writeFileSync(release, "exit");
      await cell.close();
      removeTempRepository(root);
    }
  },
);

test(
  "writer bridge reclaims a terminal run while a parallel run stays live and reclaims failed launches",
  { timeout: process.platform === "win32" ? 180_000 : 30000 },
  async () => {
    const sweeps: (readonly string[])[] = [],
      reclaimed: string[] = [],
      sweepWaiters = new Set<() => void>();
    const root = mkdtempSync(path.join(tmpdir(), "ha-proxy-exit-")),
      executablePath = writeProviderExecutable(
        path.join(root, "provider.mjs"),
        `
      import fs from "node:fs";
      fs.readFileSync(0, "utf8");
      console.log(JSON.stringify({ type: "thread.started", thread_id: "proxy-provider" }));
      fs.writeFileSync(process.env.TMPDIR + "/ready", "ready");
      const timer = setInterval(() => {
        if (!fs.existsSync(process.env.TMPDIR + "/release")) return;
        clearInterval(timer);
        console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
        console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
      }, 10);
    `,
      ),
      definition = {
        schema: "agent-definition-snapshot/v1" as const,
        configVersion: 1,
        instanceId: "codex-proxy",
        installationId: "installation-codex",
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
        observedAt: new Date().toISOString(),
      };
    const until = (check: () => boolean): Promise<void> =>
      waitForArrival(
        () => (check() ? true : null),
        (arrive) => {
          sweepWaiters.add(arrive);
          const stopDirectory = watchDirectoryArrival(root)(arrive);
          return () => {
            sweepWaiters.delete(arrive);
            stopDirectory();
          };
        },
      );
    cloneGoldenGitRepo(root, { variant: "store" });
    const cellInput: Parameters<typeof openRepoCell>[0] = {
      repoId: workspaceId("proxy-exit"),
      rootDir: canonicalRoot(root),
      ownerId: "proxy-test",
      runtimeDaemonRoute: {
        userRoot: path.join(root, "user"),
        daemonId: "proxy-test",
        endpoint: path.join(root, "test.sock"),
      },
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: definition.instanceId,
          name: "Codex Attached Tail",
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
      reclaimSettledRuntimeTempDirectories: (ids) => {
        sweeps.push(ids);
        for (const wake of sweepWaiters) wake();
        return [];
      },
      listRuntimeTempSessionIds: () =>
        existsSync(path.join(root, "temp"))
          ? readdirSync(path.join(root, "temp"), { withFileTypes: true })
              .filter((entry) => entry.isDirectory() && entry.name.startsWith("runtime_"))
              .map((entry) => entry.name)
          : [],
      reclaimRuntimeTempDirectory: (_instanceId, id) => {
        reclaimed.push(id);
        removeTempRepository(path.join(root, "temp", id));
        return reclaimed.length === 2
          ? Object.assign(new Error("EBUSY: bridge reclaim refusal"), { code: "EBUSY" })
          : null;
      },
      runtimeLaunch: (input, persistence) => {
        if (input.env.FAIL_LAUNCH)
          throw new RuntimeProcessStartRejected(
            Object.assign(new Error("fixture launch refused"), { code: "fixture_refused" }),
          );
        return launchNative(input, persistence);
      },
      prepareRuntimeLaunch: async (_instanceId, request) => {
        const temp = path.join(root, "temp", request.runtimeSessionId!);
        mkdirSync(temp, { recursive: true });
        return {
          definition,
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: {
            ...process.env,
            TMPDIR: path.join(root, "temp", request.runtimeSessionId!),
            ...(request.prompt.includes("fail launch") ? { FAIL_LAUNCH: "1" } : {}),
          },
          cwd: request.cwd,
          prompt: request.prompt,
        };
      },
    };
    let cell = await openRepoCell(cellInput);
    try {
      const binding = withPolicyGroup(
          { actor: { principal: { personId: "proxy-owner" }, executor: null }, source: "local" as const },
          "admin",
        ),
        taskId = "task-proxy-exit";
      for (const id of [taskId, "task-parallel-temp", "task-failed-temp"]) {
        const created = await cell.run({ kind: "task-create", taskId: id, title: id, presetId: "docs-task" }, binding);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        await realizeTaskPlanFixture(
          root,
          String(created.packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          id,
        );
        assert.equal((await cell.run({ kind: "task-start", taskId: id }, binding)).outcome, "applied");
      }
      const receipt = await cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Wait for release",
            taskId,
            dispatchKey: "proxy-exit",
          },
          binding,
        ),
        runtimeSessionId = String(receipt.runtimeSessionId);
      const temp = path.join(root, "temp", runtimeSessionId);
      await until(() => existsSync(path.join(temp, "ready")));
      assert.equal(sweeps.length, 1, "open-time sweep crosses the actual writer bridge");
      assert.deepEqual(sweeps[0], [], "an empty repo authorizes no global directories");
      const second = await cell.spawnRuntime(
        {
          runtimeInstanceId: definition.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Keep running",
          taskId: "task-parallel-temp",
          dispatchKey: "parallel-temp",
          permissionMode: "read-only",
        },
        binding,
      );
      const secondId = String(second.runtimeSessionId),
        secondTemp = path.join(root, "temp", secondId);
      await until(() => existsSync(path.join(secondTemp, "ready")));
      writeFileSync(path.join(temp, "release"), "exit");
      await cell.awaitRuntimeOutcome(runtimeSessionId);
      assert.equal(existsSync(temp), false, "terminated run's temporary contents disappear");
      assert.equal(existsSync(secondTemp), true, "parallel live run retains its TMPDIR");
      assert.ok(reclaimed.includes(runtimeSessionId));
      assert.equal(reclaimed.includes(secondId), false);
      await cell.cancelRuntime({ runtimeSessionId: secondId }, binding);
      await cell.awaitRuntimeOutcome(secondId);
      assert.equal(existsSync(secondTemp), false);
      const terminal = readDispatchStreamSummary(root, String(second.dispatchId))!.terminalOutcome!;
      assert.equal(terminal.payload.outcome, "cancelled");
      assert.match(terminal.body, /EBUSY: bridge reclaim refusal/);
      await assert.rejects(
        cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "fail launch",
            taskId: "task-failed-temp",
            dispatchKey: "failed-temp",
            permissionMode: "read-only",
          },
          binding,
        ),
        { code: "fixture_refused", message: "fixture launch refused" },
      );
      assert.equal(reclaimed.length, 3, "failed provider launch also crosses the reclaim bridge");
      assert.equal(existsSync(path.join(root, "temp", reclaimed[2]!)), false);
      // Model the settlement reclaim failure this startup sweep exists to retry: the terminal
      // runs' local directories survived their streams being archived.
      for (const id of [runtimeSessionId, secondId]) mkdirSync(path.join(root, "temp", id), { recursive: true });
      await cell.close();
      cell = await openRepoCell(cellInput);
      // Repository readiness no longer waits for node-local maintenance.
      await until(() => sweeps.length === 2);
      assert.equal(sweeps.length, 2);
      assert.deepEqual(
        [...sweeps[1]!].sort(),
        [runtimeSessionId, secondId].sort(),
        "startup bridge carries the repository's terminal IDs even after streams are archived",
      );
    } finally {
      await cell.close();
      removeTempRepository(root);
    }
  },
);

const exitReadDispatchId = "dispatch_000000000000000000000007";

for (const role of ["implementation", "reviewer"] as const) {
  test(`${role}: local stream cannot turn a denied canonical settlement into a terminal read`, (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-runtime-exit-read-"));
    t.after(() => removeTempRepository(rootDir));
    let session: RuntimeSession = {
      runtimeSessionId: "runtime-exit-read",
      instanceId: "instance-test",
      installationId: "installation-test",
      kindId: "codex",
      definitionSnapshotRef: "artifact:runtime-definition/test",
      providerSessionId: null,
      transcriptRef: null,
      launchGeneration: 1,
      liveness: "live",
      attachable: true,
      taskBindings: [],
      outcome: null,
      exitCode: null,
      resultRef: null,
      lastObservedAt: "2026-10-03T11:00:00.000Z",
    };
    const dispatch = {
      payload: {
        dispatchId: exitReadDispatchId,
        runtimeSessionId: session.runtimeSessionId,
        definitionSnapshotRef: session.definitionSnapshotRef,
        role,
      },
    };
    const admitted = lifecycleEvent("R", session.runtimeSessionId, {
        instanceId: session.instanceId,
        source: "local",
        dispatchId: exitReadDispatchId,
      }),
      projection = {
        readDispatchLifecycle: dispatchLifecycleReadOf(() => [admitted]),
        readCut: () => ({ status: "ready", watermark: 3, sourceRevision: 3 }),
        readRuntimeSession: () => session,
        readRuntimeSessions: () => [session],
        readRuntimeSessionEvents: () => [],
        readRuntimeSessionEventsByType: () => [],
        readRuntimeInstallation: () => null,
        readRuntimeInstallations: () => [],
        readRuntimeDispatch: () => dispatch,
        readTaskRuntimeBatch: () => ({ rows: [] }),
        listEntities: () => [],
      } as unknown as TaskProjection;
    const reads = makeAgentRuntimeReadModel({
      projection,
      store: { readContentBlob: () => null } as never,
      now: () => "2099-01-01T00:00:00.000Z",
    });
    const writer = openDispatchStream(rootDir, {
      dispatchId: exitReadDispatchId,
      runtimeSessionId: session.runtimeSessionId,
      taskId: null,
      executionId: null,
      instanceId: session.instanceId,
      startedAt: session.lastObservedAt,
    });
    appendRuntimeWorkerRecord(rootDir, exitReadDispatchId, { kind: "process_started", pid: process.pid });
    assert.equal(reads.session({ runtimeSessionId: session.runtimeSessionId }).session.liveness, "live");
    appendRuntimeWorkerRecord(rootDir, exitReadDispatchId, { kind: "process_exit", exitCode: 0, signal: null });
    const exited = projection.readRuntimeSession(session.runtimeSessionId)!;
    assert.equal(exited.liveness, "live");
    assert.equal(reads.session({ runtimeSessionId: session.runtimeSessionId }).session.attachCapability, "unsupported");
    assert.equal(exited.outcome, null);
    assert.equal(exited.exitCode, null);
    assert.equal(reads.session({ runtimeSessionId: session.runtimeSessionId }).settlement, null);
    assert.equal(
      reads.session({ runtimeSessionId: session.runtimeSessionId }).session.liveness,
      "live",
      "public queries retain the last accepted observation when settlement is denied",
    );
    const body = "Worker finished.\nRuntime archive publication failed: authentication_required",
      sha256 = createHash("sha256").update(body).digest("hex"),
      resultRef = `artifact:runtime-result/sha256/${sha256}`;
    writer.appendTerminalOutcome(
      {
        payload: {
          runtimeSessionId: session.runtimeSessionId,
          dispatchId: exitReadDispatchId,
          outcome: "failed",
          exitCode: 0,
          reasonCode: "runtime_archive_failed",
          resultRef,
          result: { sha256, size: Buffer.byteLength(body), mediaType: "text/plain" },
          endedAt: "2026-10-03T11:54:11.000Z",
        },
        body,
        reason: "Worker finished",
      },
      "2026-10-03T11:54:11.000Z",
    );
    const failed = projection.readRuntimeSession(session.runtimeSessionId)!;
    assert.equal(failed.liveness, "live");
    assert.equal(failed.outcome, null);
    assert.equal(failed.reasonCode, undefined);
    assert.equal(failed.exitCode, null);
    assert.equal(failed.resultRef, null);
    assert.equal(reads.overview({}).sessions[0]?.liveness, "live");
    assert.equal(reads.session({ runtimeSessionId: session.runtimeSessionId }).result, null);
    assert.equal(session.liveness, "live", "local evidence must not write the canonical projection");
    assert.equal(session.outcome, null);
    session = { ...session, liveness: "exited", attachable: false, outcome: "cancelled" };
    const canonical = projection.readRuntimeSession(session.runtimeSessionId)!;
    assert.equal(canonical.outcome, "cancelled");
    assert.equal(canonical.resultRef, null, "local terminal text must not replace a canonical outcome");
  });
}

test("local runtime claims do not establish a principal after interactive logout", async (t) => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-logout-")),
    realm = await serveKeycloak();
  t.after(async () => {
    await realm.close();
    removeTempRepository(userRoot);
  });
  realm.bind(userRoot);
  realm.keycloak.account("person-runtime-test");
  signInAt(userRoot, "person-runtime-test");
  const oidc = createIdentitySession(userRoot, {
      // The shared policy fixture implements grants; this test also exercises OIDC revocation.
      fetch: (input, init) =>
        String(input).endsWith("/protocol/openid-connect/revoke")
          ? Promise.resolve(new Response(null, { status: 204 }))
          : fetch(input, init),
    }),
    executor = { kind: "agent" as const, id: "runtime-session:runtime-test" },
    provenance = { ...auth, sessionEnvironment: { HARNESS_ACTOR: "agent:runtime-session:runtime-test" } };
  assert.equal(
    (await binding(userRoot, await oidc.bind(provenance), executor)).actor.principal.personId,
    "person-runtime-test",
  );
  await oidc.logout();
  await assert.rejects(
    binding(
      userRoot,
      {
        ...(await oidc.bind(provenance)),
        authorizationCenter: async () => {
          throw new Error("principal binding must precede online authorization");
        },
      },
      executor,
    ),
    { code: "authentication_required" },
  );
});
