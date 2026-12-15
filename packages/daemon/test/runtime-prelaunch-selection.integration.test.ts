// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell as openRepoCell, registerBootstrappedDaemonRepo } from "./repo-settings.fixture.ts";
import { signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { definition, initHarnessRepo, scheduleRuntimePorts } from "./schedule-actions.fixtures.ts";
import { cloneGoldenGitRepo } from "./fixtures/runtime-git.ts";
import { rpc } from "./fixtures/runtime-ingress.ts";
import { syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { openRuntimeInstanceStore } from "../src/daemon-host/agent-runtime-instance-store.ts";
import { openDaemonRuntimePorts } from "../src/daemon-host/daemon-runtime-ports.ts";
import { resolveRuntimeInstanceCandidates } from "../src/daemon-host/runtime-spawn-mission.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const binding = withPolicyGroup(
  {
    actor: { principal: { personId: "selection-operator" }, executor: null },
    source: "local" as const,
  },
  "admin",
);

for (const route of ["agent", "schedule"] as const) {
  for (const state of ["first-ready", "first-unavailable", "all-unavailable"] as const) {
    test(`${route} prepares candidates before any launch: ${state}`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "ha-prelaunch-selection-")),
        repoId = workspaceId(`prelaunch-selection-${route}-${state}`),
        first = { ...definition, instanceId: "codex-first" },
        second = { ...definition, instanceId: "claude-second", kindId: "claude" as const, model: "GLM-5.3" },
        attempted: string[] = [],
        launched: string[] = [];
      initHarnessRepo(
        root,
        "prelaunch-selection",
        [first, second].map(({ instanceId }) => ({ instanceId, enabled: true })),
      );
      const ports = scheduleRuntimePorts(),
        cell = await openRepoCell({
          repoId,
          rootDir: canonicalRoot(root),
          ownerId: "selection-test",
          runtimeDaemonRoute: {
            userRoot: path.join(root, ".daemon"),
            daemonId: "selection-test",
            endpoint: path.join(root, ".daemon", "daemon.sock"),
          },
          runtimeInstances: () =>
            [first, second].map((selected) => ({
              ...ports.runtimeInstances()[0],
              instanceId: selected.instanceId,
              kindId: selected.kindId,
              models: [selected.model],
              defaultModel: selected.model,
            })),
          prepareRuntimeLaunch: async (instanceId, request) => {
            assert.equal(launched.length, 0, "no worker starts while candidates are being prepared");
            attempted.push(instanceId);
            if (state === "all-unavailable" || (state === "first-unavailable" && instanceId === first.instanceId))
              throw Object.assign(new Error(`Sign in ${instanceId}`), { code: "runtime_subscription_required" });
            const selected = instanceId === first.instanceId ? first : second;
            return {
              ...(await ports.prepareRuntimeLaunch(instanceId, request)),
              definition: selected,
              installation: {
                installationId: selected.installationId,
                kindId: selected.kindId,
                executablePath: "/opt/test/codex",
                version: "1.0.0",
                observedAt: "2026-10-09T00:00:00.000Z",
              },
            };
          },
          runtimeLaunch: (launch) => {
            launched.push(launch.prompt);
            return {
              pid: syntheticStoppedPid(launched.length),
              onOutput: () => undefined,
              onErrorOutput: () => undefined,
              onExit: () => undefined,
              terminate: () => undefined,
            };
          },
        });
      try {
        await cell.run(
          {
            kind: "agent-install",
            declaration: {
              schema: "agent-declaration/v1",
              id: "ordered-agent",
              name: "Ordered Agent",
              instructions: "Inspect.",
              runtimes: [
                { type: first.kindId, model: first.model },
                { type: second.kindId, model: second.model },
              ],
            },
          },
          binding,
        );
        if (route === "schedule") {
          const created = await cell.run(
            {
              kind: "schedule-create",
              scheduleId: "ordered-probe",
              name: "Ordered probe",
              mode: "detect",
              everyMs: 60_000,
              agentId: "ordered-agent",
              mission: "Inspect.",
              idempotencyKey: "create",
            },
            binding,
          );
          assert.equal(created.outcome, "applied");
          const target = (created as unknown as { schedule: { spec: { target: object } } }).schedule.spec.target;
          assert.equal(Object.hasOwn(target, "runtimeInstanceId"), false);
          assert.equal(Object.hasOwn(target, "model"), false);
        }
        const run = () =>
          route === "agent"
            ? cell.spawnRuntime(
                { agentId: "ordered-agent", prompt: "Inspect.", cwd: { scope: "repo-root" }, dispatchKey: "run" },
                binding,
              )
            : cell.run({ kind: "schedule-run-now", scheduleId: "ordered-probe", idempotencyKey: "run" }, binding);
        if (state === "all-unavailable") {
          if (route === "agent")
            await assert.rejects(
              run(),
              /codex-first: runtime_subscription_required.*claude-second: runtime_subscription_required/u,
            );
          else {
            const result = await run();
            const schedule = (
              result as unknown as { schedule: { status: { lastRun: { outcome: string; detail: string } } } }
            ).schedule;
            assert.equal(schedule.status.lastRun.outcome, "failed");
            assert.match(
              schedule.status.lastRun.detail,
              /codex-first: runtime_subscription_required.*claude-second: runtime_subscription_required/u,
            );
          }
          assert.equal(launched.length, 0);
        } else {
          const receipt = await run();
          assert.equal(receipt.outcome, "applied");
          assert.equal(launched.length, 1);
          const runtimeSessionId =
            route === "agent"
              ? String(receipt.runtimeSessionId)
              : (receipt as unknown as { schedule: { status: { activeRun: { runtimeSessionId: string } } } }).schedule
                  .status.activeRun.runtimeSessionId;
          const { session } = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
          const selected = state === "first-ready" ? first : second;
          assert.equal(session.instanceId, selected.instanceId);
          assert.equal(session.kindId, selected.kindId);
          assert.equal(session.definitionSnapshot?.model, selected.model);
        }
        assert.deepEqual(
          attempted,
          state === "first-ready" ? [first.instanceId] : [first.instanceId, second.instanceId],
        );
      } finally {
        await cell.close();
        removeTempRepository(root);
      }
    });
  }
}

test("runtime dispatch matches a custom node provider without a repository allowlist", () => {
  assert.deepEqual(
    resolveRuntimeInstanceCandidates({
      agent: { id: "worker", name: "worker", instructions: "work", runtimes: [{ type: "codex", model: "test-model" }] },
      instances: [
        {
          instanceId: "codex-api",
          kindId: "codex",
          providerId: "openai",
          models: ["test-model"],
          defaultModel: "test-model",
          enabled: true,
          authReadiness: { status: "ready", code: null, hint: null },
        } as never,
      ],
      sessions: [],
    }),
    ["codex-api"],
  );
});

test("project A admits codex-api while project B refuses it without changing either project setting", async (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-projects-")),
    userRoot = path.join(parent, "user"),
    uid = process.getuid?.() ?? 0,
    auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: { ownerUid: uid, source: "unix-socket-filesystem-owner-boundary" },
    } as const,
    installation = {
      installationId: "installation-projects",
      kindId: "codex" as const,
      executablePath: writeProviderExecutable(path.join(parent, "provider.mjs"), "process.exit(0);\n"),
      version: "1.0.0",
      observedAt: "2026-10-11T00:00:00.000Z",
    };
  openRuntimeInstanceStore({ userRoot, discover: () => [installation] }).create({
    schemaVersion: 2,
    instanceId: "codex-api",
    name: "Codex API",
    kindId: "codex",
    installationId: installation.installationId,
    providerId: "openai",
    models: ["test-model"],
    defaultModel: "test-model",
    enabled: true,
    codex: {},
    auth: { mode: "subscription" },
  });
  signInPolicyTestUser(userRoot, "owner", ["project-a", "project-b"], "admin");
  for (const repoId of ["project-a", "project-b"]) {
    const rootDir = path.join(parent, repoId);
    cloneGoldenGitRepo(rootDir, { variant: "store" });
    writeFileSync(
      path.join(rootDir, "harness/harness.yaml"),
      "layout:\n  authoredRoot: harness\n" +
        (repoId === "project-b" ? "settings:\n  runtime:\n    allowedInstances: []\n" : ""),
    );
    registerBootstrappedDaemonRepo({ canonicalRoot: rootDir, repoId, userRoot, createConvenienceLinks: false });
    if (repoId === "project-b") {
      writeFileSync(
        path.join(rootDir, ".harness/settings.local.json"),
        JSON.stringify({
          schema: "settings-local/v1",
          locale: "en-US",
          runtime: { allowedInstances: [] },
        }),
      );
    }
  }
  let launches = 0;
  const host = await openDaemonHost({
    daemonId: "runtime-projects",
    userRoot,
    runtimeDiscover: () => [installation],
    runtimeLaunch: () => {
      launches += 1;
      return {
        pid: syntheticStoppedPid(launches),
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
      };
    },
  });
  try {
    await host.attachmentsSettled();
    const read = (repoId: string) => host.read(repoId, "repo.settings.read", {}, auth),
      beforeA = await read("project-a"),
      beforeB = await read("project-b"),
      payload = {
        runtimeInstanceId: "codex-api",
        prompt: "Project isolation",
        taskId: null,
        cwd: { scope: "repo-root" },
      },
      accepted = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId: "project-a" },
        payload: { ...payload, dispatchKey: "project-a" },
      }),
      rejected = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId: "project-b" },
        payload: { ...payload, dispatchKey: "project-b" },
      });
    assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
    assert.equal(rejected.code, "runtime_instance_not_allowed", JSON.stringify(rejected));
    assert.match(
      String(rejected.rejectionExplanation),
      /codex-api.*not allowed[\s\S]*Allowed instances: none[\s\S]*ha settings update/u,
    );
    assert.doesNotMatch(JSON.stringify(rejected), /Sign in with Keycloak/u);
    assert.equal(launches, 1);
    assert.deepEqual((await read("project-a")).lastChanged, beforeA.lastChanged);
    assert.deepEqual((await read("project-b")).lastChanged, beforeB.lastChanged);
    assert.equal(beforeA.settings.runtime?.allowedInstances, undefined);
    assert.deepEqual(beforeB.settings.runtime?.allowedInstances, []);
    t.diagnostic(`project-b-rejection ${JSON.stringify(rejected)}`);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

test("instance tier defaults, persists, updates and rejects invalid input without changing stored configuration", () => {
  const userRoot = mkdtempSync(path.join(tmpdir(), "ha-runtime-tier-"));
  const open = () =>
    openRuntimeInstanceStore({
      userRoot,
      platform: "darwin",
      env: { HOME: path.join(userRoot, "operator") },
      discover: () => [
        {
          installationId: "agy-test",
          kindId: "agy",
          executablePath: "/test/agy",
          version: "1.1.15",
          observedAt: "2026-11-14T00:00:00.000Z",
        },
      ],
    });
  try {
    const store = open();
    const created = store.command({
      kind: "runtime-instance-create",
      instanceId: "pro",
      name: "Pro",
      kindId: "agy",
      providerId: "google",
      models: ["Hydrogen"],
      authMode: "subscription",
      credentialSource: "instance",
    }).instance as Record<string, unknown>;
    assert.equal(created.tier, 1);
    store.command({ kind: "runtime-instance-update", instanceId: "pro", tier: 2 });
    assert.equal(open().read("pro").tier, 2);
    for (const tier of [0, 10, 1.5, "2", null]) {
      assert.throws(() => store.command({ kind: "runtime-instance-update", instanceId: "pro", tier }), {
        code: "invalid_runtime_tier",
      });
      assert.throws(
        () =>
          store.command({
            kind: "runtime-instance-create",
            instanceId: "invalid",
            name: "Invalid",
            kindId: "agy",
            providerId: "google",
            models: ["Hydrogen"],
            authMode: "subscription",
            credentialSource: "instance",
            tier,
          }),
        { code: "invalid_runtime_tier" },
      );
      assert.equal(store.read("pro").tier, 2);
    }
    const repoA = openDaemonRuntimePorts({ instances: store }),
      repoB = openDaemonRuntimePorts({ instances: store });
    repoA.runtimeInstanceDispatchState!.recordDispatch("pro");
    assert.equal(repoB.runtimeInstanceDispatchState!.lastDispatchedAt.get("pro"), 1);
    assert.equal(
      open().runtimeInstanceDispatchState.lastDispatchedAt.size,
      0,
      "daemon restart resets transient recency rather than reading history",
    );
  } finally {
    removeTempRepository(userRoot);
  }
});
