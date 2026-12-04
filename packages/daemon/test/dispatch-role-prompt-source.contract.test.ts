// harness-test-tier: contract
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentDefinitionSnapshot } from "@harness-anything/kernel";
import type { RuntimeInstallationWitness, RuntimeInstanceSummary } from "../src/daemon-host/agent-runtime-instances.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { authenticateRuntimeExecutionCredential } from "../src/daemon-host/runtime-execution-credential.ts";
import { policyTestCenter, withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import {
  acceptedWorkDecision,
  openBootstrappedRepoCell as openRepoCell,
  setFixtureAgentBinding,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { evidence } from "./task-surface.fixtures.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function git(root: string, ...args: string[]): void {
  execFileSync("git", ["-C", root, ...args]);
}

function initGitRepo(root: string): void {
  git(root, "init", "-q");
  git(root, "config", "user.name", "Role Source Contract Test");
  git(root, "config", "user.email", "role-source@example.invalid");
  writeFileSync(path.join(root, "README.md"), "fixture\n", "utf8");
  git(root, "add", "README.md");
  git(root, "commit", "-qm", "base");
}

function makeAgyInstance(instanceId: string): RuntimeInstanceSummary {
  return {
    schemaVersion: 2,
    instanceId,
    name: `AGY ${instanceId}`,
    kindId: "agy",
    installationId: "installation-agy",
    providerId: "google",
    models: ["gemini-4-neon"],
    defaultModel: "gemini-4-neon",
    enabled: true,
    permissionMode: "bypass",
    authMode: "subscription",
    authState: "authenticated",
    authReadiness: { status: "ready", code: null, hint: null },
    isolationState: "operator-environment",
    configuration: {},
  };
}

function makeAgyDefinition(instanceId: string): AgentDefinitionSnapshot {
  return {
    schema: "agent-definition-snapshot/v1",
    configVersion: 1,
    instanceId,
    installationId: "installation-agy",
    kindId: "agy",
    providerId: "google",
    model: "gemini-4-neon",
    reasoningEffort: "high",
    endpointKind: "official",
    baseUrlHash: null,
    authMode: "subscription",
  };
}

const agyInstallation: RuntimeInstallationWitness = {
  installationId: "installation-agy",
  kindId: "agy",
  executablePath: process.execPath,
  version: "1.0.0",
  capabilities: ["structured_witness", "resume", "attach", "session_identity"],
  verifiedAt: "2026-12-03T00:00:00.000Z",
};

interface FakeTurnHandle {
  readonly prompt: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly dispatchId: string;
  finish: (code: number | null) => void;
}

function createFakeAgyController() {
  const turns: FakeTurnHandle[] = [];
  let nextPid = 920_000;
  const launcher = (
    prepared: { readonly env: Readonly<Record<string, string | undefined>>; readonly prompt: string },
    persistence: { readonly dispatchId: string },
  ) => {
    const pid = nextPid++;
    const exitListeners: ((code: number | null) => void)[] = [];
    let exited = false;
    const handle: FakeTurnHandle = {
      prompt: prepared.prompt,
      env: { ...prepared.env },
      dispatchId: persistence.dispatchId,
      finish: (code) => {
        if (exited) return;
        exited = true;
        for (const listener of exitListeners) listener(code);
      },
    };
    turns.push(handle);
    return {
      pid,
      onOutput: () => undefined,
      onErrorOutput: () => undefined,
      onExit: (listener: (code: number | null) => void) => {
        exitListeners.push(listener);
      },
      terminate: () => {
        handle.finish(null);
      },
      liveDescendantPids: async () => ({ available: true as const, pids: [] as const }),
    };
  };
  return { turns, launcher };
}

function hasRoleMismatchWarning(warnings: unknown, declared: string, dispatched: string): boolean {
  const pattern = new RegExp(`declaration.*"${declared}".*dispatch.*"${dispatched}"`, "iu");
  return Array.isArray(warnings) && warnings.some((warning) => pattern.test(String(warning)));
}

async function createTask(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  owner: ReturnType<typeof withPolicyGroup>,
  input: {
    readonly title: string;
    readonly taskClass?: "work" | "task";
    readonly parentTaskId?: string;
    readonly decisionRef?: string;
  },
): Promise<{ readonly taskId: string; readonly packagePath: string }> {
  const res = await cell.run(
    {
      kind: "task-create",
      title: input.title,
      ...(input.taskClass ? { taskClass: input.taskClass } : {}),
      ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      ...(input.decisionRef ? { decisionRef: input.decisionRef } : {}),
    },
    owner,
  );
  assert.equal(res.outcome, "applied", JSON.stringify(res));
  await waitForFixturePublication(cell, res.opId, owner);
  const packagePath = String((res as Record<string, unknown>).packagePath);
  await realizeTaskPlanFixture(cell.status().rootDir, packagePath, async (planPath: string) => {
    const submitted = await cell.run({ kind: "doc-submit", paths: [planPath] }, owner);
    if (submitted.outcome === "applied") await waitForFixturePublication(cell, submitted.opId, owner);
    return submitted;
  });
  return {
    taskId: String((res as Record<string, unknown>).taskId ?? (evidence(res) as { readonly taskId: string }).taskId),
    packagePath,
  };
}

async function settleAutoDispatchedReviews(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  owner: ReturnType<typeof withPolicyGroup>,
  turns: readonly FakeTurnHandle[],
): Promise<void> {
  for (const turn of turns) {
    let runtimeSessionId: string | undefined;
    const lifeDeadline = Date.now() + 5000;
    while (Date.now() < lifeDeadline) {
      const read = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [turn.dispatchId] });
      if (read.status === "ready" && read.rows[0]?.attempt.runtimeSessionId) {
        runtimeSessionId = read.rows[0].attempt.runtimeSessionId;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(runtimeSessionId, `expected runtimeSessionId for auto-dispatched turn ${turn.dispatchId}`);
    const cancelled = await cell.cancelRuntime({ runtimeSessionId }, owner);
    assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));
    turn.finish(0);
    await cell.awaitRuntimeOutcome(runtimeSessionId);
    const settleDeadline = Date.now() + 5000;
    let groupSettled = false;
    while (Date.now() < settleDeadline) {
      const read = await cell.readDispatchLifecycle({ by: "dispatch", dispatchIds: [turn.dispatchId] });
      if (read.status === "ready" && read.rows[0]?.policy.groupSettled === true) {
        groupSettled = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(groupSettled, true, `auto-dispatched turn ${turn.dispatchId} did not settle`);
  }
  await cell.settlePendingMaterialization("settle cancelled auto-dispatched review turn");
}

test(
  "dispatch role controls prompt discipline and receipt warnings when agent declaration role differs",
  { timeout: 60_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ha-dispatch-role-source-"));
    const repoId = workspaceId("dispatch-role-source");
    const owner = withPolicyGroup(
      { actor: { principal: { personId: "person-owner" }, executor: null }, source: "local" as const },
      "admin",
    );
    const fake = createFakeAgyController();
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initGitRepo(root);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(root),
        ownerId: "dispatch-role-source-owner",
        runtimeDaemonRoute: {
          userRoot: path.join(root, ".daemon-user-root"),
          daemonId: "dispatch-role-source",
          endpoint: path.join(root, ".daemon.sock"),
        },
        runtimeInstances: () => [makeAgyInstance("agy-main")],
        prepareRuntimeLaunch: async (_instanceId, request) => ({
          definition: makeAgyDefinition("agy-main"),
          installation: agyInstallation,
          protocolFamily: "agy",
          executablePath: agyInstallation.executablePath,
          args: ["--output-format", "stream-json"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        }),
        runtimeLaunch: fake.launcher as never,
      });

      for (const [id, role] of [
        ["declared-reviewer", "reviewer"],
        ["declared-worker", "worker"],
      ] as const) {
        setFixtureAgentBinding(root, id, "agy-main");
        const installed = await cell.run(
          {
            kind: "agent-install",
            declaration: {
              schema: "agent-declaration/v1",
              id,
              name: `Agent ${id}`,
              instructions: `Instructions for ${id}.`,
              role,
              runtimes: [{ type: "agy", model: "gemini-4-neon" }],
            },
          },
          owner,
        );
        assert.equal(installed.outcome, "applied", JSON.stringify(installed));
        await waitForFixturePublication(cell, installed.opId, owner);
      }

      const decisionRef = await acceptedWorkDecision(cell, owner, "dispatch-role-source");
      const { taskId: workId } = await createTask(cell, owner, { title: "Work Root", taskClass: "work", decisionRef });
      const { taskId: taskImpl } = await createTask(cell, owner, {
        title: "Reviewer-declared agent implements a task",
        parentTaskId: workId,
      });
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: taskImpl, executionId: "exe-impl-1" }, owner)).outcome,
        "applied",
      );

      // 1) A reviewer-declared Agent taking an implementation dispatch must receive Worker Role
      //    discipline (including submission discipline) and never Reviewer Role, and the receipt
      //    must record both declared ("reviewer") and dispatch ("worker") roles.
      const implReceipt = await cell.spawnRuntime(
        {
          agentId: "declared-reviewer",
          taskId: taskImpl,
          prompt: "Complete the task and submit.",
          dispatchKey: "impl-with-reviewer-agent",
        },
        owner,
      );
      assert.equal(implReceipt.outcome, "applied", JSON.stringify(implReceipt));
      const implLaunch = fake.turns.at(-1)!;
      assert.match(implLaunch.prompt, /# Worker Role/u);
      assert.match(implLaunch.prompt, /Never hand off without a submitted cut/u);
      assert.doesNotMatch(implLaunch.prompt, /# Reviewer Role/u);
      const implCred = await authenticateRuntimeExecutionCredential(
        await policyTestCenter(),
        implLaunch.env.HARNESS_EXECUTION_CREDENTIAL!,
      );
      assert.equal(implCred.role, "implementation");
      assert.ok(
        hasRoleMismatchWarning(implReceipt.warnings, "reviewer", "worker"),
        `expected role mismatch warning in implementation receipt, got ${JSON.stringify(implReceipt.warnings)}`,
      );
      implLaunch.finish(0);

      // 2) A worker-declared Agent taking a review dispatch must receive Reviewer Role discipline
      //    and never Worker Role / submission discipline, and the receipt must record both roles.
      const { taskId: taskRev, packagePath } = await createTask(cell, owner, {
        title: "Worker-declared agent reviews a submitted task",
        parentTaskId: workId,
      });
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: taskRev, executionId: "exe-rev-1" }, owner)).outcome,
        "applied",
      );
      writeFileSync(
        path.join(root, "harness", packagePath, "closeout.md"),
        "# Closeout\n\n## Summary\n\nReady.\n\n## What Changed\n\n- Fixture.\n\n## Verification\n\n- None.\n\n## Residual Risk\n\n- None.\n\n## Same Mechanism Elsewhere\n\nN/A.\n\n## 摘要\n\n就绪。\n\n## 验证\n\n夹具。\n",
        "utf8",
      );
      const turnsBeforeRevSubmit = fake.turns.length;
      const submitted = await cell.run({ kind: "task-submit", taskId: taskRev, executionId: "exe-rev-1" }, owner);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      await waitForFixturePublication(cell, submitted.opId, owner);
      await settleAutoDispatchedReviews(cell, owner, fake.turns.slice(turnsBeforeRevSubmit));

      const revReceipt = await cell.spawnRuntime(
        {
          agentId: "declared-worker",
          role: "reviewer",
          taskId: taskRev,
          executionId: "exe-rev-1",
          prompt: "Independently review this task.",
          dispatchKey: "review-with-worker-agent",
        },
        owner,
      );
      assert.equal(revReceipt.outcome, "applied", JSON.stringify(revReceipt));
      const revLaunch = fake.turns.at(-1)!;
      assert.match(revLaunch.prompt, /# Reviewer Role/u);
      assert.doesNotMatch(revLaunch.prompt, /# Worker Role/u);
      assert.doesNotMatch(revLaunch.prompt, /Never hand off without a submitted cut/u);
      const revCred = await authenticateRuntimeExecutionCredential(
        await policyTestCenter(),
        revLaunch.env.HARNESS_EXECUTION_CREDENTIAL!,
      );
      assert.equal(revCred.role, "reviewer");
      assert.ok(
        hasRoleMismatchWarning(revReceipt.warnings, "worker", "reviewer"),
        `expected role mismatch warning in review receipt, got ${JSON.stringify(revReceipt.warnings)}`,
      );
      revLaunch.finish(0);

      // 3) task-dispatch-review also forwards role mismatch warnings onto its command receipt.
      const { taskId: taskCmdRev, packagePath: cmdRevPkg } = await createTask(cell, owner, {
        title: "Worker-declared agent dispatched through task-dispatch-review",
        parentTaskId: workId,
      });
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: taskCmdRev, executionId: "exe-cmd-rev-1" }, owner)).outcome,
        "applied",
      );
      writeFileSync(
        path.join(root, "harness", cmdRevPkg, "closeout.md"),
        "# Closeout\n\n## Summary\n\nReady.\n\n## What Changed\n\n- Fixture.\n\n## Verification\n\n- None.\n\n## Residual Risk\n\n- None.\n\n## Same Mechanism Elsewhere\n\nN/A.\n\n## 摘要\n\n就绪。\n\n## 验证\n\n夹具。\n",
        "utf8",
      );
      const autoTurnsBeforeSubmit = fake.turns.length;
      const submittedCmd = await cell.run(
        { kind: "task-submit", taskId: taskCmdRev, executionId: "exe-cmd-rev-1" },
        owner,
      );
      assert.equal(submittedCmd.outcome, "applied", JSON.stringify(submittedCmd));
      await waitForFixturePublication(cell, submittedCmd.opId, owner);
      assert.ok(fake.turns.length > autoTurnsBeforeSubmit, "submit should auto-dispatch the default reviewer");
      await settleAutoDispatchedReviews(cell, owner, fake.turns.slice(autoTurnsBeforeSubmit));
      const dispatchedReview = await cell.run(
        { kind: "task-dispatch-review", taskIds: [taskCmdRev], agentId: "declared-worker" },
        owner,
      );
      assert.equal(dispatchedReview.outcome, "applied", JSON.stringify(dispatchedReview));
      const cmdRevLaunch = fake.turns.at(-1)!;
      assert.match(cmdRevLaunch.prompt, /# Reviewer Role/u);
      assert.doesNotMatch(cmdRevLaunch.prompt, /# Worker Role/u);
      assert.ok(
        hasRoleMismatchWarning(dispatchedReview.warnings, "worker", "reviewer"),
        `expected mismatch warning in dispatch-review receipt, got ${JSON.stringify(dispatchedReview.warnings)}`,
      );
      cmdRevLaunch.finish(0);

      // 4) Negative control: matching declared role and dispatch role produces no role mismatch warning.
      const matchedReceipt = await cell.spawnRuntime(
        {
          agentId: "declared-reviewer",
          role: "reviewer",
          taskId: taskRev,
          executionId: "exe-rev-1",
          prompt: "Independently review with a reviewer-declared agent.",
          dispatchKey: "review-with-reviewer-agent",
        },
        owner,
      );
      assert.equal(matchedReceipt.outcome, "applied", JSON.stringify(matchedReceipt));
      assert.equal(matchedReceipt.warnings, undefined);
    } finally {
      await cell?.close();
      removeTempRepository(root);
    }
  },
);
