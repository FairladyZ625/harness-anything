// Consolidated test case bodies for socket-owner-boundary.integration.test.ts (Wave 13).
// Zero test()/describe() calls live here; 100% of registrations stay in the host .test.ts file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { workspaceScopeFromProjection } from "@harness-anything/application/queries";
import type {
  AgentDefinitionSnapshot,
  RuntimeInstallationWitness,
  TaskProjection,
  TaskProjectionListQuery,
} from "@harness-anything/kernel";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import type { RuntimeInstanceSummary } from "../src/daemon-host/agent-runtime-instances.ts";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell-types.ts";
import { readRepoInFlightWork } from "../src/daemon-host/repo-in-flight-work.ts";
import { workerLedgerPath } from "../src/daemon-host/worktree-setup.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";
import { actor } from "./task-surface.fixtures.ts";

type Wave13CaseFn = (t: TestContext) => void | Promise<void>;

export function createWorkspaceScopeReadCases() {
  let case0!: Wave13CaseFn;
  let case1!: Wave13CaseFn;
  let case2!: Wave13CaseFn;
  let case3!: Wave13CaseFn;
  let case4!: Wave13CaseFn;
  let case5!: Wave13CaseFn;
  let case6!: Wave13CaseFn;
  case0 = () => {
    const taskIds = Array.from({ length: 501 }, (_, index) => `task_lease_${String(index).padStart(3, "0")}`),
      queries: TaskProjectionListQuery[] = [],
      projection = {
        readDispatchLifecycle: () => ({ status: "ready", watermark: 1, sourceRevision: 1, rows: [], nextCursor: null }),
        list: (query: TaskProjectionListQuery = {}) => {
          queries.push(query);
          const start = query.cursor === undefined ? 0 : Number(query.cursor),
            rows = taskIds.slice(start, start + (query.limit ?? 100)).map((taskId) => ({
              taskId,
              snapshot: {
                lease: {
                  executionId: `exe_${taskId}`,
                  phase: "held",
                  actor: { executor: null, principal: { personId: "person_holder" } },
                },
              },
            }));
          return {
            status: "ready",
            watermark: 1,
            sourceRevision: 1,
            rows,
            page: {
              limit: query.limit ?? 100,
              cursor: query.cursor ?? null,
              nextCursor: start + rows.length < taskIds.length ? String(start + rows.length) : null,
            },
            warnings: [],
          };
        },
        readTaskIndex: () => {
          throw new Error("lease reads must not route through the general task index");
        },
        listEntities: () => [],
      } as unknown as TaskProjection;

    const result = readRepoInFlightWork({ projection, repoId: "repo", queueDepth: 0 });
    assert.equal(result.filter(({ kind }) => kind === "task-lease").length, 501);
    assert.equal(queries.length, 2);
    assert.ok(queries.every((query) => query.leaseOnly && query.limit === 500 && query.presentationStatus === false));
    assert.deepEqual(
      queries.map(({ cursor }) => cursor),
      [undefined, "500"],
    );
  };

  const task = (
    taskId: string,
    parentTaskId: string | null,
    status: "planned" | "active" | "blocked" | "done" | "cancelled",
    taskClass: "standard" | "work" = "standard",
    packageDisposition: "active" | "archived" = "active",
    supersededBy: string | null = null,
  ) => ({
    taskId,
    parentTaskId,
    status,
    taskClass,
    title: taskId,
    pinned: taskId === "root",
    workKind: null,
    riskTier: null,
    urgency: null,
    packageDisposition,
    supersededBy,
    packagePath: `harness/tasks/${taskId}`,
    updatedAt: "2026-09-20T00:00:00.000Z",
  });

  const projection = (rows: readonly ReturnType<typeof task>[], events: readonly Record<string, unknown>[] = []) =>
    ({
      readTaskIndex: () => ({ status: "ready", rows, watermark: 12, sourceRevision: 12, warnings: [] }),
      readEventSummaries: (afterRevision: number, limit: number, scope: { taskIds: string[] }) => ({
        status: "ready",
        events: events
          .filter(
            (event) => Number(event.workspaceRevision) > afterRevision && scope.taskIds.includes(String(event.taskId)),
          )
          .slice(-limit),
        hasMore: false,
        watermark: events.at(-1)?.workspaceRevision ?? 0,
        sourceRevision: events.at(-1)?.workspaceRevision ?? 0,
      }),
    }) as never;

  case1 = () => {
    const rows = [
      task("root", null, "active", "work"),
      task("group", "root", "active", "work"),
      task("doing", "group", "active"),
      task("done", "root", "done"),
      task("cancelled", "root", "cancelled", "standard", "archived"),
      task("outside", null, "done"),
    ];
    const result = workspaceScopeFromProjection(projection(rows), { rootTaskId: "root", limit: 2 });

    assert.deepEqual(result.counts, { done: 1, executing: 1, pending: 0, blocked: 0, planned: 0, cancelled: 1 });
    assert.equal(result.scope.descendantCount, 4);
    assert.equal(result.scope.executableLeafCount, 3);
    assert.equal(result.scope.archivedCount, 1);
    assert.deepEqual(
      result.groups.map(({ taskId }) => taskId),
      ["group"],
    );
    assert.deepEqual(
      result.tasks.map(({ taskId }) => taskId),
      ["cancelled", "doing"],
    );
    assert.equal(result.page.nextCursor, "doing");
    assert.deepEqual(result.memberTaskIds, ["cancelled", "doing", "done", "group"]);
  };

  case2 = () => {
    const rows = [
      task("root", null, "active", "work"),
      task("live", "root", "planned"),
      task("archived-only", "root", "planned", "standard", "archived"),
      task("retired", "root", "cancelled", "standard", "archived", "task_replacement"),
    ];
    const result = workspaceScopeFromProjection(projection(rows), { rootTaskId: "root" });

    assert.deepEqual(result.counts, { done: 0, executing: 0, pending: 0, blocked: 0, planned: 2, cancelled: 1 });
    assert.deepEqual(
      result.tasks.map(({ taskId }) => taskId),
      ["archived-only", "live", "retired"],
    );
    assert.deepEqual(result.memberTaskIds, ["archived-only", "live", "retired"]);
    assert.equal(result.scope.descendantCount, 3);
    assert.equal(result.scope.executableLeafCount, 3);
    assert.equal(result.scope.archivedCount, 2);
  };

  case3 = () => {
    const result = workspaceScopeFromProjection(
      {
        readTaskIndex: () => ({
          status: "pending",
          rows: [task("root", "missing", "planned", "work")],
          watermark: 8,
          sourceRevision: 9,
          warnings: ["projection_missing"],
        }),
        readEventSummaries: () => ({ status: "pending", events: [], watermark: 0, sourceRevision: 0 }),
      } as never,
      { rootTaskId: "root" },
    );
    assert.deepEqual(result.incompleteParentRefs, ["missing"]);
    assert.equal(result.status, "pending");
    assert.deepEqual(result.ancestors, []);
  };

  case4 = () => {
    const rows = [
      task("root", null, "active", "work"),
      task("task_A", "root", "planned"),
      task("task_a", "root", "planned"),
    ];
    const source = projection(rows);
    const taskIds: string[] = [];
    let cursor: string | undefined;

    do {
      const page = workspaceScopeFromProjection(source, {
        rootTaskId: "root",
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      taskIds.push(...page.tasks.map(({ taskId }) => taskId));
      cursor = page.page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    assert.deepEqual(taskIds, ["task_a", "task_A"]);
  };

  case5 = () => {
    const rows = [task("root", null, "active", "work"), task("member", "root", "active")],
      events = [
        {
          eventId: "outside",
          schema: "ci-run-observation-event/v3",
          type: "ci_run_observed",
          occurredAt: "2026-09-20T00:00:00.000Z",
          workspaceRevision: 1,
          taskId: "outside",
          summary: "outside",
        },
        {
          eventId: "inside",
          schema: "ci-run-observation-event/v3",
          type: "ci_run_observed",
          occurredAt: "2026-09-20T00:01:00.000Z",
          workspaceRevision: 2,
          taskId: "member",
          summary: "inside",
        },
      ];
    const result = workspaceScopeFromProjection(projection(rows, events), { rootTaskId: "root" });

    assert.equal(result.eventSummaries.length, 1);
    assert.equal(result.eventSummaries[0]?.eventId, "inside");
    assert.equal(JSON.stringify(result.eventSummaries).includes("test-2406"), false);
    assert.ok(Buffer.byteLength(JSON.stringify(result.eventSummaries)) < 2_000);
  };

  case6 = async () => {
    const { measureReadScale } = await import("./fixtures/g38-read-cost.mjs");
    const groups = {
      "task-history": [
        "agenda",
        "claimable-tasks",
        "cli-doctor-health",
        "cli-graph",
        "cli-work-list",
        "cli-work-show",
        "in-flight-work",
        "repo.works.briefs.read",
        "repo.works.index",
        "repo.workspace.scope.read",
        "task-list",
      ],
      "runtime-sessions": [
        "agenda",
        "cli-task-list",
        "cli-work-list",
        "repo.works.briefs.read",
        "repo.works.index",
        "repo.workspace.scope.read",
      ],
      dispatches: [
        "agenda",
        "cli-task-list",
        "cli-work-list",
        "repo.works.briefs.read",
        "repo.works.index",
        "repo.workspace.scope.read",
      ],
      relations: ["repo.workspace.scope.read"],
    };
    for (const [dimension, probeIds] of Object.entries(groups))
      for (const size of [200, 2000]) {
        const measured = await measureReadScale("postgres", dimension, size, { probeIds });
        process.stdout.write(
          `G38_P1_ORIGINAL ${JSON.stringify({ node: process.versions.node, dimension, size, measured })}\n`,
        );
      }
  };
  return { case0, case1, case2, case3, case4, case5, case6 };
}

export function createWorktreePrivateReadsetCases() {
  let case0!: Wave13CaseFn;
  const binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" as const }, "contributor"),
    definition: AgentDefinitionSnapshot = {
      schema: "agent-definition-snapshot/v1",
      configVersion: 1,
      instanceId: "codex-private",
      installationId: "installation-private",
      kindId: "codex",
      providerId: "openai",
      model: "private-model",
      reasoningEffort: "high",
      endpointKind: "custom",
      baseUrlHash: "sha256:289d412cd8961bf0",
      authMode: "api-key",
    },
    installation: RuntimeInstallationWitness = {
      installationId: definition.installationId,
      kindId: definition.kindId,
      version: "1.0.0",
      executablePath: "/usr/local/bin/codex",
      observedAt: "2026-10-22T00:00:00.000Z",
      digest: `sha256:${"a".repeat(64)}`,
    },
    standard = "harness/governance/standards/testing-standard.md",
    skill = "harness/skills/agent-dev-standards/SKILL.md",
    skillScript = "harness/skills/agent-dev-standards/scripts/census.mjs",
    // As written in a prompt: forward slashes, exactly what the reference extractor records.
    entry = "harness/skills/test-isolation/dispatch-isolated-test.mjs";

  case0 = async (t) => {
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ha-worktree-private-")));
    let prepared: { readonly cwd: string; readonly prompt: string } | undefined;
    t.after(() => removeTempRepository(root));
    repositoryWithPrivateLedger(root);
    const cell = await openRepoCell({
      repoId: workspaceId("worktree-private"),
      rootDir: canonicalRoot(root),
      ownerId: "worktree-private-test",
      runtimeDaemonRoute: {
        userRoot: path.join(root, ".daemon-user"),
        daemonId: "worktree-private-test",
        endpoint: path.join(root, ".daemon-user", "daemon.sock"),
      },
      runtimeInstances: () => [instance()],
      prepareRuntimeLaunch: (_instanceId, request) => {
        prepared = request;
        return {
          definition,
          installation,
          executablePath: installation.executablePath,
          args: ["exec", "--json", "-"],
          env: {},
          cwd: request.cwd,
          prompt: request.prompt,
        };
      },
      runtimeLaunch: () => ({
        pid: 5252,
        onOutput: () => undefined,
        onErrorOutput: () => undefined,
        onExit: () => undefined,
        terminate: () => undefined,
      }),
    });
    const installed = await cell.run(
      {
        kind: "agent-install",
        declaration: {
          schema: "agent-declaration/v1",
          id: "private-reader",
          name: "Private Reader",
          instructions: "Read the private standards before acting.",
          prompts: [`预置 Read Set：${skill}；${standard}；……`],
          // The same file is also a Required Skill, which is the case that used to get two paths.
          skills: [{ id: "agent-dev-standards", path: "skills/agent-dev-standards" }],
          runtimes: [{ type: "codex" }],
        },
      },
      binding,
    );
    assert.equal(installed.outcome, "applied", JSON.stringify(installed));
    const created = await cell.run(
      { kind: "task-create", taskId: "task_private_worker", title: "Read the private ledger" },
      binding,
    );
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    // The standard-task preset binds a repository-diff task to its own worktree, and the dispatch
    // prepares that checkout itself — the production shape, not a hand-made directory.
    await realizeTaskPlanFixture(
      root,
      String(created.packagePath),
      (planPath) => cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      "Read the private ledger",
    );
    const receipt = await cell.spawnRuntime(
      {
        runtimeInstanceId: definition.instanceId,
        agentId: "private-reader",
        taskId: "task_private_worker",
        dispatchKey: "private-dispatch",
      },
      binding,
    );
    await cell.close();
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    assert.equal(prepared?.cwd, path.join(root, ".worktrees", "task_private_worker"));
    const prompt = prepared!.prompt;

    // The premise stands: the referenced files are absent under the worker root.
    assert.equal(existsSync(path.join(prepared!.cwd, standard)), false, "a worktree checks out no private ledger");
    // The private read set uses the same sealed Skill path as Required Skills.
    assert.match(prompt, /# Private Ledger Paths \(read-only\)/u);
    const requiredSkill = /(?:^|\n)- agent-dev-standards: (.+)(?:\n|$)/u.exec(prompt)?.[1];
    assert.ok(requiredSkill, "Required Skills must name the selected skill");
    assert.match(requiredSkill, /runtime[/\\]sealed-skills[/\\][^/\\]+[/\\]agent-dev-standards[/\\]SKILL\.md$/u);
    const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    for (const [reference, readable] of [
      [standard, workerLedgerPath(root, prepared!.cwd, path.join(root, standard))],
      [skill, requiredSkill],
    ] as const) {
      assert.equal(existsSync(readable), true, `${reference} must be openable at ${readable}`);
      assert.match(
        prompt,
        new RegExp(`${escapeRegex(reference)} -> ${escapeRegex(readable)}`, "u"),
        `${reference} must be paired with its openable path`,
      );
      // Required Skills prints `- <id>: <path>` and the appendix prints `- <ref> -> <path>`. One port
      // means one path: the canonical file path must never appear beside the worker's copy.
      assert.equal(
        prompt.includes(path.join(root, reference)),
        false,
        `${reference} must not also be handed out under its canonical path`,
      );
      assert.equal(
        prompt.includes(`${reference} -> ${readable}`),
        true,
        `${reference} must be answered by the same path Required Skills uses`,
      );
    }
    // Required Skills names the skill's manifest, but a skill is consumed as its directory: the
    // scripts beside SKILL.md are part of it. A manifest-only copy made reviewers report the tools as
    // missing; the manifest must stay at the one path the read-set appendix also prints.
    assert.equal(existsSync(requiredSkill), true, `the skill manifest must exist at ${requiredSkill}`);
    const copiedSkillScript = path.join(path.dirname(requiredSkill), "scripts", "census.mjs");
    assert.equal(
      existsSync(copiedSkillScript),
      true,
      `a script beside SKILL.md must be copied with the skill: ${copiedSkillScript}`,
    );
    const canonicalSkillScript = path.join(root, skillScript);
    const original = readFileSync(canonicalSkillScript, "utf8");
    assert.equal(readFileSync(copiedSkillScript, "utf8"), original);
    writeFileSync(canonicalSkillScript, "updated source script\n");
    assert.equal(readFileSync(copiedSkillScript, "utf8"), original, "the worker keeps the sealed script bytes");
    assert.match(prompt, /Never copy one into this repository, never write through one/u);
    assert.match(prompt, /ha doc show --path <ledger path> --raw/u, "read-set locators name their opening command");
    // The isolated-test entry rides every coding dispatch whether or not anything names it —
    // task_936005e1 read the entry as absent and stopped without its targeted tests.
    const entryReadable = workerLedgerPath(root, prepared!.cwd, path.join(root, entry));
    assert.equal(existsSync(entryReadable), true, `the fixed entry must be openable at ${entryReadable}`);
    assert.match(
      prompt,
      new RegExp(`- ${escapeRegex(entry)} -> ${escapeRegex(entryReadable)}`, "u"),
      "the fixed entry must be paired with its openable path",
    );
    t.diagnostic(`worktree=${prepared!.cwd} prompt bytes=${String(prompt.length)}`);
  };

  function instance(): RuntimeInstanceSummary {
    return {
      schemaVersion: 2,
      instanceId: definition.instanceId,
      name: "Codex Private",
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
    };
  }

  /** A repository whose private ledger holds one standard, one skill and the isolated-test entry, exactly as production does. */
  function repositoryWithPrivateLedger(root: string): void {
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Worktree Private Test");
    git(root, "config", "user.email", "worktree-private@example.invalid");
    writeFileSync(path.join(root, "README.md"), "base\n");
    writeFileSync(path.join(root, ".gitignore"), "/harness/\n/.harness/\n/.worktrees/\n");
    git(root, "add", "README.md", ".gitignore");
    git(root, "commit", "-qm", "base");
    git(root, "branch", "origin/main");
    for (const relative of [standard, skill, skillScript, entry]) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), `# ${path.basename(relative)}\n`);
    }
    mkdirSync(path.join(root, "harness", "tasks", "task_private_worker-fixture"), { recursive: true });
    writeFileSync(path.join(root, "harness", "tasks", "task_private_worker-fixture", "task_plan.md"), "# Plan\n");
  }

  function git(cwd: string, ...args: readonly string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
  return { case0 };
}
