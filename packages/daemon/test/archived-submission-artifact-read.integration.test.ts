// harness-test-tier: integration
// archived-submission-artifact-read:docs-task
// archived-submission-artifact-read:standard-task
// archived-submission-artifact-read:worker-dispatch
// archived-submission-artifact-read:minutes-task
// archived-submission-artifact-read:handoff-task
// archived-submission-artifact-read:deliverable-task
// One reader serves every preset that archives on complete. docs-task is the lifecycle
// proof (auto-archive on the low-risk lightweight profile, and a manual archive on the
// baseline profile). The other presets share that reader; the contract gate requires
// each of their ids to stay beside repo.tasks.submissionArtifacts.read.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { sha256Bytes } from "@harness-anything/kernel";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { openBootstrappedRepoCell as openRepoCell } from "./repo-settings.fixture.ts";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { initRepo } from "./task-surface.fixtures.ts";
import { createRealizedTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { archivedSubmissionArtifactReadViolations } from "../../../tools/archived-submission-artifact-read-contract.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const;

test("every archiveOnComplete preset is named beside the submission artifact read", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const violations = archivedSubmissionArtifactReadViolations(root);
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("a low-risk docs-task reads its submission artifacts after automatic archive", { timeout: 60_000 }, async () => {
  const delivery = await deliverDocsTask("low", "task_archived_auto", "archived-auto");
  try {
    const shown = await showTask(delivery);
    assert.equal(shown.task.status, "done", JSON.stringify(shown.task));
    assert.equal(shown.task.packageDisposition, "archived", JSON.stringify(shown.task));
    await assertFrozenArtifacts(delivery, shown);
  } finally {
    await delivery.cell.close();
    await removeTempRepository(delivery.rootDir);
  }
});

test(
  "a manually archived docs-task reads the same submission artifacts from the ledger blob",
  { timeout: 60_000 },
  async () => {
    const delivery = await deliverDocsTask("medium", "task_archived_manual", "archived-manual");
    try {
      const before = await showTask(delivery);
      assert.equal(before.task.packageDisposition ?? "active", "active", JSON.stringify(before.task));
      const archived = await delivery.cell.run(
        {
          kind: "task-archive",
          taskId: delivery.taskId,
          reason: "Owner archived the package after reading the delivery.",
        },
        delivery.binding,
      );
      assert.equal(archived.outcome, "applied", JSON.stringify(archived));
      await settle(delivery.cell, delivery.binding, archived);
      const shown = await showTask(delivery);
      assert.equal(shown.task.packageDisposition, "archived", JSON.stringify(shown.task));
      await assertFrozenArtifacts(delivery, shown);
    } finally {
      await delivery.cell.close();
      await removeTempRepository(delivery.rootDir);
    }
  },
);

interface ArtifactBytes {
  readonly name: string;
  readonly bytes: Buffer;
}

interface Delivery {
  readonly rootDir: string;
  readonly cell: Awaited<ReturnType<typeof openRepoCell>>;
  readonly binding: ReturnType<typeof withPolicyGroup>;
  readonly taskId: string;
  readonly packagePath: string;
  readonly artifacts: readonly ArtifactBytes[];
}

async function deliverDocsTask(riskTier: "low" | "medium", taskId: string, repoKey: string): Promise<Delivery> {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-archived-artifact-")),
    executionId = `exe_${taskId}`,
    repoId = workspaceId(repoKey),
    binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
  initRepo(rootDir);
  const cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: taskId });
  const created = await createRealizedTaskPlanFixture(
    rootDir,
    async () => {
      const receipt = await cell.run(
        { kind: "task-create", taskId, title: "Archived artifact read", presetId: "docs-task", riskTier },
        binding,
      );
      await settle(cell, binding, receipt);
      return receipt;
    },
    async (planPath: string) => {
      const receipt = await cell.run({ kind: "doc-submit", paths: [planPath] }, binding);
      await settle(cell, binding, receipt);
      return receipt;
    },
    "Archived artifact read",
  );
  assert.equal(created.outcome, "applied", JSON.stringify(created));
  const packagePath = String(created.packagePath).replace(/^harness\//u, "");
  const started = await cell.run({ kind: "task-start", taskId, executionId }, binding);
  assert.equal(started.outcome, "applied", JSON.stringify(started));
  await settle(cell, binding, started);
  const artifacts = [
    { name: "research.md", bytes: Buffer.from("# Research\n\nFrozen delivery.\n", "utf8") },
    { name: "sources.md", bytes: Buffer.from("# Sources\n\nhttps://example.invalid/source\n", "utf8") },
  ];
  const artifactDir = path.join(rootDir, "harness", packagePath, "artifacts");
  mkdirSync(artifactDir, { recursive: true });
  for (const artifact of artifacts) writeFileSync(path.join(artifactDir, artifact.name), artifact.bytes);
  writeFileSync(
    path.join(rootDir, "harness", packagePath, "closeout.md"),
    [
      "## Summary",
      "Delivered the research notes.",
      "## Verification",
      "The archived read returns the accepted bytes.",
      "## Residual Risk",
      "None in this fixture.",
      "## Same Mechanism Elsewhere",
      "The reader is the submission blob, not the working copy.",
      "",
    ].join("\n"),
  );
  const docs = await cell.run({ kind: "doc-submit", taskId }, binding);
  assert.equal(docs.outcome, "applied", JSON.stringify(docs));
  await settle(cell, binding, docs);
  let submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
  for (let attempt = 0; submitted.outcome === "pending" && attempt < 4; attempt += 1) {
    await settle(cell, binding, submitted);
    submitted = await cell.run({ kind: "task-submit", taskId, executionId }, binding);
  }
  assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
  await settle(cell, binding, submitted);
  return { rootDir, cell, binding, taskId, packagePath, artifacts };
}

async function showTask(delivery: Delivery) {
  const shown = await delivery.cell.run({ kind: "task-show", taskId: delivery.taskId }, delivery.binding);
  return JSON.parse(String(shown.evidence)) as {
    readonly task: { readonly status: string; readonly packageDisposition?: string };
    readonly executions: readonly {
      readonly submission: {
        readonly artifacts?: readonly { readonly path: string; readonly blobSha256: string }[];
      } | null;
    }[];
  };
}

function removeWorkingCopy(directory: string): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) removeWorkingCopy(target);
    else unlinkSync(target);
  }
}

async function assertFrozenArtifacts(delivery: Delivery, shown: Awaited<ReturnType<typeof showTask>>): Promise<void> {
  removeWorkingCopy(path.join(delivery.rootDir, "harness", delivery.packagePath, "artifacts"));
  const read = (await delivery.cell.read("repo.tasks.submissionArtifacts.read", { taskId: delivery.taskId })) as {
    readonly ok: true;
    readonly schema: string;
    readonly packageDisposition: string;
    readonly artifacts: readonly {
      readonly path: string;
      readonly blobSha256: string;
      readonly body: string;
      readonly encoding: string;
    }[];
  };
  assert.equal(read.schema, "task-submission-artifacts/v1");
  assert.equal(read.packageDisposition, "archived");
  for (const artifact of delivery.artifacts) {
    const row = read.artifacts.find((candidate) => candidate.path === `artifacts/${artifact.name}`);
    assert.ok(row, artifact.name);
    assert.equal(row.encoding, "utf8");
    assert.equal(row.blobSha256, sha256Bytes(artifact.bytes));
    assert.equal(row.body, artifact.bytes.toString("utf8"));
    const anchor = shown.executions
      .flatMap((execution) => execution.submission?.artifacts ?? [])
      .find((candidate) => candidate.path.endsWith(`artifacts/${artifact.name}`));
    assert.equal(row.blobSha256, anchor?.blobSha256, artifact.name);
  }
  const one = (await delivery.cell.read("repo.tasks.submissionArtifacts.read", {
    taskId: delivery.taskId,
    path: "artifacts/research.md",
  })) as { readonly artifacts: readonly { readonly path: string }[] };
  assert.deepEqual(
    one.artifacts.map((artifact) => artifact.path),
    ["artifacts/research.md"],
  );
}

async function settle(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  binding: ReturnType<typeof withPolicyGroup>,
  receipt: { readonly opId?: unknown; readonly steps?: unknown },
): Promise<void> {
  await settleProjection(cell, binding, receipt.opId);
  if (!Array.isArray(receipt.steps)) return;
  for (const step of receipt.steps) {
    if (step && typeof step === "object" && "opId" in step) await settleProjection(cell, binding, step.opId);
  }
}

/** The read uses the applied projection. An auto-archive drops the worktree, so git/worktree
 * visibility is not the predicate this fixture waits on. */
async function settleProjection(
  cell: Awaited<ReturnType<typeof openRepoCell>>,
  binding: ReturnType<typeof withPolicyGroup>,
  opId: unknown,
): Promise<void> {
  // A noop id is the applied receipt for a cut that did not open a publication. receipt-show
  // never marks that id projection_visible.
  if (typeof opId !== "string" || opId.length === 0 || opId.startsWith("noop:")) return;
  const shown = await cell.run(
    { kind: "receipt-show", opId, waitFor: ["projection_visible"], timeoutMs: 15_000 },
    binding,
  );
  assert.equal(shown.wait?.state, "satisfied", JSON.stringify(shown));
}
