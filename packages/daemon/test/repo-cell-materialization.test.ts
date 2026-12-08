// harness-test-tier: fast
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveHarnessLayout } from "@harness-anything/kernel";
import {
  requireMaterializedDirectory,
  settleAuthoredMaterialization,
} from "../src/daemon-host/repo-cell-materialization.ts";
import { canonicalRoot } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { initIngressRepo } from "./fixtures/runtime-ingress.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

test("materialization failures identify stale cuts, local conflicts, and missing directories", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-repo-cell-materialization-")),
    packagePath = "tasks/task-materialization-fixture",
    documentPath = `${packagePath}/task_plan.md`;
  t.after(() => removeTempRepository(root));
  initIngressRepo(root, 0);

  const authoredDirectory = path.join(resolveHarnessLayout(root).authoredRoot, packagePath),
    workspaceDirectory = path.relative(root, authoredDirectory).split(path.sep).join("/"),
    workspaceDocumentPath = `${workspaceDirectory}/task_plan.md`;
  const requireWithStatus = (worktree: {
    readonly cut: { readonly revision: number } | null;
    readonly conflicts?: readonly string[];
  }) =>
    requireMaterializedDirectory(
      {
        rootDir: canonicalRoot(root),
        store: { followerStatus: () => ({ worktree }) },
      } as never,
      documentPath,
      7,
    );

  assert.throws(
    () => requireWithStatus({ cut: { revision: 6 } }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("worktree cut revision 6, behind required revision 7") &&
      error.message.includes(`ha doc materialize --path '${workspaceDocumentPath}'`),
  );

  mkdirSync(authoredDirectory, { recursive: true });
  writeFileSync(path.join(authoredDirectory, "task_plan.md"), "# Fixture\n");
  assert.throws(
    () =>
      requireWithStatus({
        cut: { revision: 7 },
        conflicts: [`${workspaceDocumentPath}`],
      }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(`local materialization conflict at ${workspaceDocumentPath}`) &&
      error.message.includes(`ha doc materialize --path '${workspaceDocumentPath}'`),
  );

  unlinkSync(path.join(authoredDirectory, "task_plan.md"));
  rmdirSync(authoredDirectory);
  assert.throws(
    () => requireWithStatus({ cut: { revision: 7 }, conflicts: [] }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.toLowerCase().includes(`authored directory ${workspaceDirectory} is missing`) &&
      error.message.includes(`ha doc materialize --path '${workspaceDocumentPath}'`),
  );
});

test("healthy WAL checkpoints still settle a pending authored worktree", async () => {
  let settlements = 0;
  const pending = settleAuthoredMaterialization(
    {
      materializationHealth: () => ({ state: "ok", pendingWalEvents: 0, lastCheckpointRevision: 7 }),
      settlePendingMaterialization: async () => {
        settlements += 1;
      },
      followerStatus: () => ({
        git: { status: "verified", cut: { revision: 7 }, commitSha: "git-cut" },
        worktree: {
          status: "pending",
          cut: { revision: 7 },
          commitSha: "worktree-cut",
          conflicts: ["harness/tasks/task-materialization-fixture/task_plan.md"],
        },
      }),
    },
    "recover task",
  );

  assert.ok(pending);
  await pending;
  assert.equal(settlements, 1, "a conflict can leave the worktree pending after the WAL checkpoint is healthy");
});
