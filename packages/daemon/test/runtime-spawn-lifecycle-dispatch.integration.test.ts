// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import {
  type AgentDefinitionSnapshot,
  consumeKnownError,
  runtimeDefinitionSnapshotArtifact,
  type RuntimeSession,
} from "@harness-anything/kernel";
import { makeTaskEventReader, makeTaskProjection } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival } from "../../../tools/fixtures/event-arrival.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { resolveAgentRuntimeDeclaration } from "../src/daemon-host/agent-declaration-resolution.ts";
import type { AgentRuntimeSessionResult } from "../src/daemon-host/agent-runtime-contract.ts";
import { agentDefinitionSnapshotEndpoint } from "../src/daemon-host/agent-runtime-snapshot.ts";
import { makeAgentRuntimeStreamHub } from "../src/daemon-host/agent-runtime-stream.ts";
import {
  appendRuntimeWorkerRecord,
  openDispatchStream,
  readDispatchStream,
} from "../src/daemon-host/dispatch-stream.ts";
import {
  canonicalRoot,
  daemonMethodPayloadFields,
  workspaceId,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellStatus } from "../src/daemon-host/repo-cell-types.ts";
import { makeRuntimeSpawner } from "../src/daemon-host/runtime-spawner.ts";
import { TASK_WIP_LIMIT_ENV } from "../src/daemon-host/task-wip-settings.ts";
import { dispatchLifecycleReadOf, lifecycleEvent } from "./dispatch-lifecycle-read.fixtures.ts";
import { git, installation, installationFixture } from "./fixtures/runtime-ingress.ts";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { grantTestPolicyGroups, revokeTestPolicyActions, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  openFencedRepoCell,
  openBootstrappedRepoCell as openRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";

const baseUrl = "https://api.example.test/",
  definition: AgentDefinitionSnapshot = {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId: "codex-review",
    installationId: "installation-codex",
    kindId: "codex",
    providerId: "openai",
    model: "gpt-5.6-sol",
    reasoningEffort: "high",
    ...agentDefinitionSnapshotEndpoint(baseUrl),
    authMode: "api-key",
  };

function exitedChildPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (child.error) throw child.error;
  assert.ok(child.pid && child.pid > 1, "the stopped runtime fixture must have a child PID");
  assert.equal(child.status, 0);
  return child.pid;
}

test("runtime spawn publishes a canonical session and makes it visible in overview", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-spawn-"));
  const eventuallyValue = <T>(read: () => T | null | Promise<T | null>, ..._rest: unknown[]): Promise<T> =>
    waitForArrival(read, watchDirectoryArrival(root));
  try {
    git(root, "init", "-q");
    git(root, "config", "user.name", "Spawn Test");
    git(root, "config", "user.email", "spawn@example.invalid");
    git(root, "commit", "--allow-empty", "-qm", "base");
    grantTestPolicyGroups(["person-spawn"], "admin");
    let launched: unknown,
      intentWasDurable = false,
      observerPreservedAcceptedLiveness = false,
      firstExit: ((code: number | null) => void) | null = null,
      launchCount = 0;
    const cell = await openRepoCell({
      repoId: workspaceId("runtime-spawn"),
      rootDir: canonicalRoot(root),
      ownerId: "spawn-test",
      runtimeDaemonRoute: {
        userRoot: path.join(root, ".daemon-user"),
        daemonId: "runtime-spawn-test",
        endpoint: path.join(root, ".daemon-user", "daemon.sock"),
      },
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: definition.instanceId,
          name: "Codex Review",
          kindId: "codex",
          installationId: definition.installationId,
          providerId: definition.providerId,
          models: [definition.model, "gpt-5.6-terra"],
          defaultModel: definition.model,
          enabled: true,
          permissionMode: "bypass",
          codex: {
            reasoningEffort: definition.reasoningEffort,
            baseUrl,
            baseUrlConfigured: true,
            wire_api: null,
            requires_openai_auth: null,
            http_headers: null,
          },
          authMode: definition.authMode,
          authState: "configured",
          authReadiness: { status: "ready", code: null, hint: null },
          isolationState: "enforced",
        },
      ],
      prepareRuntimeLaunch: (instanceId, request) => ({
        definition: {
          ...definition,
          model: request.model ?? definition.model,
          reasoningEffort: request.effort ?? definition.reasoningEffort,
        },
        installation,
        executablePath: installation.executablePath,
        args: [
          "exec",
          "--json",
          ...(request.permissionMode ? ["--sandbox", request.permissionMode] : []),
          "--model",
          request.model ?? definition.model,
          ...(request.effort ? ["--config", `model_reasoning_effort=${JSON.stringify(request.effort)}`] : []),
          "-",
        ],
        env: {
          HOME: "/isolated/codex-review/home",
          OPENAI_API_KEY: "resolved-only-in-daemon",
        },
        cwd: request.cwd,
        prompt: request.prompt,
      }),
      runtimeLaunch: (input, persistence) => {
        intentWasDurable = makeTaskEventReader({
          repoId: "runtime-spawn",
          rootDir: root,
        })
          .read()
          .events.some((candidate) => candidate.type === "runtime_dispatch_requested");
        launched = input;
        const observer = makeTaskProjection({
            rootDir: root,
            eventStore: makeTaskEventReader({ repoId: "runtime-spawn", rootDir: root }),
          }),
          thisLaunch = launchCount++;
        observerPreservedAcceptedLiveness ||= observer
          .readRuntimeSessions()
          .some((candidate) => candidate.liveness === "live");
        const pid = syntheticStoppedPid(thisLaunch);
        appendRuntimeWorkerRecord(root, persistence.dispatchId, {
          kind: "process_started",
          occurredAt: "2026-08-30T05:42:44.000Z",
          pid,
        });
        recordStoppedFixtureContainment(persistence, pid);
        return {
          pid,
          onOutput: () => undefined,
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            if (thisLaunch === 0) firstExit = listener;
          },
          terminate: () => undefined,
        };
      },
    });
    try {
      const binding = withPolicyGroup(
        {
          actor: { principal: { personId: "person-spawn" }, executor: null },
          source: "local" as const,
        },
        "admin",
      );
      const deniedTask = await cell.run(
        { kind: "task-create", taskId: "task-runtime-policy-denied", title: "Runtime policy denied" },
        binding,
      );
      assert.equal(deniedTask.outcome, "applied", JSON.stringify(deniedTask));
      await waitForFixturePublication(cell, deniedTask.opId, binding);
      await realizeTaskPlanFixture(
        root,
        String((deniedTask as Record<string, unknown>).packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        "Runtime policy denied",
      );
      await assert.rejects(
        cell.spawnRuntime(
          {
            runtimeInstanceId: "codex-review",
            cwd: { scope: "repo-root" },
            prompt: "An unbound runtime cannot attach to an execution.",
            taskId: null,
            executionId: "execution-unbound",
            dispatchKey: "spawn-unbound-execution",
          },
          binding,
        ),
        (error: unknown) =>
          error instanceof Error && "code" in error && error.code === "runtime_execution_binding_forbidden",
      );
      await assert.rejects(
        cell.spawnRuntime(
          {
            runtimeInstanceId: "codex-review",
            permission_mode: "read-only",
            cwd: { scope: "repo-root" },
            prompt: "Reject the misspelled field",
            taskId: null,
            dispatchKey: "spawn-unknown-field",
          },
          binding,
        ),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "invalid_runtime_spawn" &&
          error.message.startsWith(
            'Runtime spawn payload contains an unknown field "permission_mode"; allowed fields: ',
          ) &&
          daemonMethodPayloadFields("repo.agentRuntime.spawn").every((field) =>
            error.message.includes(JSON.stringify(field)),
          ),
      );
      await assert.rejects(
        cell.cancelRuntime({ runtimeSessionId: "missing", force: true }, binding),
        (error: unknown) =>
          error instanceof Error &&
          "code" in error &&
          error.code === "invalid_runtime_cancel" &&
          error.message ===
            `Runtime cancel payload contains an unknown field "force"; allowed fields: ${[...new Set([...daemonMethodPayloadFields("repo.agentRuntime.cancel"), "escalation"])].map((field) => JSON.stringify(field)).join(", ")}.`,
      );
      const receipt = await cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-review",
          cwd: { scope: "repo-root" },
          prompt: "Inspect the repository",
          taskId: null,
          dispatchKey: "spawn-once",
        },
        withPolicyGroup(
          {
            actor: { principal: { personId: "person-spawn" }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(receipt.outcome, "applied");
      assert.equal(intentWasDurable, true);
      assert.equal(observerPreservedAcceptedLiveness, true);
      const { env: firstEnv, ...firstLaunch } = launched as {
        readonly env: NodeJS.ProcessEnv;
        readonly [key: string]: unknown;
      };
      assert.deepEqual(firstLaunch, {
        definition,
        installation,
        executablePath: "/opt/witnessed/codex",
        args: ["exec", "--json", "--model", "gpt-5.6-sol", "-"],
        cwd: canonicalRoot(root),
        prompt: "Inspect the repository",
      });
      assert.equal(firstEnv.HOME, "/isolated/codex-review/home");
      assert.equal(firstEnv.OPENAI_API_KEY, "resolved-only-in-daemon");
      assert.equal(firstEnv.HARNESS_WORKER_PERMISSION_MODE, "full");
      const events = makeTaskEventReader({ repoId: "runtime-spawn", rootDir: root }).read().events,
        observed = events.find((candidate) => candidate.type === "runtime_installation_observed"),
        dispatch = events.find((candidate) => candidate.type === "runtime_dispatch_requested"),
        started = events.find((candidate) => candidate.type === "runtime_session_started"),
        redundantLive = events.find(
          (candidate) =>
            candidate.type === "runtime_session_liveness_changed" &&
            candidate.payload.runtimeSessionId === receipt.runtimeSessionId &&
            candidate.payload.liveness === "live",
        );
      assert.equal(
        observed?.type === "runtime_installation_observed" && observed.payload.installationId,
        definition.installationId,
      );
      assert.equal(
        observed?.type === "runtime_installation_observed" && observed.payload.version,
        installation.version,
      );
      assert.ok(events.indexOf(observed!) < events.indexOf(dispatch!));
      assert.ok(events.indexOf(dispatch!) < events.indexOf(started!));
      // dec_3E49EDAB95D138B044C8C40169: started already projects live; its equal liveness write is no_changes.
      assert.equal(redundantLive, undefined);
      assert.equal(
        dispatch?.type === "runtime_dispatch_requested" && dispatch.payload.instanceId,
        definition.instanceId,
      );
      assert.equal(
        dispatch?.type === "runtime_dispatch_requested" && dispatch.payload.installationId,
        definition.installationId,
      );
      assert.deepEqual(
        dispatch?.type === "runtime_dispatch_requested" && dispatch.payload.definitionSnapshot,
        definition,
      );
      const definitionArtifact = runtimeDefinitionSnapshotArtifact(definition);
      assert.equal(
        dispatch?.type === "runtime_dispatch_requested" && dispatch.payload.definitionSnapshotRef,
        definitionArtifact.ref,
      );
      assert.equal(
        Buffer.from(
          makeTaskEventReader({ repoId: "runtime-spawn", rootDir: root }).readContentBlob(
            definitionArtifact.claim.sha256,
          )!,
        ).toString("utf8"),
        definitionArtifact.body,
      );
      assert.equal(started?.type === "runtime_session_started" && started.payload.instanceId, definition.instanceId);
      assert.equal(
        started?.type === "runtime_session_started" && started.payload.installationId,
        definition.installationId,
      );
      assert.equal(
        started?.type === "runtime_session_started" && started.payload.definitionSnapshotRef,
        dispatch?.type === "runtime_dispatch_requested" && dispatch.payload.definitionSnapshotRef,
      );
      const { session } = await eventuallyValue(async () => {
        const overview = await cell.read("repo.agentRuntime.overview", {}),
          projected = overview.sessions.find((candidate) => candidate.runtimeSessionId === receipt.runtimeSessionId);
        return projected?.liveness === "live" ? { session: projected } : null;
      });
      assert.equal(session?.instanceId, definition.instanceId);
      assert.deepEqual(session?.definitionSnapshot, definition);
      assert.equal(session?.definitionSnapshotPersisted, true);
      assert.equal(session?.liveness, "live");
      assert.equal(session?.semanticState, "running");

      // Sanitized copies of the Codex JSONL frame shapes captured from a real
      // provider stream on 2026-08-30, followed by its native process exit.
      for (const event of [
        { type: "thread.started", thread_id: "provider-live-after-launch" },
        { type: "turn.started" },
        {
          type: "item.completed",
          item: { id: "message", type: "agent_message", text: "runtime stayed live" },
        },
        { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } },
      ])
        appendRuntimeWorkerRecord(root, String(receipt.dispatchId), {
          kind: "provider_event",
          occurredAt: "2026-08-30T05:42:45.000Z",
          event,
        });
      appendRuntimeWorkerRecord(root, String(receipt.dispatchId), {
        kind: "process_exit",
        occurredAt: "2026-08-30T05:42:46.000Z",
        exitCode: 0,
        signal: null,
      });
      assert.ok(firstExit, "runtime exit listener must be attached before the provider exits");
      firstExit(0);
      const settled = await eventuallyValue(async () => {
        // The unscoped overview defaults to live sessions only; the explicit paging lane is the
        // deliberate history read that still surfaces exited sessions.
        const projected = (await cell.read("repo.agentRuntime.overview", { limit: 64 })).sessions.find(
          (candidate) => candidate.runtimeSessionId === receipt.runtimeSessionId,
        );
        return projected?.liveness === "exited" ? projected : null;
      });
      assert.equal(settled?.liveness, "exited");
      assert.notEqual(settled?.semanticState, "running");
      const alternate = await cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-review",
          model: "gpt-5.6-terra",
          cwd: { scope: "repo-root" },
          prompt: "Inspect with alternate model",
          taskId: null,
          dispatchKey: "spawn-terra",
        },
        withPolicyGroup(
          {
            actor: { principal: { personId: "person-spawn" }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(alternate.outcome, "applied");
      const { env: alternateEnv, ...alternateLaunch } = launched as {
        readonly env: NodeJS.ProcessEnv;
        readonly [key: string]: unknown;
      };
      assert.deepEqual(alternateLaunch, {
        definition: { ...definition, model: "gpt-5.6-terra" },
        installation,
        executablePath: "/opt/witnessed/codex",
        args: ["exec", "--json", "--model", "gpt-5.6-terra", "-"],
        cwd: canonicalRoot(root),
        prompt: "Inspect with alternate model",
      });
      assert.equal(alternateEnv.HOME, "/isolated/codex-review/home");
      assert.equal(alternateEnv.OPENAI_API_KEY, "resolved-only-in-daemon");
      assert.equal(alternateEnv.HARNESS_WORKER_PERMISSION_MODE, "full");
      const low = await cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-review",
          effort: "low",
          cwd: { scope: "repo-root" },
          prompt: "Mechanical task",
          taskId: null,
          dispatchKey: "spawn-low",
        },
        withPolicyGroup(
          {
            actor: { principal: { personId: "person-spawn" }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(low.outcome, "applied");
      const { env: lowEnv, ...lowLaunch } = launched as {
        readonly env: NodeJS.ProcessEnv;
        readonly [key: string]: unknown;
      };
      assert.deepEqual(lowLaunch, {
        definition: { ...definition, reasoningEffort: "low" },
        installation,
        executablePath: "/opt/witnessed/codex",
        args: ["exec", "--json", "--model", "gpt-5.6-sol", "--config", 'model_reasoning_effort="low"', "-"],
        cwd: canonicalRoot(root),
        prompt: "Mechanical task",
      });
      assert.equal(lowEnv.HOME, "/isolated/codex-review/home");
      assert.equal(lowEnv.OPENAI_API_KEY, "resolved-only-in-daemon");
      assert.equal(lowEnv.HARNESS_WORKER_PERMISSION_MODE, "full");
      const locked = await cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-review",
          permissionMode: "read-only",
          cwd: { scope: "repo-root" },
          prompt: "Locked task",
          taskId: null,
          dispatchKey: "spawn-locked",
        },
        withPolicyGroup(
          {
            actor: { principal: { personId: "person-spawn" }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(locked.outcome, "applied");
      const { env: lockedEnv } = launched as { readonly env: NodeJS.ProcessEnv };
      assert.ok(lockedEnv.HARNESS_EXECUTION_CREDENTIAL, "read-only launch receives a daemon execution credential");
      assert.deepEqual((launched as { args: string[] }).args, [
        "exec",
        "--json",
        "--sandbox",
        "read-only",
        "--model",
        "gpt-5.6-sol",
        "-",
      ]);
      const xhigh = await cell.spawnRuntime(
        {
          runtimeInstanceId: "codex-review",
          effort: "xhigh",
          cwd: { scope: "repo-root" },
          prompt: "Hard task",
          taskId: null,
          dispatchKey: "spawn-xhigh",
        },
        withPolicyGroup(
          {
            actor: { principal: { personId: "person-spawn" }, executor: null },
            source: "local",
          },
          "admin",
        ),
      );
      assert.equal(xhigh.outcome, "applied");
      const { env: xhighEnv, ...xhighLaunch } = launched as {
        readonly env: NodeJS.ProcessEnv;
        readonly [key: string]: unknown;
      };
      assert.deepEqual(xhighLaunch, {
        definition: { ...definition, reasoningEffort: "xhigh" },
        installation,
        executablePath: "/opt/witnessed/codex",
        args: ["exec", "--json", "--model", "gpt-5.6-sol", "--config", 'model_reasoning_effort="xhigh"', "-"],
        cwd: canonicalRoot(root),
        prompt: "Hard task",
      });
      assert.equal(xhighEnv.HOME, "/isolated/codex-review/home");
      assert.equal(xhighEnv.OPENAI_API_KEY, "resolved-only-in-daemon");
      assert.equal(xhighEnv.HARNESS_WORKER_PERMISSION_MODE, "full");
      const current = await cell.read("repo.agentRuntime.overview", {});
      assert.deepEqual(
        current.instances,
        [],
        "public repository observations do not expose machine instance configuration",
      );
      assert.equal(
        session.definitionSnapshot?.reasoningEffort,
        "high",
        "later launch overrides cannot rewrite an accepted definition",
      );
      await assert.rejects(
        cell.spawnRuntime(
          {
            kindId: "codex",
            installationId: "installation-codex",
            profileId: "default",
            cwd: { scope: "repo-root" },
            prompt: "Legacy",
            taskId: null,
            dispatchKey: "legacy",
          },
          binding,
        ),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "invalid_runtime_spawn",
      );
      revokeTestPolicyActions("person-spawn", "runtime-spawn", ["runtime-run"]);
      for (const taskId of [null, "task-runtime-policy-denied"] as const) {
        await assert.rejects(
          cell.spawnRuntime(
            {
              runtimeInstanceId: "codex-review",
              cwd: { scope: "repo-root" },
              prompt: "Runtime policy is required.",
              taskId,
              dispatchKey: `spawn-policy-denied-${taskId ?? "unbound"}`,
            },
            binding,
          ),
          (error: unknown) => error instanceof Error && "code" in error && error.code === "authorization_denied",
        );
      }
    } finally {
      await cell.close();
    }
  } finally {
    removeTempRepository(root);
  }
});

test("runtime claim rejects a retired Agent through the spawn entry", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-retired-agent-"));
  const eventuallyValue = <T>(read: () => T | null | Promise<T | null>, ..._rest: unknown[]): Promise<T> =>
    waitForArrival(read, watchDirectoryArrival(root));
  git(root, "init", "-q");
  git(root, "config", "user.name", "Retired Agent Test");
  git(root, "config", "user.email", "retired-agent@example.invalid");
  git(root, "commit", "--allow-empty", "-qm", "base");
  let onExit: ((code: number | null) => void) | null = null;
  const binding = withPolicyGroup(
    { actor: { principal: { personId: "person-retired-agent" }, executor: null }, source: "local" as const },
    "admin",
  );
  const cell = await openRepoCell({
    repoId: workspaceId("runtime-retired-agent"),
    rootDir: canonicalRoot(root),
    ownerId: "runtime-retired-agent-test",
    runtimeInstances: () => [
      {
        schemaVersion: 2,
        instanceId: definition.instanceId,
        name: "Retired Agent Runtime",
        kindId: definition.kindId,
        installationId: definition.installationId,
        providerId: definition.providerId,
        models: [definition.model],
        defaultModel: definition.model,
        enabled: true,
        permissionMode: "workspace-write",
        codex: {},
        authMode: definition.authMode,
        authState: "configured" as const,
        authReadiness: { status: "ready" as const, code: null, hint: null },
        isolationState: "enforced" as const,
      },
    ],
    prepareRuntimeLaunch: (_instanceId, request) => ({
      definition,
      installation,
      executablePath: installation.executablePath,
      args: [],
      env: {},
      cwd: request.cwd,
      prompt: request.prompt,
    }),
    runtimeLaunch: (_prepared, persistence) => {
      const pid = exitedChildPid();
      recordStoppedFixtureContainment(persistence, pid);
      return {
        pid,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: (listener) => {
          onExit = listener;
        },
        terminate: () => undefined,
      };
    },
  });
  try {
    const installed = await cell.run(
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "retired-runtime-agent",
          name: "Retired Runtime Agent",
          instructions: "Run the retired runtime claim probe.",
          runtimes: [{ type: "codex" }],
        },
        dispatchKey: "retired-runtime-install",
      },
      binding,
    );
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    const claimedBeforeRetire = await cell.spawnRuntime(
      {
        runtimeInstanceId: definition.instanceId,
        agentId: "retired-runtime-agent",
        cwd: { scope: "repo-root" },
        prompt: "This claim completes before retirement.",
        taskId: null,
        dispatchKey: "claim-before-retire",
      },
      binding,
    );
    assert.equal(claimedBeforeRetire.outcome, "applied", JSON.stringify(claimedBeforeRetire));
    const retired = await cell.run(
      {
        kind: "agent-retire",
        agentId: "retired-runtime-agent",
        reason: "stop accepting claims",
        dispatchKey: "retired-runtime-retire",
      },
      binding,
    );
    assert.equal(retired.outcome, "applied", JSON.stringify(retired));
    onExit?.(0);
    // The settle predicate reads the local terminal record one queued write before the daemon
    // publishes the canonical outcome. Wait for that event itself; sampling the ledger at the
    // predicate races the writer queue (the same mechanism that reddened the completion-review
    // fixture under CI load).
    const settledReader = makeTaskEventReader({ repoId: "runtime-retired-agent", rootDir: root });
    try {
      const settled = await eventuallyValue(
        () =>
          settledReader
            .read()
            .events.find(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === claimedBeforeRetire.runtimeSessionId,
            ) ?? null,
        3_000,
      );
      assert.equal(settled.type, "runtime_session_outcome_observed");
    } finally {
      await settledReader.drain();
    }
    await assert.rejects(
      cell.spawnRuntime(
        {
          runtimeInstanceId: definition.instanceId,
          agentId: "retired-runtime-agent",
          cwd: { scope: "repo-root" },
          prompt: "This claim must be rejected.",
          taskId: null,
          dispatchKey: "retired-runtime-claim",
        },
        binding,
      ),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === "agent_retired",
    );
  } finally {
    await cell.close();
    removeTempRepository(root);
  }
});

test(
  "explicit runtime cancel terminates every detached native provider descendant group",
  { skip: process.platform === "win32" ? "requires POSIX process-group semantics" : false },
  async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-runtime-detached-cancel-")),
      root = path.join(parent, "repo"),
      pidFile = path.join(parent, "provider-pids.json"),
      repoId = "runtime-detached-cancel",
      executablePath = writeProviderExecutable(
        path.join(parent, "cancel-tree-provider.mjs"),
        `import fs from "node:fs"; import { spawn } from "node:child_process";\nfs.readFileSync(0, "utf8"); const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore", detached: true }); child.unref(); fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid])); console.log(JSON.stringify({ type: "thread.started", thread_id: "provider-cancel-tree" })); setInterval(() => undefined, 1000);\n`,
      ),
      installation = installationFixture("codex", executablePath),
      instance = {
        schemaVersion: 2 as const,
        instanceId: "codex-cancel-tree",
        name: "Codex Cancel Tree",
        kindId: "codex" as const,
        installationId: installation.installationId,
        providerId: "openai",
        models: ["codex-model"],
        defaultModel: "codex-model",
        enabled: true,
        permissionMode: "workspace-write" as const,
        codex: {},
        authMode: "subscription" as const,
        authState: "configured" as const,
        authReadiness: { status: "ready" as const, code: null, hint: null },
        isolationState: "enforced" as const,
      },
      preparedDefinition: AgentDefinitionSnapshot = {
        schema: "agent-definition-snapshot/v1",
        configVersion: 1,
        instanceId: "codex-cancel-tree",
        installationId: installation.installationId,
        kindId: "codex",
        providerId: "openai",
        model: "codex-model",
        reasoningEffort: null,
        endpointKind: "official",
        baseUrlHash: null,
        authMode: "subscription",
      };
    const eventuallyValue = <T>(read: () => T | null | Promise<T | null>, ..._rest: unknown[]): Promise<T> =>
      waitForArrival(read, watchDirectoryArrival(parent));
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined,
      runtimeSessionId = "",
      pids: number[] = [];
    try {
      initIngressRepo(root, 4310);
      grantTestPolicyGroups(["person-cancel-tree"], "admin");
      cell = await openRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonicalRoot(root),
        ownerId: "cancel-tree",
        runtimeInstances: () => [instance],
        prepareRuntimeLaunch: async (_instanceId, request) => ({
          definition: preparedDefinition,
          installation,
          executablePath,
          args: ["exec", "--json", "--model", "codex-model", "-"],
          env: process.env,
          cwd: request.cwd,
          prompt: request.prompt,
        }),
      });
      const spawned = await cell.spawnRuntime(
        {
          runtimeInstanceId: instance.instanceId,
          cwd: { scope: "repo-root" },
          prompt: "Wait for cancellation",
          taskId: null,
          dispatchKey: "cancel-tree",
        },
        withPolicyGroup(
          {
            actor: {
              principal: { personId: "person-cancel-tree" },
              executor: null,
            },
            source: "local",
          },
          "admin",
        ),
      );
      runtimeSessionId = String(spawned.runtimeSessionId);
      pids = await eventuallyValue(() => {
        try {
          const values = JSON.parse(readFileSync(pidFile, "utf8")) as number[];
          return values.length === 2 && values.every((pid) => Number.isInteger(pid) && pid > 0) ? values : null;
        } catch {
          return null;
        }
      });
      const hostPid = await eventuallyValue(() => {
        try {
          const records = readDispatchStream(root, String(spawned.dispatchId))?.records ?? [],
            pid = records.find((record) => record.kind === "process_started")?.pid;
          return Number.isInteger(pid) && Number(pid) > 0 ? Number(pid) : null;
        } catch {
          return null;
        }
      });
      pids = [hostPid, ...pids];
      assert.equal(
        (
          await cell.cancelRuntime(
            { runtimeSessionId },
            withPolicyGroup(
              {
                actor: {
                  principal: { personId: "person-cancel-tree" },
                  executor: null,
                },
                source: "local",
              },
              "admin",
            ),
          )
        ).detail,
        "cancelled",
      );
      const cancelledSession = await eventuallyValue(async () => {
        const read = await cell!.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
        return read.session.activity.outcome === "cancelled" ? read.session : null;
      });
      assert.equal(cancelledSession.activity.outcome, "cancelled");
      const descendants = await eventuallyValue(
        () =>
          readDispatchStream(root, String(spawned.dispatchId))?.records.find(
            (record) => record.kind === "process_descendants",
          ) ?? null,
      );
      assert.deepEqual(
        (descendants.pids as number[]).slice().sort((left, right) => left - right),
        pids.slice().sort((left, right) => left - right),
      );
      const survivors = pids.filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      assert.deepEqual(survivors, [], `cancel survivors: ${JSON.stringify(survivors)}`);
      t.diagnostic(`cancel descendants=${JSON.stringify(pids)} survivors=${JSON.stringify(survivors)}`);
    } finally {
      if (runtimeSessionId)
        try {
          await cell?.cancelRuntime(
            { runtimeSessionId },
            withPolicyGroup(
              {
                actor: {
                  principal: { personId: "person-cancel-tree" },
                  executor: null,
                },
                source: "local",
              },
              "admin",
            ),
          );
        } catch (error) {
          consumeKnownError(error);
        }
      await cell?.close();
      for (const pid of pids)
        try {
          process.kill(pid, "SIGTERM");
        } catch (error) {
          consumeKnownError(error);
        }
      removeTempRepository(parent);
    }
  },
);

test("runtime resolver preserves installed declarations across missing and orphaned projections", () => {
  const declaration = {
    schema: "agent-declaration/v1",
    id: "projection-agent",
    name: "Projection Agent",
    instructions: "",
    runtimes: [{ type: "codex" }],
  } as const;
  assert.equal(resolveAgentRuntimeDeclaration(declaration, null).id, declaration.id);
  assert.equal(
    resolveAgentRuntimeDeclaration(declaration, { freshness: "orphaned", value: { lifecycleState: "retired" } })
      .lifecycleState,
    undefined,
  );
  assert.equal(
    resolveAgentRuntimeDeclaration(declaration, { freshness: "current", value: { lifecycleState: "configured" } })
      .lifecycleState,
    "configured",
  );
});

test("dispatch reclaims an orphaned task lease after stop proof without a manual release", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-orphan-lease-"));
  // The stall watchdog measures idleness on the wall clock while this cell's `now` is injected:
  // a fixed past date arms it with zero remaining and settles the "live" fixture runtime, whose
  // terminal stall releases the lease this test needs orphaned. Anchor the injected clock at wall
  // time; advancing it past the lease TTL still orphans the lease without crossing the real one.
  let clock = new Date().toISOString();
  try {
    initIngressRepo(root, 4313);
    grantTestPolicyGroups(["person-orphan-lease", "person-orphan-stranger"], "admin");
    const cell = await openRepoCell({
      repoId: workspaceId("runtime-orphan-lease"),
      rootDir: canonicalRoot(root),
      ownerId: "orphan-lease-test",
      now: () => clock,
      runtimeDaemonRoute: {
        userRoot: path.join(root, ".daemon-user"),
        daemonId: "orphan-lease-test",
        endpoint: path.join(root, ".daemon-user", "daemon.sock"),
      },
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: definition.instanceId,
          name: "Codex Orphan Lease",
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
      prepareRuntimeLaunch: async (_instanceId, request) => ({
        definition,
        installation,
        executablePath: installation.executablePath,
        args: ["exec", "--json", "-"],
        env: process.env,
        cwd: request.cwd,
        prompt: request.prompt,
      }),
      runtimeLaunch: (_prepared, persistence) => {
        const pid = exitedChildPid();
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
    try {
      const taskId = "task-runtime-orphan-lease",
        binding = withPolicyGroup(
          {
            actor: { principal: { personId: "person-orphan-lease" }, executor: null },
            source: "local" as const,
          },
          "admin",
        );
      const spawn = (dispatchKey: string, prompt: string, actor: Parameters<typeof cell.spawnRuntime>[1] = binding) =>
        cell.spawnRuntime(
          { runtimeInstanceId: definition.instanceId, cwd: { scope: "repo-root" }, taskId, dispatchKey, prompt },
          actor,
        );
      const created = await cell.run({ kind: "task-create", taskId, title: "Orphan lease dispatch" }, binding);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(
        root,
        String((created as Record<string, unknown>).packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        "Orphan lease dispatch",
      );
      const initial = await spawn("orphan-lease-initial", "Hold the task before the lease expires.");
      assert.equal(initial.outcome, "applied", JSON.stringify(initial));
      const initialProjection = makeTaskProjection({
        rootDir: root,
        eventStore: makeTaskEventReader({ repoId: "runtime-orphan-lease", rootDir: root }),
        now: () => clock,
      });
      let expiresAt: string;
      try {
        const lease = initialProjection.read(taskId).snapshot.lease;
        assert.equal(lease?.phase, "held");
        assert.equal(lease?.actor.executor?.id, `runtime-session:${initial.runtimeSessionId}`);
        assert.ok(lease?.expiresAt);
        expiresAt = lease.expiresAt;
      } finally {
        initialProjection.close();
      }
      const held = String(
        ((await cell.run({ kind: "task-show", taskId }, binding)) as Record<string, unknown>).summary,
      );
      assert.match(held, /\nlease: [^\n]*phase=held/u, held);
      // Expire the real dispatch lease without a manual `ha task release`.
      clock = new Date(Date.parse(expiresAt) + 1_000).toISOString();
      const lapsed = String(
        ((await cell.run({ kind: "task-show", taskId }, binding)) as Record<string, unknown>).summary,
      );
      assert.match(lapsed, /\nlease: [^\n]*phase=orphaned/u, lapsed);
      // Expiry does not prove that the previous writer stopped; canonical stop proof is required.
      await assert.rejects(spawn("orphan-lease-unproven", "Reclaim before stop proof."), {
        code: "runtime_task_writer_conflict",
        message: new RegExp(String(initial.runtimeSessionId), "u"),
      });
      const stopped = await cell.runtimeIngress(
        {
          kind: "event",
          type: "runtime_session_exited",
          opId: "orphan-lease-proven-stop",
          payload: { runtimeSessionId: String(initial.runtimeSessionId) },
        },
        binding,
      );
      assert.equal(stopped.outcome, "applied", JSON.stringify(stopped));
      // Only the same principal or the task owner may reclaim it; another person is refused.
      await assert.rejects(
        spawn(
          "orphan-lease-stranger",
          "Reclaim another person's orphaned lease.",
          withPolicyGroup(
            {
              actor: { principal: { personId: "person-orphan-stranger" }, executor: null },
              source: "local",
            },
            "admin",
          ),
        ),
        /same principal reclaiming an orphaned lease/u,
      );
      const receipt = await spawn("orphan-lease-reclaim", "Reclaim the orphaned lease and continue the task.");
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      const projection = makeTaskProjection({
        rootDir: root,
        eventStore: makeTaskEventReader({ repoId: "runtime-orphan-lease", rootDir: root }),
        now: () => clock,
      });
      try {
        const snapshot = projection.read(taskId).snapshot;
        assert.equal(snapshot.lease?.phase, "held");
        assert.deepEqual(snapshot.lease?.actor.executor, {
          kind: "agent",
          id: `runtime-session:${receipt.runtimeSessionId}`,
        });
      } finally {
        projection.close();
      }
    } finally {
      await cell.close();
    }
  } finally {
    removeTempRepository(root);
  }
});

test("runtime dispatch of a planned task is rejected at a full worktable", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-runtime-wip-full-"));
  const previousLimit = process.env[TASK_WIP_LIMIT_ENV];
  process.env[TASK_WIP_LIMIT_ENV] = "1";
  let launchCount = 0;
  try {
    initIngressRepo(root, 4312);
    grantTestPolicyGroups(["person-wip-full"], "admin");
    const cell = await openRepoCell({
      repoId: workspaceId("runtime-wip-full"),
      rootDir: canonicalRoot(root),
      ownerId: "runtime-wip-full-test",
      runtimeDaemonRoute: {
        userRoot: path.join(root, ".daemon-user"),
        daemonId: "runtime-wip-full-test",
        endpoint: path.join(root, ".daemon-user", "daemon.sock"),
      },
      runtimeInstances: () => [
        {
          schemaVersion: 2,
          instanceId: definition.instanceId,
          name: "Codex WIP Full",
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
      prepareRuntimeLaunch: async (_instanceId, request) => ({
        definition,
        installation,
        executablePath: installation.executablePath,
        args: ["exec", "--json", "-"],
        env: process.env,
        cwd: request.cwd,
        prompt: request.prompt,
      }),
      runtimeLaunch: () => {
        launchCount += 1;
        assert.fail("a dispatch rejected by the worktable limit must not launch");
      },
    });
    try {
      const binding = withPolicyGroup(
        {
          actor: { principal: { personId: "person-wip-full" }, executor: null },
          source: "local" as const,
        },
        "admin",
      );
      const occupant = await cell.run(
        { kind: "task-create", taskId: "task-wip-full-occupant", title: "Occupant" },
        binding,
      );
      assert.equal(occupant.outcome, "applied");
      await waitForFixturePublication(cell, occupant.opId, binding);
      await realizeTaskPlanFixture(
        root,
        String((occupant as Record<string, unknown>).packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        "Occupant",
      );
      assert.equal(
        (
          await cell.run(
            { kind: "task-start", taskId: "task-wip-full-occupant", executionId: "execution-wip-full-occupant" },
            binding,
          )
        ).outcome,
        "applied",
      );
      const planned = await cell.run(
        { kind: "task-create", taskId: "task-wip-full-planned", title: "Planned dispatch target" },
        binding,
      );
      assert.equal(planned.outcome, "applied");
      await waitForFixturePublication(cell, planned.opId, binding);
      await realizeTaskPlanFixture(
        root,
        String((planned as Record<string, unknown>).packagePath),
        (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        "Planned dispatch target",
      );
      await assert.rejects(
        cell.spawnRuntime(
          {
            runtimeInstanceId: definition.instanceId,
            cwd: { scope: "repo-root" },
            prompt: "Dispatch a planned task while the worktable is full",
            taskId: "task-wip-full-planned",
            dispatchKey: "wip-full-dispatch",
          },
          binding,
        ),
        (error: unknown) => error instanceof Error && "code" in error && error.code === "task_wip_limit_reached",
      );
      assert.equal(launchCount, 0, "the rejected dispatch must not launch a provider");
    } finally {
      await cell.close();
    }
  } finally {
    if (previousLimit === undefined) delete process.env[TASK_WIP_LIMIT_ENV];
    else process.env[TASK_WIP_LIMIT_ENV] = previousLimit;
    removeTempRepository(root);
  }
});

function initIngressRepo(root: string, uid: number): void {
  mkdirSync(path.join(root, "harness"), { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.name", "Spawn Test");
  git(root, "config", "user.email", "spawn@example.invalid");
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: runtime-spawn-ingress\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  writeFileSync(
    path.join(root, "harness/people.yaml"),
    `${JSON.stringify({ schema: "harness-people/v1", people: [{ personId: "owner", displayName: "Owner", roles: ["owner"], credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(uid) }] }], roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write"] }] }, null, 2)}\n`,
  );
  git(root, "add", "harness");
  git(root, "commit", "-qm", "fixture");
}

// Consolidated verbatim from packages/daemon/test/runtime-adoption-ready.integration.test.ts
describe("runtime-adoption-ready", () => {
  for (const fault of ["authorization hold", "HEAD timeout", "HEAD signal"] as const) {
    test(
      `the ledger stays writable through ${fault} and preserves the recovering lease`,
      { skip: process.platform === "win32" && fault !== "authorization hold" },
      async () => {
        const caseId = fault.replaceAll(" ", "-").toLowerCase();
        const rootDir = mkdtempSync(path.join(tmpdir(), "ha-adoption-ready-")),
          statuses: RepoCellStatus[] = [],
          definition: AgentDefinitionSnapshot = {
            schema: "agent-definition-snapshot/v1",
            configVersion: 1,
            instanceId: "adoption-ready-codex",
            installationId: "adoption-ready-installation",
            kindId: "codex",
            providerId: "openai",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
            endpointKind: "custom",
            baseUrlHash: "sha256:289d412cd8961bf0",
            authMode: "api-key",
          },
          installation = {
            installationId: definition.installationId,
            kindId: definition.kindId,
            executablePath: "/opt/witnessed/codex",
            version: "1.0.0",
            observedAt: "2026-09-13T00:00:00.000Z",
          };
        const recoveryEntered = Promise.withResolvers<void>(),
          authorization = Promise.withResolvers<void>(),
          outcomes = Promise.withResolvers<void>(),
          failedRecovery = Promise.withResolvers<void>();
        const oldPath = process.env.PATH;
        const realGit =
          fault === "authorization hold" ? null : execFileSync("which", ["git"], { encoding: "utf8" }).trim();
        const observedOutcomes = new Set<string>();
        let holdRecovery = false;
        let opening: ReturnType<typeof openRepoCell> | undefined;
        let launches = 0,
          cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
        try {
          mkdirSync(path.join(rootDir, "harness"));
          writeFileSync(
            path.join(rootDir, "harness/harness.yaml"),
            "schema: harness-anything/v1\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
          );
          for (const args of [
            ["init", "-q"],
            ["config", "user.name", "Adoption Test"],
            ["config", "user.email", "adoption@example.test"],
            ["add", "harness"],
            ["commit", "-qm", "fixture"],
          ])
            execFileSync("git", args, { cwd: rootDir, stdio: "pipe" });
          const binding = withPolicyGroup(
            { actor: { principal: { personId: "adoption-ready-operator" }, executor: null }, source: "local" as const },
            "admin",
          );
          const input = {
            repoId: workspaceId(`adoption-ready-${caseId}`),
            rootDir: canonicalRoot(rootDir),
            ownerId: `adoption-ready-${caseId}`,
            runtimeDaemonRoute: {
              userRoot: path.join(rootDir, ".daemon-user"),
              daemonId: `adoption-ready-${caseId}`,
              endpoint: path.join(rootDir, ".daemon-user/daemon.sock"),
            },
            identitySession: async () => {
              if (holdRecovery) {
                recoveryEntered.resolve();
                await authorization.promise;
              }
              return binding.identityAuthorization.session;
            },
            onStatus: (status: RepoCellStatus) => statuses.push(status),
            recordLifecycle: (entry: { event: string }) => {
              if (entry.event === "runtime_recovery_failed") failedRecovery.resolve();
            },
            onRuntimeOutcome: (event: { payload: { runtimeSessionId: string } }) => {
              observedOutcomes.add(event.payload.runtimeSessionId);
              if (observedOutcomes.size === (fault === "authorization hold" ? 2 : 1)) outcomes.resolve();
            },
            runtimeInstances: () => [
              {
                schemaVersion: 2 as const,
                instanceId: definition.instanceId,
                name: "Adoption Ready",
                kindId: definition.kindId,
                installationId: definition.installationId,
                providerId: definition.providerId,
                models: [definition.model],
                defaultModel: definition.model,
                enabled: true,
                permissionMode: "workspace-write" as const,
                codex: {},
                authMode: definition.authMode,
                authState: "configured" as const,
                authReadiness: { status: "ready" as const, code: null, hint: null },
                isolationState: "enforced" as const,
              },
            ],
            prepareRuntimeLaunch: async (_instanceId: string, request: { cwd: string; prompt: string }) => ({
              definition,
              installation,
              executablePath: installation.executablePath,
              args: ["exec", "--json", "-"],
              env: process.env,
              cwd: request.cwd,
              prompt: request.prompt,
            }),
            // The child has stopped without an exit record: reopening must recover through the real queue.
            runtimeLaunch: (_prepared, persistence) => {
              launches += 1;
              const pid = exitedChildPid();
              recordStoppedFixtureContainment(persistence, pid);
              return {
                pid,
                onOutput: () => undefined,
                onErrorOutput: () => undefined,
                onExit: () => undefined,
                terminate: () => undefined,
              };
            },
          };
          mkdirSync(path.join(rootDir, "runtime-head"));
          cell = await openRepoCell(input);
          const taskId = `task-recovering-${caseId}`;
          const created = await cell.run({ kind: "task-create", taskId, title: "Recovery lease owner" }, binding);
          assert.equal(created.outcome, "applied");
          await waitForFixturePublication(cell, created.opId, binding);
          await realizeTaskPlanFixture(
            rootDir,
            String((created as Record<string, unknown>).packagePath),
            (planPath) => cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
            "Recovery lease owner",
          );
          const sessions: string[] = [];
          for (const dispatchKey of ["first", "second"]) {
            const receipt = await cell.spawnRuntime(
              {
                runtimeInstanceId: definition.instanceId,
                cwd: { scope: "repo-relative", path: "runtime-head" },
                prompt: "adoption ready",
                ...(dispatchKey === "first" ? { taskId } : {}),
                dispatchKey,
              },
              binding,
            );
            sessions.push(String(receipt.runtimeSessionId));
          }
          await cell.close();
          cell = undefined;
          statuses.length = 0;
          holdRecovery = true;
          if (realGit) {
            const shim = path.join(rootDir, "git-shim");
            mkdirSync(shim);
            writeFileSync(
              path.join(shim, "git"),
              `#!${process.execPath}
const {spawnSync}=require("node:child_process");
const args=process.argv.slice(2);
if(args[0]==="-C" && args[1]===${JSON.stringify(path.join(rootDir, "runtime-head"))} && args[2]==="rev-parse" && args[3]==="HEAD") {
  ${fault === "HEAD timeout" ? "setTimeout(()=>{},60000);" : 'process.kill(process.pid,"SIGTERM");'}
} else { const result=spawnSync(${JSON.stringify(realGit)},args,{stdio:"inherit"}); if(result.signal) process.kill(process.pid,result.signal); else process.exit(result.status??1); }
`,
              { mode: 0o755 },
            );
            process.env.PATH = `${shim}${path.delimiter}${oldPath ?? ""}`;
          }
          // The settings are already seeded. Observe the product open boundary directly:
          // the bootstrapped helper adds an asynchronous settings read after opening.
          opening = openFencedRepoCell(input);
          const first = await Promise.race([
            opening.then((opened) => {
              cell = opened;
              return "ledger-ready";
            }),
            recoveryEntered.promise.then(() => "runtime-blocked"),
          ]);
          assert.equal(first, "ledger-ready", "runtime authorization cannot be a repository readiness prerequisite");
          cell = await opening;
          opening = undefined;
          await recoveryEntered.promise;
          assert.equal((await cell.run({ kind: "task-list" }, binding)).outcome, "applied");
          assert.equal(
            (
              await cell.run(
                { kind: "task-create", taskId: "task_during_recovery", title: "Writable during recovery" },
                binding,
              )
            ).outcome,
            "applied",
          );
          const before = await cell.run({ kind: "task-show", taskId }, binding);
          assert.match(String((before as Record<string, unknown>).summary), /lease: [^\n]*phase=held/u);
          const other = withPolicyGroup(
            { actor: { principal: { personId: "recovery-other-owner" }, executor: null }, source: "local" as const },
            "admin",
          );
          await assert.rejects(
            cell.spawnRuntime(
              {
                runtimeInstanceId: definition.instanceId,
                cwd: { scope: "repo-root" },
                prompt: "Cannot take a recovering owner's task",
                taskId,
                dispatchKey: "steal-recovering-lease",
              },
              other,
            ),
            { code: "runtime_task_writer_conflict", message: new RegExp(`runtimeSessionId=${sessions[0]}`, "u") },
          );
          const after = await cell.run({ kind: "task-show", taskId }, binding);
          assert.equal((after as Record<string, unknown>).summary, (before as Record<string, unknown>).summary);
          authorization.resolve();
          await outcomes.promise;
          if (fault !== "authorization hold") await failedRecovery.promise;
          assert.equal(
            (
              await cell.run(
                { kind: "task-create", taskId: "task_after_recovery_fault", title: "After recovery" },
                binding,
              )
            ).outcome,
            "applied",
          );
          assert.equal(cell.status().state, "attached");
          assert.equal(cell.status().attach, undefined);
          assert.equal(launches, 2);
          for (const runtimeSessionId of sessions) {
            const session = await cell.read("repo.agentRuntime.sessions.read", { runtimeSessionId });
            // dec_614F7BBB18C8687E7EFC72173D/CH3: a recorded PID without exit evidence is loss, not success.
            assert.equal(
              (session as AgentRuntimeSessionResult).session.activity.outcome,
              fault !== "authorization hold" && runtimeSessionId === sessions[0] ? null : "unknown",
            );
          }
          await cell.close();
          cell = undefined;
          if (fault !== "authorization hold") return;
          statuses.length = 0;
          cell = await openRepoCell(input);
          assert.equal(
            statuses.some(
              (status) => status.attach?.phase === "restoring-runtimes" && (status.attach.applied ?? 0) > 0,
            ),
            false,
            "terminal sessions do not settle twice",
          );
          assert.equal(launches, 2);
        } finally {
          if (oldPath === undefined) delete process.env.PATH;
          else process.env.PATH = oldPath;
          authorization.resolve();
          if (opening) cell = await opening;
          await cell?.close();
          removeTempRepository(rootDir);
        }
      },
    );
  }

  test("owner adoption checks dead PID before publishing live and preserves live control when publication is offline", async () => {
    for (const alive of [false, true]) {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-adoption-owner-evidence-")),
        dispatchId = "dispatch_0123456789abcdef01234567",
        runtimeSessionId = "runtime-owner-evidence",
        pid = alive ? process.pid : 2_147_483_647,
        accepted = {
          runtimeSessionId,
          instanceId: "owner-instance",
          providerSessionId: null,
          outcome: null,
          liveness: "unknown",
          attachable: true,
          taskBindings: [],
          lastObservedAt: "2026-10-07T00:00:00Z",
        } as unknown as RuntimeSession,
        lifecycleEvents = [
          lifecycleEvent("R", runtimeSessionId, {
            instanceId: accepted.instanceId,
            dispatchId,
            source: { kind: "node", nodeId: "owner" },
          }),
        ],
        readDispatchLifecycle = dispatchLifecycleReadOf(() => lifecycleEvents),
        projection = {
          readRuntimeSession: () => accepted,
          readRuntimeDispatch: () => ({ source: "local", payload: { dispatchId } }),
          readDispatchLifecycle,
        } as never,
        hub = makeAgentRuntimeStreamHub({
          repoId: "runtime-adoption",
          readSession: () => projection.readRuntimeSession(runtimeSessionId),
          canAttach: () => {
            const lifecycle = readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
            return lifecycle.status === "ready" && lifecycle.rows.some(({ attempt }) => attempt.process === "alive");
          },
        }),
        published: string[] = [],
        scheduled: Promise<void>[] = [],
        scheduleFailures: unknown[] = [];
      let centerAvailable = true,
        launches = 0;
      openDispatchStream(rootDir, {
        dispatchId,
        runtimeSessionId,
        taskId: null,
        executionId: null,
        instanceId: accepted.instanceId,
        startedAt: accepted.lastObservedAt,
        dispatchOpId: "owner-dispatch",
        kindId: "codex",
        permissionMode: "read-only",
        binding: {
          actor: { principal: { personId: "owner" }, executor: null },
          source: { kind: "node", nodeId: "owner" },
        },
        cwd: rootDir,
        prompt: "Owner recovery",
        model: "test",
        reasoningEffort: null,
      });
      appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_started", pid });
      const runtime = makeRuntimeSpawner({
        repoId: "owner-evidence",
        rootDir,
        daemonGeneration: 2,
        runtimeNode: { nodeId: "owner" },
        now: () => accepted.lastObservedAt,
        stream: hub,
        prepareLaunch: async () => {
          launches += 1;
          throw new Error("adoption must not relaunch");
        },
        schedule: (work) => {
          scheduled.push(
            Promise.resolve()
              .then(work)
              .catch((error) => {
                scheduleFailures.push(error);
              }),
          );
        },
        remote: {
          async readRuntimeSession(id: string) {
            return (
              (await this.readRuntimeSessions()).find(
                (session: { readonly runtimeSessionId: string }) => session.runtimeSessionId === id,
              ) ?? null
            );
          },
          readRuntimeSessions: async () => [accepted],
          readDispatchLifecycle: (query) =>
            centerAvailable ? readDispatchLifecycle(query) : { status: "pending", watermark: 1, sourceRevision: 2 },
          readRuntimeDispatch: async () => ({ payload: { dispatchId }, source: { kind: "node", nodeId: "owner" } }),
          publish: async (draft) => {
            published.push(`${draft.type}:${String(draft.payload.liveness ?? "")}`);
            throw new Error("center unavailable");
          },
        } as never,
      });
      try {
        const recovery = await runtime.adopt();
        assert.equal(recovery[0]?.outcome, "failed");
        assert.match(String(recovery[0]?.error), /center unavailable/u);
        assert.equal(published.includes(`runtime_session_liveness_changed:${alive ? "live" : "unknown"}`), true);
        assert.equal((await hub.attach(runtimeSessionId)).initial.ok, false);
        assert.equal(
          readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] }).status === "ready" &&
            readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] }).rows[0]?.policy.capacityDisposition !==
              "free",
          true,
          "an unavailable center leaves the canonical reservation held",
        );
        assert.equal(
          published.some((value) => value.startsWith("runtime_session_exited:")),
          false,
        );
        assert.equal(accepted.liveness, "unknown", "local evidence cannot mutate the canonical observation");
        assert.equal(launches, 0);
        if (alive) {
          const firstPublicationCount = published.length;
          centerAvailable = false;
          await assert.rejects(
            () => runtime.adopt(),
            (error: unknown) => (error as { readonly code?: unknown }).code === "dispatch_lifecycle_pending",
          );
          assert.equal(
            published.length,
            firstPublicationCount,
            "an unavailable center prevents another recovery attempt",
          );
        }
      } finally {
        runtime.close();
        await Promise.all(scheduled);
        assert.deepEqual(
          scheduleFailures,
          [],
          "adoption reports recovery errors directly without a second scheduled fallback scan",
        );
        hub.close();
        removeTempRepository(rootDir);
      }
    }
  });

  test("restart adopts a live worker once through the lifecycle without stopping it", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-adoption-live-worker-")),
      dispatchId = "dispatch_76543210fedcba9876543210",
      runtimeSessionId = "runtime-live-after-restart",
      source = { kind: "node", nodeId: "owner" } as const,
      accepted = {
        runtimeSessionId,
        instanceId: "owner-instance",
        providerSessionId: null,
        outcome: null,
        liveness: "unknown",
        attachable: true,
        taskBindings: [],
        lastObservedAt: "2026-10-07T00:00:00Z",
      } as unknown as RuntimeSession,
      lifecycleEvents = [
        lifecycleEvent("R", runtimeSessionId, { instanceId: accepted.instanceId, dispatchId, source }),
      ],
      readDispatchLifecycle = dispatchLifecycleReadOf(() => lifecycleEvents),
      published: string[] = [];
    let launches = 0;
    openDispatchStream(rootDir, {
      dispatchId,
      runtimeSessionId,
      taskId: null,
      executionId: null,
      instanceId: accepted.instanceId,
      startedAt: accepted.lastObservedAt,
      dispatchOpId: "live-worker-after-restart",
      kindId: "codex",
      permissionMode: "read-only",
      binding: { actor: { principal: { personId: "owner" }, executor: null }, source },
      cwd: rootDir,
      prompt: "Keep the recovered worker running",
      model: "test",
      reasoningEffort: null,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_started", pid: process.pid });
    const runtime = makeRuntimeSpawner({
      repoId: "live-worker-after-restart",
      rootDir,
      daemonGeneration: 2,
      runtimeNode: { nodeId: "owner" },
      now: () => accepted.lastObservedAt,
      schedule: async (work) => work(),
      prepareLaunch: async () => {
        launches += 1;
        throw new Error("an adopted worker must not be launched a second time");
      },
      remote: {
        async readRuntimeSession() {
          return accepted;
        },
        readRuntimeSessions: async () => [accepted],
        readDispatchLifecycle,
        readRuntimeDispatch: async () => ({ payload: { dispatchId }, source }),
        publish: async (draft) => {
          published.push(draft.type);
          const event = {
            schema: "agent-runtime-event/v1",
            eventId: `adoption-${lifecycleEvents.length}`,
            workspaceRevision: Math.max(...lifecycleEvents.map(({ workspaceRevision }) => workspaceRevision)) + 1,
            opId: draft.opId,
            type: draft.type,
            actor: { principal: { personId: "owner" }, executor: null },
            source,
            occurredAt: accepted.lastObservedAt,
            payload: draft.payload,
          } as never;
          lifecycleEvents.push(event);
          return { event, receipt: {} };
        },
      } as never,
    });
    try {
      assert.equal((await runtime.adopt())[0]?.outcome, "ready");
      assert.equal((await runtime.adopt())[0]?.outcome, "ready");
      const lifecycle = readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
      assert.equal(lifecycle.status, "ready");
      if (lifecycle.status === "ready") {
        assert.equal(lifecycle.rows[0]?.attempt.process, "alive");
        assert.equal(lifecycle.rows[0]?.policy.attemptSettled, false);
        assert.notEqual(lifecycle.rows[0]?.policy.capacityDisposition, "free");
      }
      assert.deepEqual(published, ["runtime_session_liveness_changed"]);
      assert.equal(process.kill(process.pid, 0), true, "recovery does not kill a live worker");
      assert.equal(launches, 0);
    } finally {
      runtime.close();
      removeTempRepository(rootDir);
    }
  });

  test("missing PID is loss-reconciled before the lifecycle releases its reservation", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-adoption-loss-reconciliation-")),
      dispatchId = "dispatch_abcdef0123456789abcdef01",
      runtimeSessionId = "runtime-missing-pid",
      source = { kind: "node", nodeId: "owner" } as const,
      accepted = {
        runtimeSessionId,
        instanceId: "owner-instance",
        providerSessionId: null,
        outcome: null,
        liveness: "unknown",
        attachable: true,
        taskBindings: [],
        lastObservedAt: "2026-10-07T00:00:00Z",
      } as unknown as RuntimeSession,
      lifecycleEvents = [
        lifecycleEvent("R", runtimeSessionId, { instanceId: accepted.instanceId, dispatchId, source }),
        lifecycleEvent("S", runtimeSessionId, { instanceId: accepted.instanceId, dispatchId, source }),
      ],
      readDispatchLifecycle = dispatchLifecycleReadOf(() => lifecycleEvents);
    let launches = 0;
    const published: string[] = [];
    openDispatchStream(rootDir, {
      dispatchId,
      runtimeSessionId,
      taskId: null,
      executionId: null,
      instanceId: accepted.instanceId,
      startedAt: accepted.lastObservedAt,
      dispatchOpId: "missing-pid-adoption",
      kindId: "codex",
      permissionMode: "read-only",
      binding: {
        actor: { principal: { personId: "owner" }, executor: null },
        source,
      },
      cwd: rootDir,
      prompt: "Reconcile a missing PID",
      model: "test",
      reasoningEffort: null,
    });
    appendRuntimeWorkerRecord(rootDir, dispatchId, { kind: "process_started", pid: 2_147_483_647 });
    recordStoppedFixtureContainment({ rootDir, dispatchId }, 2_147_483_647);
    const runtime = makeRuntimeSpawner({
      repoId: "missing-pid-reconciliation",
      rootDir,
      daemonGeneration: 2,
      runtimeNode: { nodeId: "owner" },
      now: () => accepted.lastObservedAt,
      stream: { publish: () => undefined },
      prepareLaunch: async () => {
        launches += 1;
        throw new Error("a missing worker must not be relaunched during reconciliation");
      },
      schedule: async (work) => work(),
      remote: {
        readRuntimeSession: async () => accepted,
        readRuntimeSessions: async () => [accepted],
        readDispatchLifecycle: (query) => readDispatchLifecycle(query),
        readRuntimeDispatch: async () => ({ payload: { dispatchId }, source }),
        publish: async (draft) => {
          published.push(`${draft.type}:${String(draft.payload.liveness ?? "")}`);
          const event = {
            schema: "agent-runtime-event/v1",
            eventId: `adoption-${lifecycleEvents.length}`,
            workspaceRevision: Math.max(...lifecycleEvents.map(({ workspaceRevision }) => workspaceRevision)) + 1,
            opId: draft.opId,
            type: draft.type,
            actor: { principal: { personId: "owner" }, executor: null },
            source,
            occurredAt: accepted.lastObservedAt,
            payload: draft.payload,
          } as never;
          lifecycleEvents.push(event);
          return { event, receipt: {} };
        },
      } as never,
    });
    try {
      const recovery = await runtime.adopt(),
        lifecycle = readDispatchLifecycle({ by: "dispatch", dispatchIds: [dispatchId] });
      assert.equal(lifecycle.status, "ready");
      if (lifecycle.status !== "ready") return;
      assert.equal(published[0], "runtime_session_liveness_changed:unknown");
      assert.equal(recovery[0]?.outcome, "settled");
      assert.ok(
        published.indexOf("runtime_session_exited:") > published.indexOf("runtime_session_liveness_changed:unknown"),
      );
      assert.equal(lifecycle.rows[0]?.attempt.process, "exited");
      assert.equal(lifecycle.rows[0]?.attempt.stopProof, "proven_stopped");
      assert.equal(lifecycle.rows[0]?.policy.capacityDisposition, "free");
      assert.equal(lifecycle.rows[0]?.policy.attemptSettled, true);
      assert.equal(launches, 0);
    } finally {
      runtime.close();
      removeTempRepository(rootDir);
    }
  });
});
