// harness-test-tier: integration
import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { waitForFixturePublication } from "./repo-settings.fixture.ts";
import {
  openGoldenBootstrappedRepoCell as openBootstrappedRepoCell,
  openGoldenBootstrappedRepoCell as openRepoCell,
} from "./fixtures/task-golden-cell.ts";
import { actor, initRepo, write } from "./doc-sync-slice-a.fixtures.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { realizedTaskPlan, realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { fixture, owner, taskId } from "./task-completion-review.fixture.ts";
import { installPresetPackage } from "@harness-anything/preset/internal/preset-resolver";
import { presetUserRoot } from "@harness-anything/preset/internal/preset-system";
import { transitionDocumentContract } from "@harness-anything/kernel";
import { execFileSync } from "node:child_process";
import { makeTaskEventReader } from "@harness-anything/storage";
import { actor as __s1_actor, initRepo as __s1_initRepo } from "./task-surface.fixtures.ts";
import { openDispatchStream } from "../src/daemon-host/dispatch-stream.ts";
import * as taskSurfaceCases from "./task-surface.cases.ts";

describe("task-create-pr-body.test.ts", () => {
  const PR_TEMPLATE = `# English

  ## Summary

  -

  ---

  # 中文

  ## 概要

  -

  ---

  ## PR Gate Checklist / PR 门禁清单

  - [ ] PR body uses two complete language blocks.
  `;

  test("task create ships no PR body slot even when the repository declares a PR template", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-create-pr-body-"));
    initRepo(rootDir);
    mkdirSync(path.join(rootDir, ".github"), { recursive: true });
    writeFileSync(path.join(rootDir, ".github", "pull_request_template.md"), PR_TEMPLATE);
    const cell = await openBootstrappedRepoCell({
      repoId: workspaceId("create-pr-body"),
      rootDir: canonicalRoot(rootDir),
      ownerId: "create-pr-body",
    });
    const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    try {
      const created = await cell.run({ kind: "task-create", taskId: "task-pr-body", title: "PR Body" }, binding);
      assert.equal(created.outcome, "applied");
      const packagePath = (created as typeof created & { packagePath: string }).packagePath,
        target = path.join(rootDir, "harness", packagePath);
      assert.equal(created.proof?.worktreeVisible, true);
      assert.equal(
        existsSync(path.join(target, "artifacts", "pr-body.md")),
        false,
        "create materializes no PR-body skeleton: the body convention belongs to the delivered repository",
      );
      const contract = JSON.parse(readFileSync(path.join(target, "task-contract.json"), "utf8")) as {
        readonly documents: readonly { readonly slot: string }[];
      };
      assert.equal(
        contract.documents.some(({ slot }) => slot.startsWith("task.pr-body")),
        false,
        "the task contract declares no PR body document slot",
      );
      assert.equal(
        contract.documents.some(({ slot }) => slot === "task.explainer"),
        true,
        "the compiler-owned explainer slot is untouched by the PR body removal",
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  describe("task-create-immediate-plan", () => {
    test("create then immediately replace and submit a plan five times", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-create-immediate-"));
      initRepo(rootDir);
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("create-immediate"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "create-immediate",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        for (let index = 0; index < 5; index += 1) {
          const taskId = `task-immediate-${index}`;
          const created = await cell.run({ kind: "task-create", taskId, title: "Immediate" }, binding);
          assert.equal(created.outcome, "applied");
          const packagePath = (created as typeof created & { packagePath: string }).packagePath;
          const target = path.join(rootDir, "harness", packagePath);
          const visible = existsSync(path.join(target, "task_plan.md"));
          assert.equal(visible, true, "create must materialize the plan before returning");
          assert.equal(created.proof?.worktreeVisible, true);
          assert.match(readFileSync(path.join(target, "task_plan.md"), "utf8"), /Immediate/u);
          write(rootDir, `${packagePath}/task_plan.md`, "# Replaced title\n\nEntirely authored replacement.\n");
          const submitted = await cell.run({ kind: "doc-submit", taskId }, binding);
          await cell.settlePendingMaterialization("verify immediate plan replacement");
          const scratches = readdirSync(target).filter((name) => name.includes(".conflict-"));
          console.log(JSON.stringify({ index, visible, outcome: submitted.outcome, scratches }));
          assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
          assert.deepEqual(scratches, []);
          const shown = await cell.run({ kind: "doc-show", path: `${packagePath}/task_plan.md` }, binding);
          assert.match(shown.evidence ?? "", /Entirely authored replacement/u);
          assert.equal(
            readFileSync(path.join(target, "task_plan.md"), "utf8"),
            "# Replaced title\n\nEntirely authored replacement.\n",
          );
        }
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("a replayed task-create receipt still names the task", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-create-replay-"));
      initRepo(rootDir);
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("create-replay"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "create-replay",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const action = { kind: "task-create", taskId: "task-replay", title: "Replay" } as const;
        const first = await cell.run(action, binding);
        assert.equal(first.outcome, "applied");
        // Re-sending the same action replays the accepted operation instead of appending again; the
        // replayed receipt must still tell the caller which task it minted.
        const replay = await cell.run(action, binding);
        assert.equal(replay.outcome, "applied");
        assert.equal((replay as typeof replay & { readonly taskId?: string }).taskId, "task-replay");
        assert.match(replay.summary ?? "", /task-replay/u);
        // A standalone replay says so in the same words the first receipt used.
        assert.match(replay.summary ?? "", /work: none \(standalone task\)/u);
        // A child create names its work by id and title on both the first and the replayed receipt.
        const parent = await cell.run(
          { kind: "task-create", taskId: "task-replay-work", title: "Replay work" },
          binding,
        );
        assert.equal(parent.outcome, "applied");
        const childAction = {
          kind: "task-create",
          taskId: "task-replay-child",
          title: "Replay child",
          parentTaskId: "task-replay-work",
        } as const;
        const child = await cell.run(childAction, binding);
        assert.equal(child.outcome, "applied");
        assert.match(child.summary ?? "", /work: task-replay-work Replay work/u);
        const childReplay = await cell.run(childAction, binding);
        assert.equal(childReplay.outcome, "applied");
        assert.match(childReplay.summary ?? "", /work: task-replay-work Replay work/u);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("create reports pending materialization when a concurrent edit prevents settlement", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-create-conflict-"));
      initRepo(rootDir);
      const logical = "tasks/task-concurrent-concurrent/task_plan.md";
      let inject = false;
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("create-concurrent"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "create-concurrent",
        killpoint: (point) => {
          if (inject && point === "after_git_ref_update") {
            inject = false;
            write(rootDir, logical, "# Concurrent draft\n");
          }
        },
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const preview = await cell.run(
          { kind: "task-create", taskId: "task-concurrent", title: "Concurrent", dryRun: true },
          binding,
        );
        assert.equal(preview.proof?.durable ?? false, false);
        assert.equal(existsSync(path.join(rootDir, "harness", logical)), false);
        inject = true;
        const created = await cell.run(
          { kind: "task-create", taskId: "task-concurrent", title: "Concurrent" },
          binding,
        );
        assert.equal(created.outcome, "pending");
        assert.equal(created.proof?.durable, true);
        assert.equal(created.proof?.worktreeVisible, false);
        assert.match(created.summary ?? "", /materialization is pending/u);
        assert.ok(created.summary?.includes(`ha receipt show ${created.opId} --wait worktree_visible`));
        // The receipt is the only place a caller learns which task was minted; the pending-materialization
        // summary must still name it.
        assert.match(created.summary ?? "", /task-concurrent/u);
        assert.equal(readFileSync(path.join(rootDir, "harness", logical), "utf8"), "# Concurrent draft\n");
        const receipt = await cell.run(
          { kind: "receipt-show", opId: created.opId, waitFor: ["worktree_visible"], timeoutMs: 0 },
          binding,
        );
        assert.equal(receipt.wait?.state, "timed_out");
        assert.equal(receipt.proof?.worktreeVisible, false);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });
  });

  describe("task-create-plan-file", () => {
    test("create with a plan file lands the authored plan in the same write and stays startable", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-create-plan-"));
      initRepo(rootDir);
      const plan = realizedTaskPlan("Plan authored at create");
      mkdirSync(path.join(rootDir, "plans"), { recursive: true });
      writeFileSync(path.join(rootDir, "plans", "authored.md"), plan);
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("create-plan"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "create-plan",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const created = await cell.run(
          { kind: "task-create", taskId: "task-create-plan", title: "Create Plan", planFile: "plans/authored.md" },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        assert.equal(created.proof?.durable, true);
        const packagePath = (created as typeof created & { packagePath: string }).packagePath;
        assert.equal(
          readFileSync(path.join(rootDir, "harness", packagePath, "task_plan.md"), "utf8"),
          plan,
          "the authored plan is materialized, not the scaffold",
        );
        assert.equal(
          (await cell.run({ kind: "task-start", taskId: "task-create-plan", executionId: "exec-create-plan" }, binding))
            .outcome,
          "applied",
          "readiness still judges against the scaffold contract, so the authored plan is startable",
        );
        const shown = await cell.run({ kind: "doc-show", path: `${packagePath}/task_plan.md` }, binding);
        assert.match(String(shown.evidence ?? ""), /Plan authored at create/u);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("create rejects a plan file missing a template section", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-create-plan-gap-"));
      initRepo(rootDir);
      const incomplete = realizedTaskPlan("Incomplete at create").replace(
        "## Verification\n\nRun the owning test file and require every assertion to pass.",
        "",
      );
      mkdirSync(path.join(rootDir, "plans"), { recursive: true });
      writeFileSync(path.join(rootDir, "plans", "incomplete.md"), incomplete);
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("create-plan-gap"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "create-plan-gap",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const created = await cell.run(
          { kind: "task-create", taskId: "task-plan-gap", title: "Plan Gap", planFile: "plans/incomplete.md" },
          binding,
        );
        assert.equal(created.outcome, "op_rejected", JSON.stringify(created));
        assert.equal(created.code, "plan_placeholder");
        assert.equal(created.diagnostic?.kind, "validation");
        assert.equal(created.diagnostic?.field, "planFile");
        assert.equal(created.diagnostic?.actual, "plans/incomplete.md");
        assert.match(String(created.diagnostic?.expectation), /Verification/u);
        assert.match(String(created.diagnostic?.expectation), /rerun ha task create/u);
        assert.doesNotMatch(String(created.diagnostic?.expectation), /ha doc sync/u);
        const missing = await cell.run({ kind: "task-show", taskId: "task-plan-gap" }, binding);
        assert.equal(missing.outcome, "op_rejected");
        const inline = await cell.run(
          { kind: "task-create", taskId: "task-plan-gap-inline", title: "Inline Gap", plan: incomplete },
          binding,
        );
        assert.equal(inline.code, "plan_placeholder");
        assert.equal(inline.diagnostic?.field, "plan");
        assert.match(String(inline.diagnostic?.expectation), /Edit the supplied plan body.*rerun ha task create/u);
        assert.doesNotMatch(String(inline.diagnostic?.expectation), /ha doc sync/u);
        const typo = realizedTaskPlan("Typo at create").replace(
          "## Verification\n\nRun the owning test file and require every assertion to pass.",
          "## Acceptance\n\nImplemented Acceptance.",
        );
        writeFileSync(path.join(rootDir, "plans", "typo.md"), typo);
        const typoCreated = await cell.run(
          { kind: "task-create", taskId: "task-plan-typo", title: "Plan Typo", planFile: "plans/typo.md" },
          binding,
        );
        assert.equal(typoCreated.outcome, "op_rejected", JSON.stringify(typoCreated));
        assert.equal(typoCreated.code, "plan_placeholder");
        assert.match(String(typoCreated.diagnostic?.expectation), /Verification/u);
        assert.match(String(typoCreated.diagnostic?.expectation), /Sections not in the template: Acceptance/u);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("a task-bound commander creates a planned child with its authored plan and no lease", async () => {
      const f = await fixture(false, true, false, false, false, { autoSubmit: false });
      try {
        await f.install();
        const commander = await f.cell().spawnRuntime(
          {
            agentId: "closeout-reviewer",
            role: "worker",
            taskId,
            cwd: { scope: "repo-root" },
            prompt: "Create and plan a child task.",
            dispatchKey: "task-create-plan-commander",
          },
          owner,
        );
        assert.equal(commander.outcome, "applied", JSON.stringify(commander));
        const commanderExecutor = {
          kind: "agent" as const,
          id: `runtime-session:${String(commander.runtimeSessionId)}`,
        };
        const plan = realizedTaskPlan("Commander-authored child plan");
        mkdirSync(path.join(f.root, "plans"), { recursive: true });
        writeFileSync(path.join(f.root, "plans", "commander-child.md"), plan);

        const created = await f.runPrincipal({
          kind: "task-create",
          taskId: "task-commander-child-plan",
          title: "Commander child plan",
          parentTaskId: taskId,
          planFile: "plans/commander-child.md",
          executor: commanderExecutor,
        });
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        assert.equal(created.status, "accepted_durable", JSON.stringify(created));
        const packagePath = String((created as Record<string, unknown>).packagePath);
        assert.equal(readFileSync(path.join(f.root, "harness", packagePath, "task_plan.md"), "utf8"), plan);

        const shown = await f.runPrincipal({ kind: "task-show", taskId: "task-commander-child-plan" });
        const snapshot = JSON.parse(String(shown.evidence)) as {
          task: { status: string };
          lease: unknown;
        };
        assert.equal(snapshot.task.status, "planned");
        assert.equal(snapshot.lease, null);
      } finally {
        await f.close();
      }
    });
  });

  describe("task-create-preset-hint", () => {
    function writePresetPackage(sourceRoot: string, id: string, extra: Readonly<Record<string, unknown>> = {}): string {
      const packageRoot = path.join(sourceRoot, id);
      mkdirSync(packageRoot, { recursive: true });
      writeFileSync(
        path.join(packageRoot, "preset.json"),
        JSON.stringify({
          schema: "preset-manifest/v3",
          id,
          title: id,
          vertical: "software/coding",
          version: "3.0.0",
          kind: "template-content",
          outputShape: "repository-diff",
          kernelVersionRange: { min: "1.0.0" },
          capabilityImports: [],
          profiles: [{ id: "baseline", title: "Baseline", completionGates: [], templateSelections: [] }],
          defaultProfile: "baseline",
          ...extra,
        }),
      );
      writeFileSync(
        path.join(packageRoot, "PRESET.md"),
        `---\nschema: preset-document/v1\ndescription: ${id}\nwhenToUse: Test fixture.\n---\n# ${id}\n`,
      );
      return packageRoot;
    }

    // Two decodable presets that cannot resolve: one imports an absent required provider itself, the
    // other inherits that requirement through `extends`. `ha preset list` must downgrade both, so the
    // missing-preset hint must not offer either as a choice.
    function installUnavailablePresets(rootDir: string): readonly string[] {
      const sourceRoot = mkdtempSync(path.join(tmpdir(), "ha-create-preset-source-")),
        absentProvider = [{ id: "provider:absent/v1", kind: "checker", version: "1", required: true }],
        ids = ["needs-provider", "inherits-needed-provider"];
      try {
        installPresetPackage({
          source: writePresetPackage(sourceRoot, "needs-provider", { capabilityImports: absentProvider }),
          userRoot: presetUserRoot(rootDir),
        });
        installPresetPackage({
          source: writePresetPackage(sourceRoot, "inherits-needed-provider", { extends: "needs-provider" }),
          userRoot: presetUserRoot(rootDir),
        });
        return ids;
      } finally {
        removeTempRepository(sourceRoot);
      }
    }

    test("a mistyped task-create preset names every selectable preset from the same catalog", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-create-preset-hint-"));
      initRepo(rootDir);
      const unavailable = installUnavailablePresets(rootDir);
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("create-preset-hint"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "create-preset-hint",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const entries = JSON.parse(String((await cell.run({ kind: "preset-list" }, binding)).evidence)) as readonly {
          readonly id: string;
          readonly validity: string;
        }[];
        for (const id of unavailable) assert.equal(entries.find((row) => row.id === id)?.validity, "unavailable", id);
        const listed = entries.filter(({ validity }) => validity === "valid").map(({ id }) => id);
        assert.ok(listed.includes("standard-task"), JSON.stringify(listed));

        const rejected = await cell.run(
          { kind: "task-create", taskId: "task-hint", title: "Mistyped preset", presetId: "standard-taks" },
          binding,
        );
        assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
        assert.equal(rejected.code, "preset_not_found");
        const explanation = String(rejected.rejectionExplanation);
        assert.match(explanation, /Preset standard-taks is unavailable in software\/coding\./u);
        assert.ok(
          explanation.includes(`Available presets: ${listed.join(", ")}.`),
          `hint must list the catalog's selectable presets: ${explanation}`,
        );
        for (const id of unavailable) assert.doesNotMatch(explanation, new RegExp(id, "u"), explanation);

        // The same preset id under a different vertical stays a missing-vertical rejection, not a
        // "here are the presets" suggestion: the list is scoped to the requested vertical.
        const wrongVertical = await cell.run(
          { kind: "task-create", taskId: "task-hint", title: "Mistyped vertical", verticalId: "ops/other" },
          binding,
        );
        assert.equal(wrongVertical.outcome, "op_rejected", JSON.stringify(wrongVertical));
        assert.equal(wrongVertical.code, "missing_vertical");
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });
  });

  describe("task-start-plan-readiness", () => {
    test("task start reports every incomplete plan section in one diagnostic and names a heading outside the template", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-start-plan-readiness-")),
        template = readFileSync(
          new URL("../../preset/assets/software-coding/templates/task.plan.v2/en-US.md", import.meta.url),
          "utf8",
        ),
        contract = transitionDocumentContract(template),
        scaffoldSentence = (heading: string) => {
          const entry = Object.entries(contract.scaffoldBySection).find(([section]) => section === heading);
          assert.ok(entry, `template scaffold for ${heading}`);
          return entry[1][0];
        },
        mixed = realizedTaskPlan("Mixed readiness plan")
          // Missing headings entirely: the section never appears in the document.
          .replace(/\n## Goal\n\n[^\n]+/u, "")
          .replace(/\n## Deliverable Contract\n\n[^\n]+/u, "")
          .replace(/\n## Evidence Protocol\n\n[^\n]+/u, "")
          // Placeholder text left verbatim from the scaffold in present sections.
          .replace(
            "Exercise the fixture's task lifecycle through canonical repository commands.",
            scaffoldSentence("Brief"),
          )
          .replace(
            "Read the fixture assertions that define the expected lifecycle behavior.",
            scaffoldSentence("Required Reading"),
          );
      initRepo(rootDir);
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("start-plan-readiness"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "start-plan-readiness",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const created = await cell.run(
          { kind: "task-create", taskId: "task-start-plan-readiness", title: "Start plan readiness" },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const packagePath = String((created as { readonly packagePath?: unknown }).packagePath),
          planPath = `${packagePath}/task_plan.md`;
        writeFileSync(path.join(rootDir, "harness", planPath), mixed);
        const rejected = await cell.run(
          { kind: "task-start", taskId: "task-start-plan-readiness", executionId: "execution-plan-readiness" },
          binding,
        );
        assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
        assert.equal(rejected.code, "plan_placeholder");
        assert.equal(rejected.diagnostic?.kind, "missing-sections");
        assert.deepEqual(rejected.diagnostic?.missingSections, [
          { section: "Brief", reason: "scaffold", retainedScaffold: scaffoldSentence("Brief").slice(0, 60) },
          { section: "Goal", reason: "empty" },
          {
            section: "Required Reading",
            reason: "scaffold",
            retainedScaffold: scaffoldSentence("Required Reading").slice(0, 60),
          },
          { section: "Deliverable Contract", reason: "empty" },
          { section: "Evidence Protocol", reason: "empty" },
        ]);

        const typo = realizedTaskPlan("Typo readiness plan").replace(
          "## Verification\n\nRun the owning test file and require every assertion to pass.",
          "## Acceptance\n\nImplemented Acceptance.",
        );
        writeFileSync(path.join(rootDir, "harness", planPath), typo);
        const typoRejected = await cell.run(
          {
            kind: "task-start",
            taskId: "task-start-plan-readiness",
            executionId: "execution-plan-readiness-typo",
          },
          binding,
        );
        assert.equal(typoRejected.outcome, "op_rejected", JSON.stringify(typoRejected));
        assert.equal(typoRejected.code, "plan_placeholder");
        assert.equal(typoRejected.diagnostic?.kind, "missing-sections");
        assert.deepEqual(typoRejected.diagnostic?.missingSections, [{ section: "Verification", reason: "empty" }]);
        assert.deepEqual(typoRejected.diagnostic?.unexpectedSections, ["Acceptance"]);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("a start that judged the canonical plan names the unsynced local body and its doc sync command, and following that command reaches start", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-start-plan-unsynced-")),
        taskId = "task-start-unsynced";
      initRepo(rootDir);
      const cell = await openBootstrappedRepoCell({
        repoId: workspaceId("start-plan-unsynced"),
        rootDir: canonicalRoot(rootDir),
        ownerId: "start-plan-unsynced",
      });
      const binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const created = await cell.run({ kind: "task-create", taskId, title: "Unsynced plan" }, binding);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const packagePath = String((created as { readonly packagePath?: unknown }).packagePath),
          planPath = `${packagePath}/task_plan.md`;
        // The local plan is complete; the canonical projection still holds the create-time scaffold.
        writeFileSync(path.join(rootDir, "harness", planPath), realizedTaskPlan("Unsynced but complete plan"));

        const rejected = await cell.run({ kind: "task-start", taskId, executionId: "execution-unsynced" }, binding);
        assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
        assert.equal(rejected.code, "plan_placeholder");
        assert.equal(rejected.diagnostic?.kind, "missing-sections");
        assert.equal(rejected.diagnostic?.diskDiffers, true);
        assert.deepEqual(
          rejected.diagnostic?.missingSections,
          [],
          "the on-disk body is complete, so the empty section list alone used to hide the real cause",
        );
        const explanation = String(rejected.rejectionExplanation);
        assert.match(explanation, /judged the canonical projection document at workspace revision \d+/u);
        assert.match(explanation, new RegExp(`on-disk .*${planPath} differs and has not been submitted`, "u"));
        assert.match(explanation, new RegExp(`ha doc sync --submit --task ${taskId}, then retry this command`, "u"));
        console.log(
          `PLAN_READINESS_BEFORE ${JSON.stringify({
            code: rejected.code,
            diagnostic: rejected.diagnostic,
            rejectionExplanation: explanation,
          })}`,
        );

        // Only the command the receipt names: no delete/recreate, no --plan-file.
        const synced = await cell.run({ kind: "doc-submit", taskId }, binding);
        assert.equal(synced.outcome, "applied", JSON.stringify(synced));
        const started = await cell.run({ kind: "task-start", taskId, executionId: "execution-unsynced" }, binding);
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        console.log(
          `PLAN_READINESS_AFTER ${JSON.stringify({
            docSync: { outcome: synced.outcome, code: synced.code ?? null },
            start: { outcome: started.outcome, code: started.code ?? null },
          })}`,
        );
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("a fix task without an authored Recurrence Gate is refused at create and admitted once filled", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-fix-recurrence-gate-")),
        template = readFileSync(
          new URL("../../preset/assets/software-coding/templates/task.plan.v2/en-US.md", import.meta.url),
          "utf8",
        ),
        gateScaffold = transitionDocumentContract(template).scaffoldBySection["Recurrence Gate"]?.[0];
      assert.ok(gateScaffold);
      initRepo(rootDir);
      const cell = await openBootstrappedRepoCell({
          repoId: workspaceId("fix-recurrence-gate"),
          rootDir: canonicalRoot(rootDir),
          ownerId: "fix-recurrence-gate",
        }),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
        create = (taskId: string, workKind: "fix" | "feat", plan: string) =>
          cell.run({ kind: "task-create", taskId, title: taskId, workKind, plan }, binding);
      try {
        const missing = await create("task-fix-gate-missing", "fix", realizedTaskPlan("Fix gate missing"));
        assert.equal(missing.outcome, "op_rejected");
        assert.equal(missing.code, "plan_placeholder");
        assert.match(JSON.stringify((missing as { readonly diagnostic?: unknown }).diagnostic), /Recurrence Gate/u);

        const scaffolded = await create(
          "task-fix-gate-scaffold",
          "fix",
          realizedTaskPlan("Fix gate scaffold", `## Recurrence Gate\n\n${gateScaffold}`),
        );
        assert.equal(scaffolded.outcome, "op_rejected");
        assert.equal(scaffolded.code, "plan_placeholder");
        assert.match(JSON.stringify((scaffolded as { readonly diagnostic?: unknown }).diagnostic), /Recurrence Gate/u);

        const feat = await create("task-feat-gate-optional", "feat", realizedTaskPlan("Feat gate optional"));
        assert.equal(feat.outcome, "applied", JSON.stringify(feat));
        assert.equal(
          (
            await cell.run(
              { kind: "task-start", taskId: "task-feat-gate-optional", executionId: "execution-feat" },
              binding,
            )
          ).outcome,
          "applied",
          "a non-fix plan stays admissible without the gate",
        );

        const filled = await create(
          "task-fix-gate-filled",
          "fix",
          realizedTaskPlan(
            "Fix gate filled",
            "## Recurrence Gate\n\nCriterion: a fix plan can omit its gate.\nGate: task-plan readiness.\nPositive control: a plan without this section is refused.",
          ),
        );
        assert.equal(filled.outcome, "applied", JSON.stringify(filled));
        assert.equal(
          (
            await cell.run(
              { kind: "task-start", taskId: "task-fix-gate-filled", executionId: "execution-fix" },
              binding,
            )
          ).outcome,
          "applied",
          "an authored gate admits the fix task",
        );

        // --risk-tier low would normally auto-select the lightweight three-section plan, which has no
        // Recurrence Gate. A fix must stay on the gated baseline template, so the same gateless plan
        // that a feat may submit is refused for a low-risk fix.
        const lowRiskFix = await cell.run(
          {
            kind: "task-create",
            taskId: "task-fix-low-risk-missing",
            title: "Low-risk fix missing gate",
            workKind: "fix",
            riskTier: "low",
            plan: realizedTaskPlan("Low-risk fix missing gate"),
          },
          binding,
        );
        assert.equal(lowRiskFix.outcome, "op_rejected");
        assert.equal(lowRiskFix.code, "plan_placeholder");
        assert.match(JSON.stringify((lowRiskFix as { readonly diagnostic?: unknown }).diagnostic), /Recurrence Gate/u);

        const lowRiskFeat = await cell.run(
          {
            kind: "task-create",
            taskId: "task-feat-low-risk-optional",
            title: "Low-risk feat optional gate",
            workKind: "feat",
            riskTier: "low",
            plan: realizedTaskPlan("Low-risk feat optional gate"),
          },
          binding,
        );
        assert.equal(lowRiskFeat.outcome, "applied", JSON.stringify(lowRiskFeat));
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("task start keeps a conditional template heading out of the outside-template diagnostic", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-start-conditional-heading-"));
      initRepo(rootDir);
      const cell = await openBootstrappedRepoCell({
          repoId: workspaceId("start-conditional-heading"),
          rootDir: canonicalRoot(rootDir),
          ownerId: "start-conditional-heading",
        }),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const created = await cell.run(
          {
            kind: "task-create",
            taskId: "task-feat-gate-known",
            title: "Feat gate known",
            workKind: "feat",
          },
          binding,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const packagePath = String((created as { readonly packagePath?: unknown }).packagePath),
          planPath = `${packagePath}/task_plan.md`;
        // The frozen descriptor carries the full template heading set, so a valid fix-only section is
        // not called outside the template while a different required section is missing.
        writeFileSync(
          path.join(rootDir, "harness", planPath),
          `${realizedTaskPlan("Feat gate known")
            .replace(/\n## Goal\n\n[^\n]+/u, "")
            .trimEnd()}\n\n## Recurrence Gate\n\nCriterion: fix tasks only.\n`,
        );
        const rejected = await cell.run(
          {
            kind: "task-start",
            taskId: "task-feat-gate-known",
            executionId: "execution-feat-gate-known",
          },
          binding,
        );
        assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
        assert.equal(rejected.code, "plan_placeholder");
        assert.equal(rejected.diagnostic?.kind, "missing-sections");
        assert.deepEqual(rejected.diagnostic?.missingSections, [{ section: "Goal", reason: "empty" }]);
        assert.deepEqual(rejected.diagnostic?.unexpectedSections ?? [], []);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });
  });

  describe("task-start-held-lease-preconditions", () => {
    const holder = withPolicyGroup(
      {
        actor: { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: "ceo-session:one" } },
        source: "local" as const,
      },
      "admin",
    );

    // #4376: a same-holder start used to answer `no_changes` before it read the caller's
    // expectedVersion and executionId, so a wrong precondition looked like a successful rejoin.
    test("a held-lease task start checks the caller's revision and execution before reporting no_changes", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-start-held-preconditions-")),
        repoId = "start-held-preconditions",
        taskId = "task-start-held-preconditions",
        executionId = "execution-start-held-preconditions";
      let cell: Awaited<ReturnType<typeof openBootstrappedRepoCell>> | undefined;
      try {
        cloneGoldenGitRepo(rootDir, { variant: "basic" });
        cell = await openBootstrappedRepoCell({
          repoId: workspaceId(repoId),
          rootDir: canonicalRoot(rootDir),
          ownerId: repoId,
        });
        const created = await cell.run({ kind: "task-create", taskId, title: "Held lease preconditions" }, holder);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, holder);
        await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
          cell!.run({ kind: "doc-submit", paths: [planPath] }, holder),
        );
        const started = await cell.run({ kind: "task-start", taskId, executionId }, holder);
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        await waitForFixturePublication(cell, started.opId, holder);
        const revision = Number(started.revision),
          staleRevision = revision - 1;

        const wrongExecution = await cell.run(
          { kind: "task-start", taskId, executionId: "execution-someone-else", expectedVersion: revision },
          holder,
        );
        assert.notEqual(wrongExecution.outcome, "no_changes", JSON.stringify(wrongExecution));
        assert.equal(wrongExecution.code, "invalid_transition", JSON.stringify(wrongExecution));
        assert.match(
          String(wrongExecution.rejectionExplanation ?? JSON.stringify(wrongExecution)),
          new RegExp(executionId, "u"),
        );

        const staleVersion = await cell.run(
          { kind: "task-start", taskId, executionId, expectedVersion: staleRevision },
          holder,
        );
        assert.notEqual(staleVersion.outcome, "no_changes", JSON.stringify(staleVersion));
        assert.match(
          JSON.stringify(staleVersion.nextActions ?? []),
          new RegExp(`--expected-version ${String(revision)}`, "u"),
          JSON.stringify(staleVersion),
        );

        const matching = await cell.run({ kind: "task-start", taskId, executionId, expectedVersion: revision }, holder);
        assert.equal(matching.outcome, "no_changes", JSON.stringify(matching));
        assert.equal(matching.executionId, executionId);
        const unconstrained = await cell.run({ kind: "task-start", taskId }, holder);
        assert.equal(unconstrained.outcome, "no_changes", JSON.stringify(unconstrained));
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  });

  describe("task-write-id-prefix", () => {
    function binding(executorId: string) {
      return withPolicyGroup(
        {
          actor: { principal: { personId: "person-owner" }, executor: { kind: "agent" as const, id: executorId } },
          source: "local" as const,
        },
        "admin",
      );
    }

    function workspace(name: string): string {
      const rootDir = mkdtempSync(path.join(tmpdir(), `ha-write-prefix-${name}-`));
      cloneGoldenGitRepo(rootDir, { variant: "basic" });
      writeFileSync(path.join(rootDir, "README.md"), "# Fixture delivery\n");
      git(rootDir, "add", "README.md");
      git(rootDir, "commit", "--quiet", "-m", "fixture delivery");
      return rootDir;
    }

    function git(rootDir: string, ...args: readonly string[]): string {
      return execFileSync("git", args, { cwd: rootDir, encoding: "utf8", windowsHide: true }).trim();
    }

    test("task write commands resolve short-id prefixes like task show, never projection_unknown", async () => {
      const rootDir = workspace("complete"),
        owner = binding("prefix-owner");
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        cell = await openRepoCell({
          repoId: workspaceId("write-prefix-complete"),
          rootDir: canonicalRoot(rootDir),
          ownerId: "write-prefix-complete",
        });
        const created = await cell.run(
          { kind: "task-create", taskId: "task-prefix-resolve-target", title: "Prefix resolution" },
          owner,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, owner);
        // A unique prefix must reach the same lifecycle judgment the full id gets: the blocker names
        // the resolved task's real next step, never a canonical-projection rebuild complaint.
        const prefixed = (await cell.run({ kind: "task-complete", taskId: "task-prefix-resolve" }, owner)) as Record<
          string,
          unknown
        >;
        assert.equal(prefixed.code, "plan_placeholder", JSON.stringify(prefixed));
        assert.match(
          ((prefixed.next as readonly { command: string }[]) ?? [])[0]?.command ?? "",
          /ha task complete task-prefix-resolve-target/u,
          JSON.stringify(prefixed),
        );

        const firstShared = await cell.run(
          { kind: "task-create", taskId: "task-prefix-shared-one", title: "Shared prefix one" },
          owner,
        );
        const secondShared = await cell.run(
          { kind: "task-create", taskId: "task-prefix-shared-two", title: "Shared prefix two" },
          owner,
        );
        assert.equal(firstShared.outcome, "applied", JSON.stringify(firstShared));
        assert.equal(secondShared.outcome, "applied", JSON.stringify(secondShared));
        await waitForFixturePublication(cell, secondShared.opId, owner);
        const ambiguous = (await cell.run({ kind: "task-complete", taskId: "task-prefix-shared" }, owner)) as Record<
          string,
          unknown
        >;
        assert.equal(ambiguous.code, "task_ambiguous_id", JSON.stringify(ambiguous));
        assert.match(
          String(ambiguous.rejectionExplanation ?? ""),
          /task-prefix-shared-one.*task-prefix-shared-two/su,
          JSON.stringify(ambiguous),
        );

        const missing = (await cell.run({ kind: "task-complete", taskId: "task-absent-unknown" }, owner)) as Record<
          string,
          unknown
        >;
        assert.equal(missing.code, "entity_not_found", JSON.stringify(missing));
        assert.match(String(missing.rejectionExplanation ?? ""), /task-absent-unknown/u, JSON.stringify(missing));
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });

    test("sibling lifecycle writes resolve the same short-id prefixes", async () => {
      const rootDir = workspace("sibling"),
        owner = binding("prefix-owner");
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        cell = await openRepoCell({
          repoId: workspaceId("write-prefix-sibling"),
          rootDir: canonicalRoot(rootDir),
          ownerId: "write-prefix-sibling",
        });
        const created = await cell.run(
          { kind: "task-create", taskId: "task-prefix-sibling-target", title: "Sibling prefix" },
          owner,
        );
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, owner);
        const transition = await cell.run(
          { kind: "task-transition", taskId: "task-prefix-sibling", status: "blocked", reason: "prefix resolves" },
          owner,
        );
        assert.equal(transition.outcome, "applied", JSON.stringify(transition));
        // The prefixed write hit the resolved task: completing it now reports the blocked status of
        // task-prefix-sibling-target, naming the full id in its next step.
        const blocked = (await cell.run({ kind: "task-complete", taskId: "task-prefix-sibling" }, owner)) as Record<
          string,
          unknown
        >;
        assert.equal(blocked.code, "task_blocked", JSON.stringify(blocked));
        assert.match(
          ((blocked.next as readonly { action: string }[]) ?? [])[0]?.action ?? "",
          /ha task show task-prefix-sibling-target/u,
          JSON.stringify(blocked),
        );
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  });
});

describe("task-surface.integration.test.ts (shell)", () => {
  const actor = __s1_actor;
  const initRepo = __s1_initRepo;

  describe("task-surface.integration.test.ts", () => {
    before(taskSurfaceCases.hook_before_1);
    after(taskSurfaceCases.hook_after_2);
    test(
      "work owner appends without a lease while outsider and ordinary task require one, including cold replay",
      taskSurfaceCases.case_01,
    );
    test("task create rejects ids that cannot form task entity references", taskSurfaceCases.case_02);
    test(
      "task create publishes complete metadata and first-class relations survive cold rebuild",
      taskSurfaceCases.case_03,
    );
    test(
      "task lifecycle mutations publish L1 events, exact documents, and replayable dispositions",
      taskSurfaceCases.case_04,
    );
    test(
      "a lifecycle rejection bound to a declared criterion reports the guard's own reason",
      taskSurfaceCases.case_05,
    );
    test(
      "cancellation and reinstatement are audited and terminal tasks require supersede instead of reopen",
      taskSurfaceCases.case_06,
    );
    test("aggregate-authored status events rebuild to the exact hot snapshot", taskSurfaceCases.case_07);
    test("batch archive preflights every selected task before publishing any event", taskSurfaceCases.case_08);
    test("contract migration keeps incomplete legacy L1 tasks in the manual queue", taskSurfaceCases.case_09);
    test("task move refuses cyclic parents and the receipt names the landed work", taskSurfaceCases.case_10);
    test("task move re-hangs a leased task while every other amendment stays fenced", taskSurfaceCases.case_11);
    test(
      "task amend refuses to retitle a plan with unsynced local edits, then retitles once synced",
      taskSurfaceCases.case_12,
    );
    describe("task-supersede-atomic", () => {
      test("supersede with a new task accepts both events atomically and retries after rollback", async () => {
        const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-supersede-atomic-")),
          repoId = workspaceId("task-supersede-atomic"),
          binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          action = {
            kind: "task-supersede",
            oldTaskId: "task_atomic_old",
            title: "Atomic replacement",
            slug: "atomic-replacement",
            reason: "Replace the original scope atomically",
          } as const;
        let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined,
          failBeforeOutcome = false;
        try {
          initRepo(rootDir);
          cell = await openRepoCell({
            repoId,
            rootDir: canonicalRoot(rootDir),
            ownerId: "task-supersede-atomic-first",
            now: () => "2026-09-06T00:00:00.000Z",
            killpoint: (point) => {
              if (failBeforeOutcome && point === "after_event_write") {
                failBeforeOutcome = false;
                throw new Error("crash before command outcome");
              }
            },
          });
          const created = await cell.run(
            { kind: "task-create", taskId: "task_atomic_old", title: "Original task" },
            binding,
          );
          assert.equal(created.status, "accepted_durable", JSON.stringify(created));
          const before = makeTaskEventReader({ repoId, rootDir }).read().revision;

          failBeforeOutcome = true;
          const rolledBack = await cell.run(action, binding);
          assert.equal(rolledBack.outcome, "op_rejected", JSON.stringify(rolledBack));
          assert.equal(rolledBack.acceptance, null);
          const afterFailure = makeTaskEventReader({ repoId, rootDir });
          assert.equal(afterFailure.read().revision, before);
          assert.equal(afterFailure.readCommandOutcome(rolledBack.opId), null);
          await afterFailure.drain();
          assert.equal(cell.status().state, "unavailable");
          assert.equal(cell.status().projectionReadable, true);
          const listed = JSON.parse(String((await cell.run({ kind: "task-list" }, binding)).evidence)) as {
            readonly rows: readonly { readonly taskId: string }[];
          };
          assert.deepEqual(
            listed.rows.map(({ taskId }) => taskId),
            ["task_atomic_old"],
          );
          const oldAfterFailure = JSON.parse(
            String((await cell.run({ kind: "task-show", taskId: "task_atomic_old" }, binding)).evidence),
          ) as { readonly task: { readonly packageDisposition?: string; readonly supersededBy?: string | null } };
          assert.equal(oldAfterFailure.task.packageDisposition ?? "active", "active");
          assert.equal(oldAfterFailure.task.supersededBy ?? null, null);

          await cell.close();
          cell = await openRepoCell({
            repoId,
            rootDir: canonicalRoot(rootDir),
            ownerId: "task-supersede-atomic-retry",
            now: () => "2026-09-06T00:00:00.000Z",
          });
          const accepted = await cell.run(action, binding);
          assert.equal(accepted.status, "accepted_durable", JSON.stringify(accepted));
          assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
          assert.equal(accepted.acceptance?.revisionFrom, before + 1);
          assert.equal(accepted.acceptance?.revisionTo, before + 2);
          assert.equal(accepted.acceptance?.memberOpIds.length, 2);
          assert.equal(accepted.acceptance?.memberOpIds.at(-1), accepted.opId);
          assert.equal(typeof accepted.replacementTaskId, "string");

          const reader = makeTaskEventReader({ repoId, rootDir }),
            members = accepted.acceptance?.memberOpIds.map((opId) => reader.readEvent(opId));
          assert.deepEqual(
            members?.map((event) => event?.type),
            ["task_bootstrapped", "task_superseded"],
          );
          assert.equal(reader.read().revision, before + 2);
          assert.deepEqual(reader.readCommandOutcome(accepted.opId)?.memberOpIds, accepted.acceptance?.memberOpIds);
          await reader.drain();

          const oldAfterRetry = JSON.parse(
            String((await cell.run({ kind: "task-show", taskId: "task_atomic_old" }, binding)).evidence),
          ) as {
            readonly task: {
              readonly status: string;
              readonly packageDisposition: string;
              readonly supersededBy: string | null;
            };
          };
          assert.equal(oldAfterRetry.task.status, "cancelled");
          assert.equal(oldAfterRetry.task.packageDisposition, "archived");
          assert.equal(oldAfterRetry.task.supersededBy, accepted.replacementTaskId);
          const replacement = await cell.run(
            { kind: "task-show", taskId: String(accepted.replacementTaskId) },
            binding,
          );
          assert.equal(replacement.outcome, "applied", JSON.stringify(replacement));
          const replay = await cell.run(action, binding);
          assert.equal(replay.status, "accepted_durable", JSON.stringify(replay));
          assert.equal(replay.opId, accepted.opId);
          assert.equal(replay.replacementTaskId, accepted.replacementTaskId);
          assert.deepEqual(replay.acceptance, accepted.acceptance);
          const afterReplay = makeTaskEventReader({ repoId, rootDir });
          assert.equal(afterReplay.read().revision, before + 2);
          await afterReplay.drain();
        } finally {
          await cell?.close();
          removeTempRepository(rootDir);
        }
      });

      test("supersede derives replacement profiles from risk tiers", async (context) => {
        for (const scenario of [
          {
            name: "automatically selected low-risk lightweight profile",
            taskId: "task_supersede_low",
            riskTier: "low",
            sourceProfileId: undefined,
            expectedProfileId: "lightweight",
            createMode: undefined,
          },
          {
            name: "normal-risk imported task with a lightweight profile",
            taskId: "task_supersede_medium_imported",
            riskTier: "medium",
            sourceProfileId: "lightweight",
            expectedProfileId: "baseline",
            createMode: "import",
          },
        ] as const)
          await context.test(scenario.name, async () => {
            const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-supersede-profile-")),
              repoId = workspaceId("task-supersede-profile"),
              binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
            let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
            try {
              initRepo(rootDir);
              cell = await openRepoCell({
                repoId,
                rootDir: canonicalRoot(rootDir),
                ownerId: scenario.taskId,
              });

              const created = await cell.run(
                {
                  kind: "task-create",
                  taskId: scenario.taskId,
                  title: `Original ${scenario.riskTier} task`,
                  workKind: "chore",
                  riskTier: scenario.riskTier,
                  ...(scenario.sourceProfileId === undefined ? {} : { profileId: scenario.sourceProfileId }),
                  ...(scenario.createMode === undefined ? {} : { createMode: scenario.createMode }),
                },
                binding,
              );
              assert.equal(created.outcome, "applied", JSON.stringify(created));
              const before = makeTaskEventReader({ repoId, rootDir }),
                original = before
                  .read()
                  .events.find(
                    (event) => event.schema === "task-bootstrap-event/v1" && event.taskId === scenario.taskId,
                  );
              assert.ok(original?.schema === "task-bootstrap-event/v1");
              assert.equal(original.payload.task.metadata.riskTier, scenario.riskTier);
              assert.equal(
                original.payload.task.metadata.profileId,
                scenario.sourceProfileId ?? scenario.expectedProfileId,
              );
              await before.drain();

              const superseded = await cell.run(
                {
                  kind: "task-supersede",
                  oldTaskId: scenario.taskId,
                  title: `Replacement ${scenario.riskTier} task`,
                  reason: "Derive the profile from the declared risk tier",
                },
                binding,
              );
              assert.equal(superseded.outcome, "applied", JSON.stringify(superseded));
              assert.equal(typeof superseded.replacementTaskId, "string");

              const after = makeTaskEventReader({ repoId, rootDir }),
                replacement = after
                  .read()
                  .events.find(
                    (event) =>
                      event.schema === "task-bootstrap-event/v1" && event.taskId === superseded.replacementTaskId,
                  );
              assert.ok(replacement?.schema === "task-bootstrap-event/v1");
              assert.equal(replacement.payload.task.metadata.riskTier, scenario.riskTier);
              assert.equal(replacement.payload.task.metadata.profileId, scenario.expectedProfileId);
              assert.equal(replacement.payload.task.metadata.riskTierFlowVersion, 1);
              await after.drain();
            } finally {
              await cell?.close();
              removeTempRepository(rootDir);
            }
          });
      });

      test("supersede lands an active task in cancelled and points the receipt at the replacement", async () => {
        const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-supersede-active-")),
          repoId = workspaceId("task-supersede-active"),
          binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          oldTaskId = "task_active_old",
          replacementTaskId = "task_active_replacement";
        let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
        try {
          initRepo(rootDir);
          cell = await openRepoCell({
            repoId,
            rootDir: canonicalRoot(rootDir),
            ownerId: "task-supersede-active",
            now: () => "2026-09-07T00:00:00.000Z",
          });
          assert.equal(
            (await cell.run({ kind: "task-create", taskId: oldTaskId, title: "Active original" }, binding)).outcome,
            "applied",
          );
          assert.equal(
            (
              await cell.run(
                { kind: "task-transition", taskId: oldTaskId, status: "blocked", reason: "Park before starting" },
                binding,
              )
            ).outcome,
            "applied",
          );
          assert.equal(
            (
              await cell.run(
                { kind: "task-transition", taskId: oldTaskId, status: "active", reason: "Start the work" },
                binding,
              )
            ).outcome,
            "applied",
          );
          assert.equal(
            (await cell.run({ kind: "task-create", taskId: replacementTaskId, title: "Replacement" }, binding)).outcome,
            "applied",
          );
          const accepted = await cell.run(
            {
              kind: "task-supersede",
              oldTaskId,
              byTaskId: replacementTaskId,
              confirm: oldTaskId,
              reason: "Replacement carries the future work",
            },
            binding,
          );
          assert.equal(accepted.outcome, "applied", JSON.stringify(accepted));
          assert.equal(accepted.status, "accepted_durable", JSON.stringify(accepted));

          const shown = JSON.parse(
            String((await cell.run({ kind: "task-show", taskId: oldTaskId }, binding)).evidence),
          ) as {
            readonly task: {
              readonly status: string;
              readonly packageDisposition: string;
              readonly supersededBy: string | null;
            };
          };
          assert.equal(shown.task.status, "cancelled");
          assert.equal(shown.task.packageDisposition, "archived");
          assert.equal(shown.task.supersededBy, replacementTaskId);

          const reader = makeTaskEventReader({ repoId, rootDir }),
            event = reader.readEvent(accepted.opId);
          assert.equal(event?.type, "task_superseded");
          assert.equal(event?.schema, "task-event/v1");
          const recordedTask =
            event?.schema === "task-event/v1" && event.type === "task_superseded" ? event.payload.task : null;
          assert.equal(recordedTask?.status, "cancelled");
          assert.notEqual(
            `${recordedTask?.packageDisposition ?? "active"}/${recordedTask?.status}`,
            "archived/active",
            "a supersede event must never record the archived+active pair",
          );
          assert.deepEqual(
            (accepted.next ?? [])
              .map(({ command }) => command)
              .filter((command) => command?.startsWith("ha task start")),
            [],
          );
          assert.ok(
            (accepted.next ?? []).some(({ command }) => command === `ha task show ${replacementTaskId}`),
            JSON.stringify(accepted.next),
          );
          await reader.drain();
        } finally {
          await cell?.close();
          removeTempRepository(rootDir);
        }
      });

      test("supersede refuses while a task dispatch is unsettled", async () => {
        const rootDir = mkdtempSync(path.join(tmpdir(), "ha-task-supersede-dispatch-")),
          repoId = workspaceId("task-supersede-dispatch"),
          binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
          oldTaskId = "task_dispatch_old",
          replacementTaskId = "task_dispatch_replacement",
          dispatchId = "dispatch_333333333333333333333333";
        let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
        try {
          initRepo(rootDir);
          cell = await openRepoCell({
            repoId,
            rootDir: canonicalRoot(rootDir),
            ownerId: "task-supersede-dispatch",
            now: () => "2026-09-07T00:00:00.000Z",
          });
          assert.equal(
            (await cell.run({ kind: "task-create", taskId: oldTaskId, title: "Dispatched original" }, binding)).outcome,
            "applied",
          );
          assert.equal(
            (await cell.run({ kind: "task-create", taskId: replacementTaskId, title: "Replacement" }, binding)).outcome,
            "applied",
          );
          openDispatchStream(rootDir, {
            dispatchId,
            taskId: oldTaskId,
            executionId: null,
            runtimeSessionId: "runtime_333333333333333333333333",
            instanceId: "instance-1",
            startedAt: "2026-09-07T00:00:00.000Z",
          });
          const rejected = await cell.run(
            {
              kind: "task-supersede",
              oldTaskId,
              byTaskId: replacementTaskId,
              confirm: oldTaskId,
              reason: "Replacing a task whose dispatch is still running",
            },
            binding,
          );
          assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
          assert.equal(rejected.code, "unsettled_dispatch");
          const shown = JSON.parse(
            String((await cell.run({ kind: "task-show", taskId: oldTaskId }, binding)).evidence),
          ) as {
            readonly task: { readonly packageDisposition?: string; readonly supersededBy?: string | null };
          };
          assert.equal(shown.task.packageDisposition ?? "active", "active");
          assert.equal(shown.task.supersededBy ?? null, null);
        } finally {
          await cell?.close();
          removeTempRepository(rootDir);
        }
      });
    });
  });
});
