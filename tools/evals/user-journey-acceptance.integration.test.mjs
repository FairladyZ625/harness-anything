// harness-test-tier: integration
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { canonicalRoot, workspaceId } from "../../packages/daemon/src/daemon-host/protocol/daemon-protocol.contract.ts";
import { acquireWorkspaceLock } from "../../packages/daemon/src/daemon-host/repo-cell-lock.ts";
import { openRepoWriterCell } from "../../packages/daemon/src/daemon-host/repo-cell-open.ts";
import {
  policyTestCenter,
  provisionPolicyTestRepository,
  withPolicyGroup,
} from "../../packages/daemon/test/keycloak-policy.fixtures.ts";
import {
  fixtureFence,
  settleSettingsEvent,
  waitForFixturePublication,
} from "../../packages/daemon/test/repo-settings.fixture.ts";
import { git, initRepo } from "../../packages/daemon/test/task-surface.fixtures.ts";
import { removeTempRepository } from "../fixtures/remove-temp-repository.ts";
import { realizeTaskPlanFixture } from "../fixtures/task-plan.mjs";
import {
  BUILT_IN_JOURNEYS,
  formatPositiveControlReport,
  runPositiveControl,
} from "./fixtures/user-journey-acceptance.mjs";

const clock = () => "2026-08-28T00:00:00.000Z";
const taskId = (role) => `task-journey-${role}`;
const binding = (personId) =>
  withPolicyGroup({ actor: { principal: { personId }, executor: null }, source: "local" }, "admin");
const owner = binding("journey-owner");
const reviewer = binding("journey-reviewer");

async function withRepository(run) {
  const root = mkdtempSync(path.join(tmpdir(), "ha-journey-"));
  let cell;
  try {
    initRepo(root);
    git(root, "branch", "-M", "main");
    writeFileSync(path.join(root, ".gitignore"), "harness/\n.harness/\n.worktrees/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-qm", "test: journey fixture");
    const ledger = path.join(root, "harness");
    mkdirSync(ledger);
    initRepo(ledger);
    writeFileSync(path.join(ledger, "harness.yaml"), "settings:\n  closeout:\n    profile: strict\n");
    const repoId = workspaceId("journey-acceptance");
    const rootDir = canonicalRoot(root);
    provisionPolicyTestRepository(repoId);
    const fence = fixtureFence(repoId, rootDir, path.join(root, ".harness", "writer-epochs"));
    await settleSettingsEvent({ repoId, rootDir, writerEpochFence: fence });
    const lock = await acquireWorkspaceLock(rootDir);
    try {
      cell = await openRepoWriterCell(
        {
          repoId,
          rootDir,
          ownerId: "journey",
          now: clock,
          authorizationCenter: policyTestCenter,
          defaultWriterEpochFence: fence,
        },
        lock,
      );
    } catch (error) {
      await lock.close();
      throw error;
    }
    return await run(createAdapter(root, cell));
  } finally {
    try {
      await cell?.close();
    } finally {
      removeTempRepository(root);
    }
  }
}

function createAdapter(root, cell) {
  const packages = new Map();
  async function apply(action, actor = owner) {
    const receipt = await cell.run(action, actor);
    assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
    await waitForFixturePublication(cell, receipt.opId, actor);
    return receipt;
  }
  return {
    async execute(action, { fault }) {
      const { task, kind } = action;
      const id = taskId(task),
        executionId = `execution-${task}`,
        reviewId = `review-${task}`,
        target = { taskId: id, executionId },
        packagePath = packages.get(task);
      let receipt;
      switch (kind) {
        case "create":
          receipt = await apply({
            kind: "task-create",
            taskId: id,
            title: `Journey ${task}`,
            ...(action.parent ? { parentTaskId: taskId(action.parent) } : {}),
          });
          packages.set(task, receipt.packagePath);
          break;
        case "plan":
          await realizeTaskPlanFixture(root, packagePath, async (document) => {
            receipt = await apply({ kind: "doc-submit", paths: [document] });
            return receipt;
          });
          break;
        case "start":
          receipt = await apply({ kind: "task-start", ...target });
          break;
        case "submit": {
          const base = path.join(root, "harness", packagePath);
          mkdirSync(path.join(base, "artifacts"), { recursive: true });
          writeFileSync(path.join(base, "artifacts", "handoff.md"), "# Journey delivery\n");
          writeFileSync(
            path.join(base, "closeout.md"),
            "## Summary\nDelivered the handoff.\n\n## Verification\nChecked the handoff artifact.\n\n" +
              "## Residual Risk\nFixture scope.\n\n## Same Mechanism Elsewhere\nShared lifecycle commands.\n",
          );
          await apply({ kind: "doc-submit", taskId: id });
          receipt = await apply({ kind: "task-submit", ...target });
          break;
        }
        case "review": {
          const report = `${packagePath}/artifacts/reports/${task}.md`;
          mkdirSync(path.dirname(path.join(root, "harness", report)), { recursive: true });
          writeFileSync(path.join(root, "harness", report), "# Review\nChecked the handoff artifact.\n");
          await apply({ kind: "doc-submit", paths: [report] });
          const file = `review-${task}.json`;
          writeFileSync(
            path.join(root, file),
            JSON.stringify({
              verdict: "approved",
              reason: "Checked the handoff artifact.",
              evidenceChecked: ["handoff.md"],
              findings: [],
              resolutions: [],
            }),
          );
          receipt = await apply({ kind: "task-review-execution", ...target, reviewId, fromFile: file }, reviewer);
          break;
        }
        case "consent":
          if (fault === "omit-consent") return { evidence: { code: null, outcome: "omitted" }, faultApplied: true };
          receipt = await apply({ kind: "task-review-consent", ...target, reviewId });
          break;
        case "complete":
          receipt = await cell.run({ kind: "task-complete", ...target }, owner);
          if (receipt.outcome === "applied") await waitForFixturePublication(cell, receipt.opId, owner);
          return { evidence: { outcome: receipt.outcome, code: receipt.outcome === "applied" ? null : receipt.code } };
        case "show": {
          receipt = await cell.run({ kind: "task-show", taskId: id }, owner);
          return { evidence: { outcome: receipt.outcome, status: JSON.parse(String(receipt.evidence)).task?.status } };
        }
        case "link":
          if (fault === "omit-dependency") return { evidence: { code: null, outcome: "omitted" }, faultApplied: true };
          receipt = await apply({
            kind: "relation-relate",
            sourceRef: `task/${id}`,
            targetRef: `task/${taskId(action.dependency)}`,
            relationType: "depends-on",
            direction: "directed",
            origin: "declared",
            rationale: "The consumer requires the producer's delivery.",
            expectedVersion: 0,
          });
          break;
        case "read-set": {
          receipt = await cell.run({ kind: "task-read-set", taskId: id }, owner);
          const { entries } = JSON.parse(String(receipt.evidence));
          return {
            evidence: {
              outcome: receipt.outcome,
              requiredTask: entries.some(
                (entry) =>
                  entry.entityRef === `task/${taskId(action.requiredTask)}` &&
                  entry.required &&
                  entry.whyIncluded.source === action.source,
              ),
            },
          };
        }
        case "read-delivery":
          receipt = await cell.run({ kind: "doc-show", path: `${packagePath}/artifacts/handoff.md` }, owner);
          return { evidence: { outcome: receipt.outcome, body: receipt.evidence } };
        default:
          throw new Error(`Unknown fixture action: ${kind}`);
      }
      return { evidence: { outcome: receipt.outcome, code: null, opId: receipt.opId } };
    },
  };
}

test("real daemon journeys pass and each omitted operation causes its expected assertion to fail", async (t) => {
  for (const preset of BUILT_IN_JOURNEYS) {
    await t.test(preset.id, async (context) => {
      const report = await runPositiveControl(preset, { withAdapter: withRepository, clock });
      context.diagnostic(formatPositiveControlReport(report));
      assert.equal(report.normal.outcome, "passed");
      assert.equal(report.fault.outcome, "failed");
      assert.equal(report.outcome, "passed");
    });
  }
});
