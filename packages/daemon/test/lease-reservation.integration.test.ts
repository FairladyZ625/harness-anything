// harness-test-tier: integration
import { registerFixtureRuntimeInstance } from "./repo-settings.fixture.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { signInPolicyTestUser } from "./keycloak-policy.fixtures.ts";
import { makeTaskEventReader } from "@harness-anything/storage";
import { defaultLifecycleTaskProjectionPath } from "@harness-anything/storage/projection";
import { type AgentDefinitionSnapshot } from "@harness-anything/kernel";
import type { RuntimeInstallationWitness } from "../src/daemon-host/agent-runtime-instances.ts";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { recordStoppedFixtureContainment, syntheticStoppedPid } from "./fixtures/runtime-process.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { registerBootstrappedDaemonRepo as registerDaemonRepo } from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const definition: AgentDefinitionSnapshot = {
  schema: "agent-definition-snapshot/v1",
  configVersion: 1,
  instanceId: "codex-lease-worker",
  installationId: "installation-codex-lease-worker",
  kindId: "codex",
  providerId: "openai",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  endpointKind: "custom",
  baseUrlHash: "sha256:289d412cd8961bf0",
  authMode: "subscription",
};
test("task-bound spawn exit keeps its released execution visible after a v12 cache restart", async () => {
  const parent = mkdtempSync(path.join(tmpdir(), "ha-lease-reservation-")),
    root = path.join(parent, "repo"),
    userRoot = path.join(parent, "user"),
    repoId = "lease-reservation",
    taskId = "task-lease-reservation",
    executionId = "exec-lease-reservation",
    uid = process.getuid?.() ?? 0,
    installation: RuntimeInstallationWitness = {
      installationId: definition.installationId,
      kindId: definition.kindId,
      executablePath: writeProviderExecutable(path.join(parent, "codex-stub.mjs"), "process.exit(0);\n"),
      version: "1.0.0",
      observedAt: "2026-08-25T00:00:00.000Z",
    },
    auth = {
      transportKind: "unix-socket",
      unixSocketOwnerBoundary: {
        ownerUid: uid,
        source: "unix-socket-filesystem-owner-boundary",
      },
    } as const;
  signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
  initRepo(root, uid);
  registerDaemonRepo({ canonicalRoot: root, repoId, userRoot, createConvenienceLinks: false });

  const open = async (daemonId: string) => {
    const host = await openDaemonHost({
      daemonId,
      userRoot,
      runtimeDiscover: () => [installation],
      runtimeLaunch: (_request, persistence) => {
        const pid = syntheticStoppedPid();
        return {
          pid,
          onOutput: (listener) => {
            queueMicrotask(() =>
              listener(
                [
                  { type: "thread.started", thread_id: "provider-lease-reservation" },
                  { type: "item.completed", item: { id: "done", type: "agent_message", text: "done" } },
                  { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
                ]
                  .map((event) => JSON.stringify(event))
                  .join("\n") + "\n",
              ),
            );
          },
          onErrorOutput: () => undefined,
          onExit: (listener) => {
            queueMicrotask(() => {
              recordStoppedFixtureContainment(persistence, pid);
              listener(0);
            });
          },
          terminate: () => undefined,
        };
      },
    });
    await host.attachmentsSettled();
    return host;
  };

  let host = await open("lease-reservation-before");
  try {
    await registerFixtureRuntimeInstance(host, repoId, auth, {
      instanceId: definition.instanceId,
      name: "Codex Lease Worker",
      kindId: definition.kindId,
      installationId: definition.installationId,
      providerId: definition.providerId,
      models: [definition.model],
      codex: { reasoningEffort: definition.reasoningEffort },
      authMode: definition.authMode,
    });
    const created = await host.run(repoId, { kind: "task-create", taskId, title: "Lease reservation" }, auth);
    assert.equal(created.outcome, "applied");
    const publication = await host.run(
      repoId,
      {
        kind: "receipt-show",
        opId: String(created.opId),
        waitFor: ["git_verified", "worktree_visible"],
        timeoutMs: 5000,
      },
      auth,
    );
    assert.equal(publication.wait?.state, "satisfied", JSON.stringify(publication));
    await realizeTaskPlanFixture(root, String((created as Record<string, unknown>).packagePath), (planPath) =>
      host.run(repoId, { kind: "doc-submit", paths: [planPath] }, auth),
    );
    assert.equal((await host.run(repoId, { kind: "task-start", taskId, executionId }, auth)).outcome, "applied");
    const spawned = await host.spawnRuntime(
      repoId,
      {
        runtimeInstanceId: definition.instanceId,
        cwd: { scope: "repo-root" },
        prompt: "Finish the task-bound runtime session.",
        taskId,
        dispatchKey: "lease-reservation-spawn",
      },
      auth,
    );
    assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
    // The daemon-side parked wait is the settlement event; the event-store read below cannot race
    // the outcome append it waits for.
    await host.awaitRuntimeSessions(repoId, { runtimeSessionIds: [spawned.runtimeSessionId] }, auth);
    assert.ok(
      makeTaskEventReader({ repoId, rootDir: root })
        .read()
        .events.some(
          (event) =>
            event.type === "runtime_session_outcome_observed" &&
            event.payload.runtimeSessionId === spawned.runtimeSessionId,
        ),
      "the settled runtime outcome must be recorded",
    );
  } finally {
    await host.close();
  }

  const cache = defaultLifecycleTaskProjectionPath(root),
    stale = new DatabaseSync(cache);
  stale.exec("UPDATE projection_meta SET schema_version = 12 WHERE singleton = 1");
  stale.prepare("DELETE FROM entity_projection WHERE entity_kind = 'execution' AND task_id = ?").run(taskId);
  stale.close();

  host = await open("lease-reservation-after");
  try {
    const released = await host.run(repoId, { kind: "task-release", taskId }, auth);
    assert.equal(released.outcome, "op_rejected", JSON.stringify(released));
    assert.equal(released.code, "lease_not_found", JSON.stringify(released));
    const events = makeTaskEventReader({ repoId, rootDir: root }).read().events,
      sequence = events.map((event) => event.type),
      started = sequence.indexOf("execution_started"),
      bound = sequence.indexOf("runtime_session_task_bound"),
      // Dispatch handoff adds an earlier dispatcher release; settlement is the release after bind.
      release = sequence.indexOf("lease_released", bound + 1),
      outcome = sequence.indexOf("runtime_session_outcome_observed");
    assert.ok(started >= 0 && started < bound, sequence.join(" -> "));
    assert.ok(bound < release && release < outcome, sequence.join(" -> "));

    const rebuilt = new DatabaseSync(cache, { readOnly: true, timeout: 5000 }),
      version = rebuilt.prepare("SELECT schema_version FROM projection_meta WHERE singleton = 1").get() as {
        readonly schema_version: number;
      },
      execution = rebuilt
        .prepare("SELECT entity_id FROM entity_projection WHERE entity_kind = 'execution' AND task_id = ?")
        .get(taskId) as { readonly entity_id: string } | undefined;
    rebuilt.close();
    assert.ok(version.schema_version > 12, `schema ${version.schema_version} did not migrate past v12`);
    assert.equal(execution?.entity_id, executionId);
  } finally {
    await host.close();
    removeTempRepository(parent);
  }
});

function initRepo(root: string, uid: number): void {
  mkdirSync(path.join(root, "harness"), { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.name", "Lease Test");
  git(root, "config", "user.email", "lease@example.invalid");
  writeFileSync(
    path.join(root, "harness/harness.yaml"),
    "schema: harness-anything/v1\nname: lease-reservation\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
  );
  writeFileSync(
    path.join(root, "harness/people.yaml"),
    `${JSON.stringify(
      {
        schema: "harness-people/v1",
        people: [
          {
            personId: "owner",
            displayName: "Owner",
            roles: ["owner"],
            credentials: [{ kind: "unix-socket-owner-boundary", issuer: `host:${hostname()}`, subject: String(uid) }],
          },
        ],
        roles: [{ roleId: "owner", commandClasses: ["repo-read", "repo-write"] }],
      },
      null,
      2,
    )}\n`,
  );
  git(root, "add", "harness");
  git(root, "commit", "-qm", "fixture");
}

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, ...args]);
}
