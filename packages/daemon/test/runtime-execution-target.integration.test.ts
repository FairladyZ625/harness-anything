// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { Worker } from "node:worker_threads";
import type {
  CloudSandboxAttempt,
  CloudSandboxFrame,
  CloudSandboxResponse,
} from "@harness-anything/application/internal/commands/runtime-execution-target.ts";
import type { CloudSandboxTransport } from "@harness-anything/daemon";
import { type AgentDefinitionSnapshot, runtimeSessionMissingOutcomeEvidence } from "@harness-anything/kernel";
import { codexFreshPermissionArgs } from "@harness-anything/kernel/internal/domain/runtime-instance-scheduling.ts";
import { makeTaskEventReader, openPersistentWriterEpoch } from "@harness-anything/storage";
import { waitForArrival, watchDirectoryArrival, watchFileArrival } from "../../../tools/fixtures/event-arrival.ts";
import { assertPerformanceBudget } from "../../../tools/fixtures/performance-budget.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { openDaemonHost } from "../src/daemon-host/daemon-host.ts";
import { dispatchStreamPath, readDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import { validateAgentDispatchPreview } from "../src/daemon-host/gui-s3-control.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { parseDaemonActionResult } from "../src/daemon-host/protocol/daemon-result-validation.ts";
import type { JsonObject } from "../src/daemon-host/protocol/json-rpc-types.ts";
import {
  readRuntimeExecutionPrincipal,
  runtimeExecutionActor,
} from "../src/daemon-host/runtime-execution-credential.ts";
import { openWriterSupervisor } from "../src/daemon-host/writer-supervisor.ts";
import { runtimePidIsAlive } from "../src/runtime-engine/runtime-process-liveness.ts";
import { probedOrchestrationHost } from "./fixtures/orchestration-probe.ts";
import { prepareHandoffFleetPair, writeHandoffCodexExecutable } from "./fixtures/runtime-handoff.ts";
import { rpc } from "./fixtures/runtime-ingress.ts";
import { writeProviderExecutable } from "./fixtures/runtime-stub.ts";
import { createObservableCodexProviderScript, git, readProviderTrace } from "./fleet-remote-runtime-control.fixture.ts";
import { git as gitImported1 } from "./fleet-runtime-recovery.fixtures.ts";
import { policyTestCenter, signInPolicyTestUser, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  openBootstrappedRepoCell,
  registerSettledBootstrappedDaemonRepo,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { actor, initRepo } from "./task-surface.fixtures.ts";

const instanceId = "portable-provider";
const definition: AgentDefinitionSnapshot = {
  schema: "agent-definition-snapshot/v1",
  configVersion: 1,
  instanceId,
  installationId: "installation-codex",
  kindId: "codex",
  providerId: "openai",
  model: "gpt-5.6-sol",
  reasoningEffort: null,
  endpointKind: "official",
  baseUrlHash: null,
  authMode: "api-key",
};

class MockCloudSandboxHost implements CloudSandboxTransport {
  partitioned = false;
  wrongStopReceipt = false;
  readonly startKeys = new Set<string>();
  readonly cancelKeys = new Set<string>();
  readonly steered: string[] = [];
  readonly attempts = new Map<
    string,
    {
      attempt: CloudSandboxAttempt;
      frames: CloudSandboxFrame[];
      stopped: boolean;
    }
  >();

  async request<M extends Parameters<CloudSandboxTransport["request"]>[0]>(
    method: M,
    params: Parameters<CloudSandboxTransport["request"]>[1],
    signal: AbortSignal,
  ): Promise<CloudSandboxResponse<M>> {
    signal.throwIfAborted();
    assert.ok(Number.isSafeInteger(params.deadline));
    const { attempt } = params;
    const stopped = { stopProof: "proven_stopped" as const, attempt, exitCode: null };
    if (this.partitioned) {
      if (method === "sandbox.cancel") {
        this.cancelKeys.add(params.idempotencyKey);
      }
      throw Object.assign(new Error("simulated transport unavailable"), { retryable: true });
    }
    let response: unknown;
    if (method === "sandbox.start" && "launch" in params) {
      this.startKeys.add(params.idempotencyKey);
      assert.ok(params.launch.prompt.includes("Runtime target contract"));
      assert.ok(!Object.hasOwn(params.launch, "env"));
      if (!this.attempts.has(attempt.dispatchId))
        this.attempts.set(attempt.dispatchId, {
          attempt,
          frames: [
            {
              sequence: 1,
              kind: "stdout",
              line: JSON.stringify({ type: "thread.started", thread_id: attempt.dispatchId }),
            },
          ],
          stopped: false,
        });
      response = { accepted: true };
    } else {
      const session = this.attempts.get(attempt.dispatchId);
      assert.ok(session);
      assert.deepEqual(attempt, session.attempt);
      if (method === "sandbox.steer" && "steer" in params) {
        const steer = params.steer;
        if (!session.frames.some((frame) => frame.kind === "steer" && frame.opId === steer.opId)) {
          this.steered.push(steer.prompt);
          session.frames.push({
            kind: "steer",
            sequence: session.frames.length + 1,
            opId: steer.opId,
            result: "applied",
          });
        }
        response = { accepted: true };
      } else if (method === "sandbox.read" && "after" in params) {
        response = {
          frames: session.frames.slice(params.after, params.after + params.limit),
          live: !session.stopped,
          ...(session.stopped ? { stopped } : {}),
        };
      } else if (method === "sandbox.cancel") {
        this.cancelKeys.add(params.idempotencyKey);
        if (this.wrongStopReceipt) {
          response = { ...stopped, attempt: { ...attempt, attempt: attempt.attempt + 1 } };
        } else {
          session.stopped = true;
          response = stopped;
        }
      } else assert.fail(`Unexpected sandbox method ${method}`);
    }
    return response as CloudSandboxResponse<M>;
  }
}

for (const kind of ["local", "cloud"] as const) {
  test(
    `runtime target ${kind} streams, steers, cancels and redispatches through the same repo-cell commands`,
    {
      timeout: 120_000,
      skip:
        kind === "local" && process.platform === "win32"
          ? "requires a native POSIX shebang runtime fixture"
          : undefined,
    },
    async (t) => {
      const rootDir = canonicalRoot(mkdtempSync(path.join(tmpdir(), `ha-runtime-target-${kind}-`)));
      t.after(() => removeTempRepository(rootDir));
      const repoId = workspaceId(`runtime-target-${kind}`),
        taskId = `task-runtime-target-${kind}`,
        executionId = `execution-runtime-target-${kind}`,
        trace = path.join(rootDir, "trace.jsonl"),
        cloud = new MockCloudSandboxHost(),
        effect = "Runtime target contract steer",
        executablePath =
          kind === "local" ? createObservableCodexProviderScript(rootDir, "provider", trace, "provider-target") : "",
        binding = withPolicyGroup(
          { actor: { principal: { personId: `person-runtime-target-${kind}` }, executor: null }, source: "local" },
          "admin",
        );
      mkdirSync(path.join(rootDir, "harness"));
      writeFileSync(
        path.join(rootDir, "harness", "harness.yaml"),
        "schema: harness-anything/v1\nname: target\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
      );
      git(rootDir, "init", "-q");
      git(rootDir, "config", "user.name", "Runtime target fixture");
      git(rootDir, "config", "user.email", "runtime-target@example.invalid");
      git(rootDir, "add", "harness");
      git(rootDir, "commit", "-qm", "fixture");
      const openCell = () =>
        openBootstrappedRepoCell({
          repoId,
          rootDir,
          ownerId: "runtime-target",
          identitySession: async () => binding.identityAuthorization.session,
          runtimeDaemonRoute: {
            userRoot: rootDir,
            daemonId: "runtime-target",
            endpoint: path.join(rootDir, "fixture.sock"),
          },
          ...(kind === "cloud"
            ? {
                cloudRuntime: {
                  instanceTargets: { [instanceId]: { hostId: "sandbox-host", version: "1.0.0" } },
                  request: (hostId, method, params, signal) => {
                    assert.equal(hostId, "sandbox-host");
                    return cloud.request(method, params, signal);
                  },
                },
              }
            : {}),
          runtimeInstances: () => [
            {
              schemaVersion: 2,
              instanceId,
              name: "Runtime target fixture",
              kindId: definition.kindId,
              installationId: definition.installationId,
              providerId: definition.providerId,
              models: [definition.model],
              defaultModel: definition.model,
              enabled: true,
              permissionMode: "workspace-write",
              codex: {},
              authMode: "api-key",
              authState: "configured",
              authReadiness: { status: "ready", code: null, hint: null },
              isolationState: "enforced",
            },
          ],
          prepareRuntimeLaunch: async (_id, request) => ({
            definition,
            protocolFamily: "codex-jsonl",
            installation: {
              installationId: definition.installationId,
              kindId: definition.kindId,
              executablePath,
              version: "1.0.0",
              observedAt: "2026-11-22T00:00:00.000Z",
            },
            executablePath,
            args: ["exec", "--json", ...codexFreshPermissionArgs["workspace-write"], "-"],
            env: { PATH: process.env.PATH },
            cwd: request.cwd,
            prompt: request.prompt,
          }),
        });
      let cell = await openCell();
      let sessionId: string | undefined;
      try {
        const task = await cell.run(
          { kind: "task-create", taskId, title: "Runtime target contract", presetId: "docs-task" },
          binding,
        );
        assert.equal(task.outcome, "applied", JSON.stringify(task));
        await waitForFixturePublication(cell, task.opId, binding);
        await realizeTaskPlanFixture(
          rootDir,
          String((task as Record<string, unknown>).packagePath),
          (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
          "Runtime target contract",
        );
        assert.equal((await cell.run({ kind: "task-start", taskId, executionId }, binding)).outcome, "applied");
        const spawn = (dispatchKey: string) =>
          cell.spawnRuntime(
            {
              runtimeInstanceId: instanceId,
              cwd: { scope: "repo-root" },
              prompt: "Runtime target contract",
              taskId,
              dispatchKey,
            },
            binding,
          );
        const first = await spawn("target-first");
        sessionId = String(first.runtimeSessionId);
        const dispatchId = String(first.dispatchId);
        const waitUntil = <T>(read: () => T | null | Promise<T | null>) =>
          waitForArrival(read, watchDirectoryArrival(path.join(rootDir, ".harness")));
        const view = async () => {
          const lifecycle = await cell.readDispatchLifecycle({ by: "session", runtimeSessionId: sessionId! });
          return lifecycle.status === "ready" ? lifecycle.rows[0] : undefined;
        };
        await waitUntil(async () => {
          const stream = readDispatchStream(rootDir, dispatchId);
          return stream?.providerSessionId && (await view())?.policy.canSteer ? true : null;
        });
        assert.equal(
          readDispatchStream(rootDir, dispatchId)?.records.some((record) => record.kind === "provider_event"),
          true,
        );
        assert.equal((await view())?.attempt.executionTarget?.kind ?? "local", kind);
        t.diagnostic(`${kind} provider stream bound`);
        const steered = await cell.steerRuntime({ dispatchId, prompt: effect }, binding);
        assert.equal(steered.outcome, "applied", JSON.stringify(steered));
        if (kind === "cloud") {
          await waitUntil(() =>
            readDispatchStream(rootDir, dispatchId)?.records.some((record) => record.kind === "steer_resumed")
              ? true
              : null,
          );
          assert.deepEqual(cloud.steered, [effect]);
          assert.equal(readDispatchStream(rootDir, dispatchId)?.process, null);
        } else {
          const resumed = await waitForArrival(
            () => readProviderTrace(trace).find((entry) => entry.isResume) ?? null,
            watchFileArrival(trace),
          );
          assert.ok(
            resumed.prompt.includes(effect),
            `Native provider resumed without the steer prompt: ${JSON.stringify(resumed)}`,
          );
        }
        t.diagnostic(`${kind} provider applied the steer`);
        const cancel = () => cell.cancelRuntime({ runtimeSessionId: sessionId! }, binding);
        const stale = await readRuntimeExecutionPrincipal(await policyTestCenter(), dispatchId);
        assert.equal(stale.executionId, executionId);
        assert.equal(stale.runtimeSessionId, sessionId);
        const lateSubmit = () =>
          cell
            .run(
              { kind: "task-submit", taskId, executionId },
              { ...binding, actor: runtimeExecutionActor(stale), executionPrincipal: stale },
            )
            .then(
              (receipt) => receipt.code,
              (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined),
            );
        if (kind === "cloud") {
          cloud.partitioned = true;
          await assert.rejects(cancel(), { code: "stop_unconfirmed" });
          const held = await view();
          assert.equal(held?.attempt.stopProof, "unproven");
          assert.equal(held?.policy.capacityDisposition, "recovering");
          assert.equal(held?.policy.canWrite, false);
          assert.equal(held?.attempt.task?.leaseReleased, false);
          await assert.rejects(spawn("target-partitioned"), { code: "runtime_task_writer_conflict" });
          assert.equal(await lateSubmit(), "execution_credential_rejected");
          assert.equal(cloud.attempts.get(dispatchId)?.stopped, false);
          cloud.partitioned = false;
          cloud.wrongStopReceipt = true;
          await assert.rejects(cancel(), { code: "stop_unconfirmed" });
          assert.equal((await view())?.policy.capacityDisposition, "recovering");
          await cell.close();
          cloud.wrongStopReceipt = false;
          cell = await openCell();
          await cell.awaitRuntimeOutcome(sessionId);
          assert.equal(cloud.attempts.get(dispatchId)?.stopped, true);
          assert.equal(cloud.cancelKeys.size, 1);
          t.diagnostic(
            "Cloud partition and mismatched proof retained capacity. Restart reconciled the same cancellation key.",
          );
        } else {
          assert.equal((await cancel()).outcome, "applied");
          await cell.awaitRuntimeOutcome(sessionId);
        }
        const settled = await view();
        assert.equal(settled?.attempt.stopProof, "proven_stopped");
        assert.equal(settled?.attempt.outcome, "cancelled");
        assert.equal(settled?.attempt.task?.leaseReleased, true);
        const returned = await cell.run(
          { kind: "task-transition", taskId, status: "planned", reason: "Start the replacement execution" },
          binding,
        );
        assert.equal(returned.outcome, "applied", JSON.stringify(returned));
        const restarted = await cell.run({ kind: "task-start", taskId }, binding);
        assert.equal(restarted.outcome, "applied", JSON.stringify(restarted));
        assert.notEqual(restarted.executionId, executionId);
        const second = await spawn("target-second");
        assert.notEqual(second.runtimeSessionId, sessionId);
        assert.equal(await lateSubmit(), "execution_credential_rejected");
        sessionId = String(second.runtimeSessionId);
        assert.equal((await cancel()).outcome, "applied");
        sessionId = undefined;
      } finally {
        cloud.partitioned = false;
        cloud.wrongStopReceipt = false;
        if (sessionId) {
          try {
            await cell.cancelRuntime({ runtimeSessionId: sessionId }, binding);
          } catch (error) {
            t.diagnostic(`Fixture cleanup cancellation: ${String(error)}`);
          } finally {
            await cell.close();
          }
        } else await cell.close();
      }
    },
  );
}

// Consolidated verbatim from packages/daemon/test/runtime-dispatch-snapshot-identity.integration.test.ts
describe("runtime-dispatch-snapshot-identity", () => {
  const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/u;

  test("dispatch seals Agent/Skill snapshot digests, isolates post-launch tampering, and fences bare providerSessionId resumes", async (t) => {
    const parent = mkdtempSync(path.join(tmpdir(), "ha-dispatch-snapshot-fence-")),
      root = path.join(parent, "repo"),
      userRoot = path.join(parent, "user"),
      launchLog = path.join(parent, "provider-launches.ndjson"),
      gateDir = path.join(parent, "gates"),
      repoId = "dispatch-snapshot-fence",
      uid = process.getuid?.() ?? 0;
    mkdirSync(gateDir, { recursive: true });
    const executablePath = writeProviderExecutable(
        path.join(parent, "codex-snapshot-provider.mjs"),
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          'if (process.argv[2] === "login") process.exit(0);',
          'let prompt = "";',
          "for await (const chunk of process.stdin) prompt += chunk;",
          "const args = process.argv.slice(2);",
          'const resumeIdx = args.indexOf("resume");',
          "const resumedSession = resumeIdx >= 0 ? args.at(-2) : null;",
          `const launchIndex = fs.existsSync(${JSON.stringify(launchLog)}) ? fs.readFileSync(${JSON.stringify(launchLog)}, "utf8").trim().split("\\n").filter(Boolean).length + 1 : 1;`,
          "const sessionId = resumedSession ?? `provider-sealed-session-${launchIndex}`;",
          `fs.appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({ launchIndex, sessionId, resumedSession }) + "\\n");`,
          'process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: sessionId }) + "\\n");',
          "const gateMatch = prompt.match(/WAIT_GATE:([A-Za-z0-9_-]+)/u);",
          "if (gateMatch) {",
          `  const gateFile = path.join(${JSON.stringify(gateDir)}, gateMatch[1] + ".open");`,
          "  if (!fs.existsSync(gateFile)) {",
          "    await new Promise((resolve) => {",
          `      const watcher = fs.watch(${JSON.stringify(gateDir)}, () => {`,
          "        if (fs.existsSync(gateFile)) { watcher.close(); resolve(); }",
          "      });",
          "      if (fs.existsSync(gateFile)) { watcher.close(); resolve(); }",
          "    });",
          "  }",
          "}",
          "const skillMatch = prompt.match(/- sealed-skill: (.+[/\\\\]SKILL\\.md)/u);",
          'const skillPath = skillMatch ? skillMatch[1].trim() : "";',
          'const skillBody = skillPath && fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8") : "MISSING";',
          'const helperPath = skillPath ? path.join(path.dirname(skillPath), "notes", "linked.txt") : "";',
          'const helperBody = helperPath && fs.existsSync(helperPath) ? fs.readFileSync(helperPath, "utf8") : "MISSING";',
          'process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "witness", type: "agent_message", text: `skill=${skillBody.trim()}|helper=${helperBody.trim()}`, skill_path: skillPath, skill_body: skillBody, helper_body: helperBody } }) + "\\n");',
          'process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");',
          "",
        ].join("\n"),
      ),
      installation = {
        installationId: "installation-codex-snapshot",
        kindId: "codex" as const,
        executablePath,
        version: "1.0.0",
        observedAt: "2026-11-20T00:00:00.000Z",
      };
    initRepo(root, uid);
    signInPolicyTestUser(userRoot, "owner", [repoId], "admin");
    const skillDir = path.join(root, "harness", "skills", "sealed-skill"),
      skillFile = path.join(skillDir, "SKILL.md"),
      targetsDir = path.join(skillDir, "targets"),
      notesDir = path.join(skillDir, "notes"),
      targetV1 = path.join(targetsDir, "v1.txt"),
      targetV2 = path.join(targetsDir, "v2.txt"),
      linkedNote = path.join(notesDir, "linked.txt");
    mkdirSync(targetsDir, { recursive: true });
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(skillFile, "SEALED_SKILL_V1\n");
    writeFileSync(targetV1, "LINK_TARGET_V1\n");
    writeFileSync(targetV2, "LINK_TARGET_V2\n");
    symlinkSync(path.join("..", "targets", "v1.txt"), linkedNote);
    await registerSettledBootstrappedDaemonRepo({
      canonicalRoot: root,
      repoId,
      userRoot,
      createConvenienceLinks: false,
    });
    const auth = {
        transportKind: "unix-socket",
        unixSocketOwnerBoundary: {
          ownerUid: uid,
          source: "unix-socket-filesystem-owner-boundary",
        },
      } as const,
      host = await openDaemonHost({
        daemonId: "runtime-dispatch-snapshot-fence",
        userRoot,
        runtimeDiscover: () => [installation],
      });
    await host.attachmentsSettled();
    const launchCount = (): number =>
      existsSync(launchLog) ? readFileSync(launchLog, "utf8").trim().split("\n").filter(Boolean).length : 0;
    try {
      assert.equal(
        (
          await host.run(
            repoId,
            { kind: "settings-update", runtimeAllowedInstances: ["codex-snapshot"], idempotencyKey: "allow-snapshot" },
            auth,
          )
        ).outcome,
        "applied",
      );
      await host.runtimeInstance(
        "daemon.runtimeInstance.create",
        {
          instanceId: "codex-snapshot",
          name: "Codex Snapshot",
          kindId: "codex",
          installationId: installation.installationId,
          providerId: "openai",
          models: ["snapshot-model"],
          authMode: "subscription",
        },
        auth,
      );
      for (const [id, instructions] of [
        ["agent-alpha", "Follow alpha instructions."],
        ["agent-beta", "Follow beta instructions."],
      ] as const) {
        const installed = await host.run(
          repoId,
          {
            kind: "agent-install",
            declaration: {
              schema: "agent-declaration/v1",
              id,
              name: id,
              instructions,
              runtimes: [{ type: "codex" }],
              skills: [{ id: "sealed-skill", path: "skills/sealed-skill" }],
            },
          },
          auth,
        );
        assert.equal(installed.outcome, "applied", JSON.stringify(installed));
      }
      // 1. Dry-run preview computes both digests without launching or leaving snapshot files behind.
      const preview = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-alpha",
          cwd: { scope: "repo-root" },
          prompt: "Preview check.",
          taskId: null,
          dryRun: true,
          dispatchKey: "preview-alpha-1",
        },
      });
      assert.deepEqual(validateAgentDispatchPreview(preview), []);
      assert.match(String(preview.agentDeclarationDigest), SHA256_DIGEST);
      assert.match(String(preview.skillSnapshotDigest), SHA256_DIGEST);
      assert.equal(launchCount(), 0);
      assert.equal(
        existsSync(path.join(root, ".harness", "runtime", "sealed-skills", String(preview.runtimeSessionId))),
        false,
        "dry-run must not leave materialized skill snapshots on disk",
      );
      // 2. Negative A (preview -> launch drift): SKILL.md mutation, symlink retarget, and Agent reinstall are all rejected.
      writeFileSync(skillFile, "DRIFTED_SKILL_V2\n");
      const driftedSkillAttempt = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-alpha",
          cwd: { scope: "repo-root" },
          prompt: "Should reject drifted skill.",
          taskId: null,
          expectedAgentDeclarationDigest: preview.agentDeclarationDigest,
          expectedSkillSnapshotDigest: preview.skillSnapshotDigest,
          dispatchKey: "launch-drifted-skill",
        },
      });
      assert.equal(driftedSkillAttempt.outcome, "op_rejected", JSON.stringify(driftedSkillAttempt));
      assert.equal(driftedSkillAttempt.code, "dispatch_snapshot_stale");
      assert.equal(launchCount(), 0);
      writeFileSync(skillFile, "SEALED_SKILL_V1\n");
      unlinkSync(linkedNote);
      symlinkSync(path.join("..", "targets", "v2.txt"), linkedNote);
      const driftedSymlinkAttempt = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-alpha",
          cwd: { scope: "repo-root" },
          prompt: "Should reject retargeted symlink.",
          taskId: null,
          expectedAgentDeclarationDigest: preview.agentDeclarationDigest,
          expectedSkillSnapshotDigest: preview.skillSnapshotDigest,
          dispatchKey: "launch-drifted-symlink",
        },
      });
      assert.equal(driftedSymlinkAttempt.outcome, "op_rejected", JSON.stringify(driftedSymlinkAttempt));
      assert.equal(driftedSymlinkAttempt.code, "dispatch_snapshot_stale");
      assert.equal(launchCount(), 0);
      unlinkSync(linkedNote);
      symlinkSync(path.join("..", "targets", "v1.txt"), linkedNote);
      await host.run(
        repoId,
        {
          kind: "agent-install",
          declaration: {
            schema: "agent-declaration/v1",
            id: "agent-alpha",
            name: "agent-alpha",
            instructions: "Mutated alpha instructions after preview.",
            runtimes: [{ type: "codex" }],
            skills: [{ id: "sealed-skill", path: "skills/sealed-skill" }],
          },
        },
        auth,
      );
      const driftedAgentAttempt = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-alpha",
          cwd: { scope: "repo-root" },
          prompt: "Should reject reinstalled agent.",
          taskId: null,
          expectedAgentDeclarationDigest: preview.agentDeclarationDigest,
          expectedSkillSnapshotDigest: preview.skillSnapshotDigest,
          dispatchKey: "launch-drifted-agent",
        },
      });
      assert.equal(driftedAgentAttempt.outcome, "op_rejected", JSON.stringify(driftedAgentAttempt));
      assert.equal(driftedAgentAttempt.code, "dispatch_snapshot_stale");
      assert.equal(launchCount(), 0);
      // Restore original agent-alpha so digests match the original preview exactly.
      await host.run(
        repoId,
        {
          kind: "agent-install",
          declaration: {
            schema: "agent-declaration/v1",
            id: "agent-alpha",
            name: "agent-alpha",
            instructions: "Follow alpha instructions.",
            runtimes: [{ type: "codex" }],
            skills: [{ id: "sealed-skill", path: "skills/sealed-skill" }],
          },
        },
        auth,
      );
      // 3. Positive + Negative B (launch -> provider-read tamper): overwrite and delete original SKILL.md while provider is live.
      const launched = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-alpha",
          cwd: { scope: "repo-root" },
          prompt: "Execute with WAIT_GATE:tamper_after_launch",
          taskId: null,
          expectedAgentDeclarationDigest: preview.agentDeclarationDigest,
          expectedSkillSnapshotDigest: preview.skillSnapshotDigest,
          dispatchKey: "launch-alpha-sealed",
        },
      });
      assert.equal(launched.outcome, "applied", JSON.stringify(launched));
      const dispatchId = String(launched.dispatchId),
        runtimeSessionId = String(launched.runtimeSessionId);
      await waitForDispatchRecord(root, dispatchId, (record) => record.kind === "provider_binding");
      // Tamper and delete the live source files AFTER launch, BEFORE the provider reads its prompt skill path.
      writeFileSync(skillFile, "TAMPERED_AFTER_LAUNCH\n");
      unlinkSync(skillFile);
      unlinkSync(targetV1);
      writeFileSync(path.join(gateDir, "tamper_after_launch.open"), "open\n");
      const witness = await waitForDispatchRecord(
        root,
        dispatchId,
        (record) =>
          record.kind === "provider_event" && (record.event as { item?: { id?: string } })?.item?.id === "witness",
      );
      const item = (witness.event as { item: { skill_body: string; helper_body: string; skill_path: string } }).item;
      assert.equal(
        item.skill_body,
        "SEALED_SKILL_V1\n",
        "running provider must read sealed snapshot bytes, not deleted source",
      );
      assert.equal(item.helper_body, "LINK_TARGET_V1\n", "resolved symlink target bytes must be sealed in snapshot");
      assert.notEqual(item.skill_path, skillFile);
      // Wait for session exit & settlement, verifying canonical event digests and snapshot directory cleanup.
      await waitForArrival(
        async () =>
          makeTaskEventReader({ repoId, rootDir: root })
            .read()
            .events.some(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === runtimeSessionId,
            )
            ? true
            : null,
        watchDirectoryArrival(parent),
      );
      const dispatchEvent = makeTaskEventReader({ repoId, rootDir: root })
        .read()
        .events.find((event) => event.type === "runtime_dispatch_requested" && event.payload.dispatchId === dispatchId);
      assert.ok(dispatchEvent && dispatchEvent.type === "runtime_dispatch_requested");
      assert.equal(dispatchEvent.payload.agentDeclarationDigest, preview.agentDeclarationDigest);
      assert.equal(dispatchEvent.payload.skillSnapshotDigest, preview.skillSnapshotDigest);
      assert.equal(
        existsSync(path.join(root, ".harness", "runtime", "sealed-skills", runtimeSessionId)),
        false,
        "settled session must reclaim its local skill snapshot directory",
      );
      const providerSessionId = readDispatchStream(root, dispatchId)?.providerSessionId;
      assert.equal(providerSessionId, "provider-sealed-session-1");
      // Restore original skill files so agent-alpha and agent-beta have valid skills on disk.
      writeFileSync(skillFile, "SEALED_SKILL_V1\n");
      writeFileSync(targetV1, "LINK_TARGET_V1\n");
      // 4. Negative C (bare providerSessionId cross-identity resume): different Agent, stripped Agent, mutated Skill, and unknown session are rejected.
      const launchesBeforeResumeChecks = launchCount();
      const crossAgentResume = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-beta",
          cwd: { scope: "repo-root" },
          prompt: "Hijack alpha session as beta.",
          providerSessionId,
          taskId: null,
          dispatchKey: "bare-resume-wrong-agent",
        },
      });
      assert.equal(crossAgentResume.outcome, "op_rejected", JSON.stringify(crossAgentResume));
      assert.equal(crossAgentResume.code, "runtime_resume_agent_mismatch");
      const strippedAgentResume = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          cwd: { scope: "repo-root" },
          prompt: "Hijack alpha session without agent.",
          providerSessionId,
          taskId: null,
          dispatchKey: "bare-resume-stripped-agent",
        },
      });
      assert.equal(strippedAgentResume.outcome, "op_rejected", JSON.stringify(strippedAgentResume));
      assert.equal(strippedAgentResume.code, "runtime_resume_agent_mismatch");
      writeFileSync(skillFile, "INCOMPATIBLE_SKILL_MUTATION\n");
      const mutatedSkillResume = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-alpha",
          cwd: { scope: "repo-root" },
          prompt: "Resume alpha after incompatible skill edit.",
          providerSessionId,
          taskId: null,
          dispatchKey: "bare-resume-mutated-skill",
        },
      });
      assert.equal(mutatedSkillResume.outcome, "op_rejected", JSON.stringify(mutatedSkillResume));
      assert.equal(mutatedSkillResume.code, "runtime_resume_skill_mismatch");
      writeFileSync(skillFile, "SEALED_SKILL_V1\n");
      const foreignSessionResume = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-alpha",
          cwd: { scope: "repo-root" },
          prompt: "Resume unrecorded foreign provider session.",
          providerSessionId: "foreign-unrecorded-session",
          taskId: null,
          dispatchKey: "bare-resume-foreign-session",
        },
      });
      assert.equal(foreignSessionResume.outcome, "op_rejected", JSON.stringify(foreignSessionResume));
      assert.equal(foreignSessionResume.code, "runtime_resume_session_not_found");
      assert.equal(
        launchCount(),
        launchesBeforeResumeChecks,
        "rejected bare resumes must not launch any provider process",
      );
      // 5. Positive bare providerSessionId resume: same Agent + same Skill snapshot succeeds.
      const validBareResume = await rpc(host, auth, "repo.agentRuntime.spawn", {
        repo: { repoId },
        payload: {
          runtimeInstanceId: "codex-snapshot",
          agentId: "agent-alpha",
          cwd: { scope: "repo-root" },
          prompt: "Continue alpha legitimately.",
          providerSessionId,
          taskId: null,
          dispatchKey: "bare-resume-same-identity",
        },
      });
      assert.equal(validBareResume.outcome, "applied", JSON.stringify(validBareResume));
      await waitForDispatchRecord(
        root,
        String(validBareResume.dispatchId),
        (record) =>
          record.kind === "provider_event" && (record.event as { item?: { id?: string } })?.item?.id === "witness",
      );
      assert.equal(launchCount(), launchesBeforeResumeChecks + 1);
      t.diagnostic(
        `digests=agent:${String(preview.agentDeclarationDigest)} skill:${String(preview.skillSnapshotDigest)} launches=${String(launchCount())}`,
      );
    } finally {
      await host.close();
      removeTempRepository(parent);
    }
  });

  function initRepo(root: string, uid: number): void {
    mkdirSync(path.join(root, "harness"), { recursive: true });
    execFileSync("git", ["-C", root, "init", "-q"]);
    execFileSync("git", ["-C", root, "config", "user.name", "Snapshot Test"]);
    execFileSync("git", ["-C", root, "config", "user.email", "snapshot@example.invalid"]);
    writeFileSync(path.join(root, ".gitignore"), "/.harness/\n");
    writeFileSync(
      path.join(root, "harness/harness.yaml"),
      "schema: harness-anything/v1\nname: dispatch-snapshot-fence\nlayout:\n  authoredRoot: harness\n  localRoot: .harness\n",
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
    execFileSync("git", ["-C", root, "add", ".gitignore", "harness"]);
    execFileSync("git", ["-C", root, "commit", "-qm", "fixture"]);
  }

  async function waitForDispatchRecord(
    root: string,
    dispatchId: string,
    predicate: (record: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown>> {
    return await waitForArrival(
      () => {
        const stream = readDispatchStream(root, dispatchId),
          match = stream?.records.find(predicate);
        if (match) return match;
        if (stream?.process?.exited)
          throw new Error(`provider exited before recording the awaited event: ${JSON.stringify(stream.records)}`);
        return null;
      },
      watchFileArrival(dispatchStreamPath(root, dispatchId)),
    );
  }
});

// Consolidated verbatim from packages/daemon/test/runtime-workspace-burst.integration.test.ts
describe("runtime-workspace-burst", () => {
  test(
    "ordinary writes remain available while an active runtime workspace continuously changes thousands of files",
    { timeout: 300_000 },
    async (t) => {
      // Scoped acceptance: <= 4,000 files, continuous churn, machine CPU idle >= 20%,
      // and ordinary-write p95 <= 500 ms. Enable the measured Linux run explicitly;
      // nightly runs also enforce the single-write budget.
      const measureP95 = process.env.FLEET_STRESS_WORKSPACE_P95 === "1",
        fileCount = Number(process.env.FLEET_STRESS_WORKSPACE_FILES ?? 2_000),
        parent = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-writer-queue-depth-"))),
        repoId = workspaceId("writer-queue-depth"),
        stateRoot = path.join(parent, "writer-epochs"),
        releasePath = path.join(parent, "release-provider"),
        readyPath = path.join(parent, "provider-ready"),
        providerFinished = path.join(parent, "provider-finished"),
        watcherReady = path.join(parent, "watcher-ready"),
        executablePath = writeProviderExecutable(
          path.join(parent, "provider.mjs"),
          `import fs from "node:fs";
      fs.writeFileSync(${JSON.stringify(readyPath)}, "ready");
      await new Promise(resolve => { const watcher = fs.watch(${JSON.stringify(parent)}, () => {
        if (fs.existsSync(${JSON.stringify(releasePath)})) { watcher.close(); resolve(); }
      }); if (fs.existsSync(${JSON.stringify(releasePath)})) { watcher.close(); resolve(); } });
      fs.writeFileSync(${JSON.stringify(providerFinished)}, "finished");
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
      let churn: Worker | undefined;
      const stopChurn = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2)),
        shutdownGate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 6)),
        maxWriteMs = process.platform === "win32" ? 30_000 : 3_000;
      try {
        const rawRepoRoot = path.join(parent, "repo");
        mkdirSync(rawRepoRoot);
        const repoRoot = realpathSync.native(rawRepoRoot);
        mkdirSync(path.join(repoRoot, "workspace-churn"));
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
        let workspaceWatchRegistrations = 0;
        // The watcher must not be installed in the writer thread, even if the workspace churns.
        const preload = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import threads, { parentPort, workerData } from "node:worker_threads";
const canonicalize = (target) => {
  if (typeof target !== "string" && !(target instanceof URL)) return String(target ?? "");
  try {
    return fs.realpathSync.native(String(target));
  } catch {
    return String(target);
  }
};
if (workerData?.shutdownGate && canonicalize(workerData?.cwd) !== ${JSON.stringify(repoRoot)}) {
  Atomics.store(new Int32Array(workerData.shutdownGate), 2, 1);
  const NativeWorker = threads.Worker;
  threads.Worker = class extends NativeWorker {
    constructor(url, options = {}) {
      const isMonitor = canonicalize(options.workerData?.cwd) === ${JSON.stringify(repoRoot)};
      if (isMonitor) Atomics.store(new Int32Array(workerData.shutdownGate), 3, 1);
      super(url, options);
      if (isMonitor) {
        const gate = new Int32Array(workerData.shutdownGate), post = this.postMessage.bind(this);
        this.once("exit", () => {
          Atomics.store(gate, 4, Math.round(performance.now()));
          Atomics.store(gate, 5, Atomics.load(new Int32Array(workerData.stopChurn), 1));
        });
        this.postMessage = (message, ...args) => {
          if (message !== "close") return post(message, ...args);
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
          void Promise.resolve(Atomics.waitAsync(gate, 1, 0).value).then(() => post(message, ...args));
        };
      }
    }
  };
  syncBuiltinESMExports();
}
const nativeWatch = fs.watch;
fs.watch = function(target, options, listener) {
  const watcher = nativeWatch.call(this, target, options, listener);
  if (canonicalize(target) === ${JSON.stringify(repoRoot)} && (options?.recursive || process.platform === "linux")) {
    if (canonicalize(workerData?.cwd) === ${JSON.stringify(repoRoot)}) fs.writeFileSync(${JSON.stringify(watcherReady)}, "ready");
    else parentPort.postMessage({ schema: "test-recursive-workspace-watch" });
  }
  return watcher;
};
syncBuiltinESMExports();
`;
        const binding = withPolicyGroup(
          { actor, source: "local" as const, writerEpoch: fence.epoch, writerEpochFence: fence },
          "contributor",
        );
        supervisor = await openWriterSupervisor(
          {
            repoId,
            rootDir,
            ownerId: "writer-queue-depth",
            authorizationCenter: policyTestCenter,
            defaultWriterEpochFence: fence,
            identitySession: async () => binding.identityAuthorization.session,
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
            connectHost: probedOrchestrationHost((options) => ({
              ...options,
              workerData: { ...options.workerData, shutdownGate: shutdownGate.buffer, stopChurn: stopChurn.buffer },
              execArgv: [
                ...(options.execArgv ?? []),
                "--import",
                `data:text/javascript,${encodeURIComponent(preload)}`,
              ],
            })),
            createWorker: (url, options) => {
              const worker = new Worker(url, {
                ...options,
                workerData: { ...options.workerData, shutdownGate: shutdownGate.buffer, stopChurn: stopChurn.buffer },
                execArgv: [...options.execArgv, "--import", `data:text/javascript,${encodeURIComponent(preload)}`],
              });
              worker.on("message", (message: { schema?: string }) => {
                if (message.schema === "test-recursive-workspace-watch") workspaceWatchRegistrations += 1;
              });
              return worker;
            },
          },
        );
        const spawned = await supervisor.request<{ readonly runtimeSessionId: string; readonly dispatchId: string }>(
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
        await waitForFile(readyPath, t.signal);
        await waitForFile(watcherReady, t.signal);
        assert.equal(workspaceWatchRegistrations, 0, "the writer must not recursively watch the workspace");
        publishedQueueDepths.length = 0;
        churn = new Worker(
          `const fs = require("node:fs");
         const path = require("node:path");
         const { parentPort, workerData } = require("node:worker_threads");
         const stop = new Int32Array(workerData.stop);
         for (let i = 0; i < workerData.files; i++) fs.writeFileSync(path.join(workerData.dir, "file-" + i), "created");
         parentPort.postMessage({ ready: true });
         let writes = 0;
         while (Atomics.load(stop, 0) === 0 && writes < workerData.limit) {
           fs.writeFileSync(path.join(workerData.dir, "file-" + (writes % workerData.files)), "changed");
           writes++;
           Atomics.store(stop, 1, writes);
         }
         parentPort.postMessage({ writes, limitReached: writes === workerData.limit });`,
          {
            eval: true,
            workerData: {
              dir: path.join(repoRoot, "workspace-churn"),
              files: fileCount,
              stop: stopChurn.buffer,
              limit: 1_000_000,
            },
          },
        );
        let churnWrites = 0,
          churnLimitReached = false;
        const ready = new Promise<void>((resolve, reject) => {
          churn!.on("message", (message: { ready?: boolean; writes?: number; limitReached?: boolean }) => {
            if (message.ready) resolve();
            if (typeof message.writes === "number") churnWrites = message.writes;
            if (message.limitReached) churnLimitReached = true;
          });
          churn!.once("error", reject);
        });
        const churnExited = new Promise<void>((resolve, reject) => {
          churn!.once("error", reject);
          churn!.once("exit", (code) =>
            code === 0 ? resolve() : reject(new Error(`churn worker exited ${String(code)}`)),
          );
        });
        void churnExited.catch(() => {});
        await ready;
        await waitForWorkspaceProgress(repoRoot, spawned.dispatchId, t.signal);
        const writeStarted = performance.now(),
          receipt = await supervisor.request<{ readonly outcome: string }>(
            "run",
            { action: { kind: "task-create", taskId: "task_workspace_burst", title: "Write during workspace churn" } },
            binding,
          ),
          writeMs = Math.round(performance.now() - writeStarted);
        t.diagnostic(`initialTaskCreateMs=${writeMs} workspaceFiles=${fileCount}`);
        assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
        assertPerformanceBudget(
          writeMs,
          maxWriteMs,
          `ordinary write during workspace churn took ${String(writeMs)} ms`,
        );
        if (measureP95) {
          assert.ok(fileCount > 0 && fileCount <= 4_000, "p95 acceptance requires at most 4,000 files");
          assert.equal(process.platform, "linux", "CPU idle measurement uses Linux /proc/stat");
          const samples: {
            elapsedMs: number;
            idleBefore: number;
            totalBefore: number;
            idleAfter: number;
            totalAfter: number;
            churnBefore: number;
            churnAfter: number;
          }[] = [];
          for (let index = 0; index < 40; index++) {
            const cpuBefore = cpuTicks(),
              churnBefore = Atomics.load(stopChurn, 1),
              start = performance.now();
            const sampleReceipt = await supervisor.request<{ readonly outcome: string }>(
              "run",
              {
                action: {
                  kind: "task-create",
                  taskId: `task_workspace_p95_${index}`,
                  title: "Measured workspace churn write",
                },
              },
              binding,
            );
            const elapsedMs = performance.now() - start,
              churnAfter = Atomics.load(stopChurn, 1),
              cpuAfter = cpuTicks();
            samples.push({
              elapsedMs,
              idleBefore: cpuBefore.idle,
              totalBefore: cpuBefore.total,
              idleAfter: cpuAfter.idle,
              totalAfter: cpuAfter.total,
              churnBefore,
              churnAfter,
            });
            assert.equal(sampleReceipt.outcome, "applied", JSON.stringify(sampleReceipt));
          }
          const sorted = samples.map((sample) => sample.elapsedMs).sort((a, b) => a - b),
            p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!,
            idle = samples.map(
              (sample) => (100 * (sample.idleAfter - sample.idleBefore)) / (sample.totalAfter - sample.totalBefore),
            ),
            durationMs = samples.reduce((sum, sample) => sum + sample.elapsedMs, 0),
            changes = samples.reduce((sum, sample) => sum + sample.churnAfter - sample.churnBefore, 0);
          t.diagnostic(`p95Samples=${JSON.stringify(samples)}`);
          t.diagnostic(
            `p95Summary=${JSON.stringify({ fileCount, sampleCount: samples.length, p95Ms: p95, minIdlePercent: Math.min(...idle), changes, durationMs, changesPerSecond: (changes * 1000) / durationMs })}`,
          );
          assert.ok(
            samples.every((sample) => sample.churnAfter > sample.churnBefore),
            "churn must continue during each measured write",
          );
          assert.ok(
            idle.every((value) => value >= 20),
            "CPU idle below 20%: acceptance measurement is inconclusive",
          );
          assertPerformanceBudget(p95, 500, `ordinary write p95 was ${String(p95)} ms`, true, measureP95);
        }
        writeFileSync(releasePath, "release");
        await Atomics.waitAsync(shutdownGate, 0, 0, 20_000).value;
        t.diagnostic(
          `shutdownGate=${Array.from(shutdownGate).join(",")} providerFinished=${String(existsSync(providerFinished))}`,
        );
        assert.equal(Atomics.load(shutdownGate, 0), 1, "monitor shutdown must be requested and deliberately held open");
        const beforeExitWrite = Atomics.load(stopChurn, 1),
          exitWriteStarted = performance.now();
        const exitReceipt = await supervisor.request<{ readonly outcome: string }>(
          "run",
          { action: { kind: "task-create", taskId: "task_during_monitor_close", title: "Write during monitor close" } },
          binding,
        );
        const exitWriteMs = Math.round(performance.now() - exitWriteStarted);
        assert.equal(exitReceipt.outcome, "applied", JSON.stringify(exitReceipt));
        assertPerformanceBudget(
          exitWriteMs,
          maxWriteMs,
          `ordinary write during monitor shutdown took ${String(exitWriteMs)} ms`,
        );
        assert.ok(Atomics.load(stopChurn, 1) > beforeExitWrite, "workspace changes continued during the exit write");
        const writesAtShutdown = Atomics.load(stopChurn, 1),
          shutdownReleasedAt = performance.now();
        Atomics.store(shutdownGate, 1, 1);
        Atomics.notify(shutdownGate, 1);
        await runtimeExited.promise;
        const monitorExitMs = Math.round(Atomics.load(shutdownGate, 4) - shutdownReleasedAt),
          outcomeMs = Math.round(performance.now() - shutdownReleasedAt),
          writesAtMonitorExit = Atomics.load(shutdownGate, 5);
        Atomics.store(stopChurn, 0, 1);
        await churnExited;
        const maxQueueDepth = Math.max(0, ...publishedQueueDepths.filter((depth): depth is number => depth !== null));
        t.diagnostic(
          `workspaceFiles=${fileCount} churnWrites=${churnWrites} maxQueueDepth=${maxQueueDepth} taskCreateMs=${writeMs} exitTaskCreateMs=${exitWriteMs} maxWriteMs=${maxWriteMs}`,
        );
        assert.ok(churnWrites > 0, "changes continued while the ordinary write ran");
        assert.equal(churnLimitReached, false, "the bounded churn must still be active during the ordinary write");
        assert.ok(maxQueueDepth <= 3, `workspace churn left ${String(maxQueueDepth)} queued writes`);
        t.diagnostic(
          `shutdownToMonitorExitMs=${monitorExitMs} shutdownToOutcomeMs=${outcomeMs} writesAtShutdown=${writesAtShutdown} writesAtExit=${writesAtMonitorExit}`,
        );
        assert.ok(
          writesAtMonitorExit > writesAtShutdown || churnWrites > writesAtShutdown,
          "workspace changes continued through monitor shutdown",
        );
        assertPerformanceBudget(monitorExitMs, 1_000, `monitor shutdown took ${String(monitorExitMs)} ms`, true);
      } finally {
        Atomics.store(shutdownGate, 1, 1);
        Atomics.notify(shutdownGate, 1);
        Atomics.store(stopChurn, 0, 1);
        await churn?.terminate();
        writeFileSync(releasePath, "release");
        await supervisor?.close();
        removeTempRepository(parent);
      }
    },
  );

  function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    return { promise: new Promise<T>((settle) => (resolve = settle)), resolve };
  }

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

  function waitForWorkspaceProgress(rootDir: string, dispatchId: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("Aborted while waiting for workspace progress"));
        return;
      }
      const onAbort = () => {
        watcher.close();
        reject(signal?.reason ?? new Error("Aborted while waiting for workspace progress"));
      };
      const check = () => {
        if (readDispatchStream(rootDir, dispatchId)?.records.some((record) => record.kind === "workspace_activity")) {
          signal?.removeEventListener("abort", onAbort);
          watcher.close();
          resolve();
        }
      };
      const watcher = watch(path.dirname(dispatchStreamPath(rootDir, dispatchId)), check);
      signal?.addEventListener("abort", onAbort, { once: true });
      check();
    });
  }

  // Linux aggregate machine CPU counters; guest time is already included in user/nice.
  function cpuTicks(): { idle: number; total: number } {
    const fields = readFileSync("/proc/stat", "utf8").split("\n", 1)[0]!.trim().split(/\s+/).slice(1, 9).map(Number);
    return { idle: fields[3]!, total: fields.reduce((sum, value) => sum + value, 0) };
  }
});

// Consolidated verbatim from packages/daemon/test/runtime-handoff-product.integration.test.ts
describe("runtime-handoff-product", () => {
  const git = gitImported1;
  // Explicit live acceptance uses the installed macOS Codex and each node's own auth link.
  // CI leaves this unset and runs the deterministic provider subprocess.
  const liveCodex = process.env.HARNESS_HANDOFF_LIVE_CODEX;

  // The provider subprocess is deterministic; TLS, node identity, private transfer, task worktrees,
  // both daemon hosts, worker-host process records and the actual resume adapter are real.
  test(
    "node handoff facade exports a settled process and launches the same native session at the exact SHA",
    { timeout: liveCodex ? 360_000 : 120_000 },
    async (t) => {
      const fixtureNativeId = "019abcdef-1234-5678-9999-abcdef123456";
      const phrase = `private-handoff-tool-result-${randomUUID()}`;
      const pair = await prepareHandoffFleetPair(t, {
        probePrefix: "ha-handoff-product-probe-",
        resolveExecutable: (root) =>
          liveCodex ?? writeHandoffCodexExecutable(path.join(root, "codex.mjs"), fixtureNativeId, phrase),
        version: liveCodex ? execFileSync(liveCodex, ["--version"], { encoding: "utf8" }).trim() : "codex-cli 0.159.1",
        model: liveCodex ? "gpt-6.1-sol" : "gpt-5.6-sol",
        isolationState: "enforced",
        tokenContent: phrase,
      });
      const { f, repoId, taskId, installation, instance, localAuth, sourceRoot, targetRoot, openEdgeNode } = pair;
      const source = await openEdgeNode("node-one", sourceRoot, { withCli: true });
      const target = await openEdgeNode("node-two", targetRoot, { withCli: true });
      const first = await source.run("repo.agentRuntime.spawn", {
        agentId: "handoff-worker",
        runtimeInstanceId: instance.instanceId,
        taskId,
        handoffEnabled: true,
        prompt: liveCodex
          ? "This is a disposable handoff acceptance session. Read token.txt using your shell tool and remember its exact contents. Do not modify files, use ha, submit the task, or do other work. Respond only SOURCE_READY without repeating the token."
          : "Remember the private tool result.",
        dispatchKey: "handoff-product-source",
      });
      assert.equal(first.outcome, "applied", JSON.stringify(first));
      const dispatchId = String(first.dispatchId);
      const sourceWorktree = path.join(sourceRoot, ".worktrees", taskId);
      // The center's outcome wait is signalled after the worker's persisted process_exit,
      // local terminal record and task lease settlement have reached the publication path.
      const waitForOutcome = async (runtimeSessionId: string, expected: "succeeded" | "stopped" = "stopped") => {
        const receipt = await f.host.awaitRuntimeSessions(
          repoId,
          { runtimeSessionIds: [runtimeSessionId], mode: "all" },
          { ...localAuth, connectionSignal: t.signal },
        );
        // dec_614F7BBB18C8687E7EFC72173D: task-bound handoff sessions with final output
        // settle stopped when no delivery was witnessed.
        assert.equal(receipt.outcome, expected, JSON.stringify(receipt));
        assert.deepEqual(receipt.unavailable, []);
        assert.equal(
          makeTaskEventReader({ rootDir: f.repo, repoId })
            .read()
            .events.some(
              (event) =>
                event.type === "runtime_session_outcome_observed" &&
                event.payload.runtimeSessionId === runtimeSessionId,
            ),
          true,
        );
      };
      await waitForOutcome(String(first.runtimeSessionId));
      const sourceStream = readDispatchStream(sourceRoot, dispatchId);
      assert.ok(sourceStream?.terminalOutcome);
      assert.equal(sourceStream.process?.exited, true);
      assert.equal(runtimePidIsAlive(sourceStream.process!.pid), false);
      const nativeId = readDispatchStream(sourceRoot, dispatchId)?.providerSessionId;
      assert.ok(nativeId);
      if (!liveCodex) assert.equal(nativeId, fixtureNativeId);
      assert.equal(
        runtimeSessionMissingOutcomeEvidence(readDispatchStream(sourceRoot, dispatchId)!.terminalOutcome!.payload),
        null,
        JSON.stringify(readDispatchStream(sourceRoot, dispatchId)?.terminalOutcome),
      );
      const sourceSessions = path.join(
        source.userRoot,
        "runtime-instances",
        instance.instanceId,
        "home/.codex/sessions",
      );
      const sourceFiles = globSync(`**/rollout-*-${nativeId}.jsonl`, { cwd: sourceSessions });
      assert.equal(sourceFiles.length, 1);
      const sourceNative = readFileSync(path.join(sourceSessions, sourceFiles[0]!));
      if (liveCodex) {
        const sourceRows = sourceNative
          .toString("utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const toolOutputs = sourceRows.filter(
          (row) =>
            row.type === "response_item" &&
            ["function_call_output", "custom_tool_call_output"].includes(row.payload?.type),
        );
        t.diagnostic(JSON.stringify({ stage: "source", nativeId, phrase, toolOutputs }));
        assert.ok(
          toolOutputs.some((row) => JSON.stringify(row.payload.output ?? "").includes(phrase)),
          "source fixture must actually read the token before handoff",
        );
      }
      const commit = git(sourceWorktree, "rev-parse", "HEAD");
      // The fixture publishes only to its temporary bare Git remote, as a completed source delivery would.
      git(sourceWorktree, "push", "-q", "origin", `HEAD:refs/heads/${taskId}`);
      writeFileSync(path.join(sourceWorktree, "dirty.txt"), "uncommitted");
      await assert.rejects(source.run("repo.agentRuntime.handoff", { operation: "export", dispatchId }), {
        code: "runtime_handoff_dirty",
      });
      rmSync(path.join(sourceWorktree, "dirty.txt"));
      const exported = await source.cli!(["runtime", "handoff", "export", dispatchId]);
      assert.equal(
        exported.outcome,
        "applied",
        JSON.stringify({
          exported,
          runtime: await f.host.read(
            repoId,
            "repo.agentRuntime.sessions.read",
            { runtimeSessionId: first.runtimeSessionId },
            f.auth,
          ),
          dispatch: makeTaskEventReader({ rootDir: f.repo, repoId })
            .read()
            .events.find((event) => event.type === "runtime_dispatch_requested"),
        }),
      );
      assert.equal(exported.ok, true, JSON.stringify(exported));
      assert.equal(exported.command, "runtime-handoff-claim", JSON.stringify(exported));
      assert.equal(Object.hasOwn(exported, "event"), false, JSON.stringify(exported));
      assert.equal(
        parseDaemonActionResult("repo.agentRuntime.handoff", exported).outcome,
        "applied",
        JSON.stringify(exported),
      );
      assert.throws(
        () =>
          parseDaemonActionResult("repo.agentRuntime.handoff", {
            ...exported,
            checkpoint: { ...(exported.checkpoint as JsonObject), commit: "invalid" },
          }),
        { code: "invalid_result" },
      );
      assert.equal((exported.checkpoint as JsonObject).commit, commit);
      const exportedNative = readFileSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "rollout.jsonl"));
      assert.deepEqual(exportedNative, sourceNative, "export preserves the settled source bytes");
      assert.equal(Number(((exported.checkpoint as JsonObject).blob as JsonObject).size), exportedNative.length);
      const started = await f.host.run(
        repoId,
        { kind: "task-start", taskId },
        f.owners.auth({ ...f.subject, nodeId: "node-two", viewId: "node-two" }),
      );
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      const claim = {
        operation: "claim",
        dispatchId,
        runtimeInstanceId: instance.instanceId,
        prompt: liveCodex
          ? "Without using tools or opening any files, what was the exact content read from token.txt earlier? Reply only with that content. If unavailable say UNKNOWN. Do no other work."
          : "Recall the tool result.",
        dispatchKey: "handoff-product-target",
      };
      const resumed = await target.cli!([
        "runtime",
        "handoff",
        "claim",
        dispatchId,
        "--instance",
        instance.instanceId,
        "--prompt",
        claim.prompt,
        "--idempotency-key",
        claim.dispatchKey,
      ]);
      assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
      const targetDispatch = String(resumed.dispatchId);
      const targetWorktree = path.join(targetRoot, ".worktrees", taskId);
      assert.equal(git(targetWorktree, "rev-parse", "HEAD"), commit);
      await waitForOutcome(String(resumed.runtimeSessionId));
      assert.ok(readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome);
      assert.equal(readDispatchStream(targetRoot, targetDispatch)?.providerSessionId, nativeId);
      assert.equal(readDispatchStream(targetRoot, targetDispatch)?.header.cwd, targetWorktree);
      const nativeFiles = globSync(`**/rollout-*-${nativeId}.jsonl`, {
        cwd: path.join(target.userRoot, "runtime-instances", instance.instanceId, "home/.codex/sessions"),
      });
      assert.equal(nativeFiles.length, 1);
      assert.match(
        path.basename(nativeFiles[0]!),
        /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-zA-Z0-9_-]+\.jsonl$/u,
      );
      {
        const native = readFileSync(
          path.join(target.userRoot, "runtime-instances", instance.instanceId, "home/.codex/sessions", nativeFiles[0]!),
        );
        const exportedBytes = exportedNative.length;
        assert.deepEqual(
          native.subarray(0, exportedBytes),
          exportedNative,
          "target retains the complete exported history",
        );
        const resumedRows = native
          .subarray(exportedBytes)
          .toString("utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        if (liveCodex)
          t.diagnostic(
            JSON.stringify({
              stage: "target",
              nativeId,
              commit,
              sourceBytes: sourceNative.length,
              exportedBytes,
              installedPrefixEqual: native.subarray(0, exportedBytes).equals(sourceNative),
              resumedRows: resumedRows.filter(
                (row) =>
                  (row.type === "response_item" && row.payload?.role === "assistant") ||
                  (row.type === "event_msg" &&
                    ["thread_settings_applied", "task_started", "task_complete"].includes(row.payload?.type)),
              ),
              terminal: readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome,
            }),
          );
        assert.equal(
          resumedRows.filter((row) => ["function_call", "custom_tool_call"].includes(row.payload?.type)).length,
          0,
          "target recalled context without tools",
        );
      }
      assert.equal(
        existsSync(path.join(target.userRoot, "runtime-instances", instance.instanceId, "home/.codex/auth.json")),
        Boolean(liveCodex),
      );
      if (liveCodex)
        assert.equal(
          lstatSync(
            path.join(target.userRoot, "runtime-instances", instance.instanceId, "home/.codex/auth.json"),
          ).isSymbolicLink(),
          true,
        );
      const replay = await target.run("repo.agentRuntime.handoff", claim);
      assert.equal(replay.dispatchId, resumed.dispatchId, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.handoffResumed, true);
      const repeated = await target.run("repo.agentRuntime.handoff", { ...claim, dispatchKey: "another-target" });
      assert.equal(repeated.code, "runtime_dispatch_already_resumed", JSON.stringify(repeated));
      const centerLocalRepeat = await f.host.handoffRuntime(
        repoId,
        { ...claim, dispatchKey: "center-local-repeat" },
        localAuth,
      );
      assert.equal(centerLocalRepeat.code, "runtime_dispatch_already_resumed", JSON.stringify(centerLocalRepeat));
      assert.equal(
        parseDaemonActionResult("repo.agentRuntime.handoff", centerLocalRepeat).code,
        "runtime_dispatch_already_resumed",
      );
      if (liveCodex) {
        const negative = await target.run("repo.agentRuntime.spawn", {
          runtimeInstanceId: instance.instanceId,
          prompt:
            "Without using tools or opening any files, what was the exact content read from token.txt earlier? Reply only with that content. If unavailable say UNKNOWN. Do no other work.",
          dispatchKey: "handoff-empty-negative",
          cwd: { scope: "repo-root" },
        });
        assert.equal(negative.outcome, "applied", JSON.stringify(negative));
        await waitForOutcome(String(negative.runtimeSessionId), "succeeded");
        assert.ok(readDispatchStream(targetRoot, String(negative.dispatchId))?.terminalOutcome);
        const negativeStream = readDispatchStream(targetRoot, String(negative.dispatchId))!;
        assert.notEqual(negativeStream.providerSessionId, nativeId);
        assert.match(negativeStream.terminalOutcome!.body, /UNKNOWN/u);
        assert.equal(negativeStream.terminalOutcome!.body.includes(phrase), false);
        t.diagnostic(
          JSON.stringify({
            emptySession: negativeStream.providerSessionId,
            emptyAnswer: negativeStream.terminalOutcome!.body,
          }),
        );
      }
      assert.ok(
        readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome?.body.includes(phrase),
        JSON.stringify(readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome),
      );
      const revoked = await source.cli!(["runtime", "handoff", "revoke", dispatchId]);
      assert.equal(revoked.outcome, "applied", JSON.stringify(revoked));
      assert.equal(existsSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "rollout.jsonl")), false);
      assert.equal(git(sourceRoot, "rev-parse", "HEAD"), commit, "source main stays at its original commit");
      if (liveCodex)
        t.diagnostic(
          JSON.stringify({
            provider: "real Codex",
            version: installation.version,
            source: sourceRoot,
            target: targetRoot,
            nativeId,
            commit,
            phrase,
            sourceDispatch: dispatchId,
            targetDispatch,
            resumedAnswer: readDispatchStream(targetRoot, targetDispatch)?.terminalOutcome?.body,
          }),
        );
      await source.host.close();
      await target.host.close();
      assert.ok(
        readFileSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "checkpoint.json"), "utf8").includes(
          commit,
        ),
      );
    },
  );

  // The directory a launch resolved is frozen into its dispatch stream and is the only
  // directory export, install and settlement metrics consult: an operator-configured
  // home survives a later isolation flip on the source, and the target installs into
  // the home its own prepared launch resolved — never a userRoot/instance layout.
  test("native handoff reads the launch-frozen provider directory on both nodes", { timeout: 240_000 }, async (t) => {
    const fixtureNativeId = "019abcdef-1234-5678-9999-abcdef123456";
    const phrase = "resolved-home-handoff-sentinel";
    const pair = await prepareHandoffFleetPair(t, {
      probePrefix: "ha-handoff-home-probe-",
      resolveExecutable: (root) => writeHandoffCodexExecutable(path.join(root, "codex.mjs"), fixtureNativeId, phrase),
      isolationState: "operator-environment",
    });
    const { f, repoId, taskId, instance, localAuth, sourceRoot, targetRoot, openEdgeNode } = pair;
    // Two independent operator homes: the source launch resolves home A, the target
    // launch resolves home C. Neither equals any userRoot/instance directory.
    const homeA = path.join(f.root, "operator-home-a");
    const homeC = path.join(f.root, "operator-home-c");
    const source = await openEdgeNode("node-one", sourceRoot, { runtimeEnv: { CODEX_HOME: homeA } });
    const target = await openEdgeNode("node-two", targetRoot, { runtimeEnv: { CODEX_HOME: homeC } });
    const waitForOutcome = async (runtimeSessionId: string) => {
      const receipt = await f.host.awaitRuntimeSessions(
        repoId,
        { runtimeSessionIds: [runtimeSessionId], mode: "all" },
        { ...localAuth, connectionSignal: t.signal },
      );
      // The handoff source settles stopped (no witnessed delivery); a zero exit plus a result
      // reference does not imply delivery.
      assert.equal(receipt.outcome, "stopped", JSON.stringify(receipt));
      assert.deepEqual(receipt.unavailable, []);
    };
    const dispatch = async (dispatchKey: string, prompt: string) => {
      const spawned = await source.run("repo.agentRuntime.spawn", {
        agentId: "handoff-worker",
        runtimeInstanceId: instance.instanceId,
        taskId,
        handoffEnabled: true,
        prompt,
        dispatchKey,
      });
      assert.equal(spawned.outcome, "applied", JSON.stringify(spawned));
      await waitForOutcome(String(spawned.runtimeSessionId));
      return spawned;
    };
    // Source launch: operator home A is frozen into the stream header at launch.
    const first = await dispatch("resolved-home-source", "Remember the private tool result.");
    const dispatchId = String(first.dispatchId);
    const sourceWorktree = path.join(sourceRoot, ".worktrees", taskId);
    assert.equal(readDispatchStream(sourceRoot, dispatchId)?.header.resolvedProviderDirectory, homeA);
    const sourceFiles = globSync(`**/rollout-*-${fixtureNativeId}.jsonl`, { cwd: path.join(homeA, "sessions") });
    assert.equal(sourceFiles.length, 1);
    const sourceNative = readFileSync(path.join(homeA, "sessions", sourceFiles[0]!));
    const commit = git(sourceWorktree, "rev-parse", "HEAD");
    git(sourceWorktree, "push", "-q", "origin", `HEAD:refs/heads/${taskId}`);
    // Flip the source instance to enforced isolation after settlement: the export must
    // still read the frozen home A, not the instance directory the flip created.
    const flipped = await source.host.runtimeInstance(
      "daemon.runtimeInstance.update",
      { instanceId: instance.instanceId, isolationState: "enforced" },
      localAuth,
    );
    assert.equal(flipped.outcome, "applied", JSON.stringify(flipped));
    const exported = await source.run("repo.agentRuntime.handoff", { operation: "export", dispatchId });
    assert.equal(exported.outcome, "applied", JSON.stringify(exported));
    assert.equal((exported.checkpoint as JsonObject).commit, commit);
    assert.equal(
      readFileSync(path.join(f.repo, ".harness/runtime-handoffs", dispatchId, "rollout.jsonl")).equals(sourceNative),
      true,
      "export reads the launch-frozen operator home after the isolation flip",
    );
    // The settled round released its lease; a new source round needs a started execution
    // before the edge will dispatch into it again.
    const reopened = await f.host.run(
      repoId,
      { kind: "task-transition", taskId, status: "planned", reason: "Reopen for the enforced-isolation source round" },
      f.auth,
    );
    assert.equal(reopened.outcome, "applied", JSON.stringify(reopened));
    const restarted = await f.host.run(repoId, { kind: "task-start", taskId }, f.auth);
    assert.equal(restarted.outcome, "applied", JSON.stringify(restarted));
    // The next launch of the same instance freezes its own witness: enforced isolation
    // resolves the instance directory the new launch actually uses.
    const second = await dispatch("resolved-home-source-enforced", "Settle again under enforced isolation.");
    const secondDispatchId = String(second.dispatchId);
    assert.equal(
      readDispatchStream(sourceRoot, secondDispatchId)?.header.resolvedProviderDirectory,
      path.join(source.userRoot, "runtime-instances", instance.instanceId, "home", ".codex"),
    );
    // A stream without a witness — every dispatch launched before the field existed —
    // fails closed instead of guessing a directory from current configuration.
    const streamFile = dispatchStreamPath(sourceRoot, secondDispatchId);
    const raw = readFileSync(streamFile, "utf8");
    const headerEnd = raw.indexOf("\n");
    const stripped = JSON.parse(raw.slice(0, headerEnd)) as Record<string, unknown>;
    delete stripped.resolvedProviderDirectory;
    writeFileSync(streamFile, `${JSON.stringify(stripped)}\n${raw.slice(headerEnd + 1)}`);
    await assert.rejects(
      source.run("repo.agentRuntime.handoff", { operation: "export", dispatchId: secondDispatchId }),
      {
        code: "runtime_handoff_rollout_missing",
      },
    );
    // Target claim: install and resume both use the home the target launch resolved (C).
    const returned = await f.host.run(
      repoId,
      { kind: "task-transition", taskId, status: "planned", reason: "Return before cross-node handoff" },
      f.auth,
    );
    assert.equal(returned.outcome, "applied", JSON.stringify(returned));
    const started = await f.host.run(
      repoId,
      { kind: "task-start", taskId },
      f.owners.auth({ ...f.subject, nodeId: "node-two", viewId: "node-two" }),
    );
    assert.equal(started.outcome, "applied", JSON.stringify(started));
    const claim = {
      operation: "claim",
      dispatchId,
      runtimeInstanceId: instance.instanceId,
      prompt: "Recall the tool result.",
      dispatchKey: "resolved-home-target",
    };
    const resumed = await target.run("repo.agentRuntime.handoff", claim);
    assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
    const targetDispatch = String(resumed.dispatchId);
    await waitForOutcome(String(resumed.runtimeSessionId));
    const targetStream = readDispatchStream(targetRoot, targetDispatch);
    assert.equal(targetStream?.header.resolvedProviderDirectory, homeC);
    assert.equal(targetStream?.providerSessionId, fixtureNativeId);
    assert.ok(targetStream?.terminalOutcome);
    assert.equal(
      targetStream.terminalOutcome!.body.includes(phrase),
      true,
      "the resumed provider read the rollout installed into its own resolved home",
    );
    const installedFiles = globSync(`**/rollout-*-${fixtureNativeId}.jsonl`, { cwd: path.join(homeC, "sessions") });
    assert.equal(installedFiles.length, 1);
    assert.equal(
      existsSync(path.join(target.userRoot, "runtime-instances", instance.instanceId, "home", ".codex", "sessions")),
      false,
      "no rollout is installed into a userRoot/instance layout",
    );
    assert.equal(
      JSON.stringify(
        makeTaskEventReader({ rootDir: f.repo, repoId })
          .read()
          .events.filter((event) => event.type === "runtime_handoff_exported"),
      ).includes(phrase),
      false,
      "the private tool result never reaches the canonical ledger",
    );
  });
});
