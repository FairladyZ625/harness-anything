// harness-test-tier: integration
import * as taskSurfaceQueryCases from "./task-surface-query.cases.ts";
import test, { describe, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { sha256Bytes, sha256Text, type TaskProjection, taskLifecycleWritePlan } from "@harness-anything/kernel";
import {
  canonicalRoot,
  workspaceId,
  serializeDaemonDocumentRead,
} from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import type { RepoCellBinding } from "../src/daemon-host/repo-cell.ts";
import {
  acceptedWorkDecision,
  fixtureFence,
  openFencedRepoCell,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import {
  checkpointSqliteFilesUnder,
  cloneGoldenBootstrappedRepo,
  copyTreeCow,
  openGoldenBootstrappedRepoCell as openRepoCell,
  resetTemplateWriterEpoch,
} from "./fixtures/task-golden-cell.ts";
import { cloneGoldenGitRepo } from "../../../tools/fixtures/golden-ledger.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { syncBuiltinESMExports } from "node:module";
import threads, { type WorkerOptions } from "node:worker_threads";
import { makeTaskLifecycleService } from "@harness-anything/application/internal/task-lifecycle-service";
import { makeDaemonProjectionReader, makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { readProjectedDocument } from "../src/daemon-host/doc-sync-reads.ts";
import {
  readTaskWorktreeExecutionBinding,
  taskWorktreeExecutionBindingPath,
} from "../src/daemon-host/task-worktree.ts";
import { taskListPayload } from "@harness-anything/application/internal/queries/task-list-read.ts";
import { taskShowFromProjection } from "@harness-anything/application/internal/queries/task-show-read.ts";
import type { TaskCoreQueryPorts } from "@harness-anything/application/internal/queries/task-query-ports.ts";
import { lifecycleFixture } from "../../kernel/test/store/task-lifecycle-fixture.ts";
import { makeTaskEventStore as __s1_makeTaskEventStore } from "../../storage/src/store/task-event-store.ts";
import { makeTaskProjectionReader } from "../../storage/src/projection/rebuildable-task-projection.ts";
import { pgRuntimeFixture } from "../../storage/test/postgres/pg-runtime.fixture.ts";
import { initRepo } from "../../storage/test/store/task-event-store.fixtures.ts";

describe("task-documents-list.integration.test.ts", () => {
  const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const;

  test("repo.tasks.documents.list returns package-relative projected documents including artifacts/", async () => {
    const repoId = "task-doc-list";
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${repoId}-`));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(rootDir),
      ownerId: `daemon-${repoId}`,
    });
    const binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" }, "admin");
    try {
      const created = await cell.run({ kind: "task-create", taskId: "task-doc", title: "Docs" }, binding);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(rootDir, String((created as Record<string, unknown>).packagePath), (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task-doc", executionId: "execution-doc" }, binding)).outcome,
        "applied",
      );
      // artifacts/ 文件走真实通道 task-artifact-add 进投影(destination 自动落 artifacts/)。
      writeFileSync(path.join(rootDir, "mission-report.md"), "# Report\n\nMission report.\n");
      const added = await cell.run(
        { kind: "task-artifact-add", taskId: "task-doc", source: "mission-report.md", destination: "report.md" },
        binding,
      );
      assert.equal(added.outcome, "applied", JSON.stringify(added));

      const listed = await cell.read("repo.tasks.documents.list", { taskId: "task-doc" });
      assert.equal(listed.ok, true);
      assert.equal(listed.taskId, "task-doc");
      const paths = listed.documents.map((row) => row.path);
      // 路径相对任务包根:不带 tasks/task-doc/ 前缀,不是绝对路径。
      assert.ok(paths.every((value) => !value.startsWith("/") && !value.startsWith("tasks/")));
      assert.ok(paths.includes("artifacts/report.md"));
      const artifact = listed.documents.find((row) => row.path === "artifacts/report.md");
      assert.equal(artifact?.mediaType, "text/markdown");
      assert.match(String(artifact?.blobSha256), /^[0-9a-f]{64}$/u);
      // 只列本任务包:其他任务的文档不得混入。
      assert.ok(paths.every((value) => !value.includes("task-doc-docs")));
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("none policy leaves the existing tree untouched on attach while reads use canonical objects", async () => {
    const repoId = "task-doc-policy-reopen";
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${repoId}-`));
    initRepo(rootDir);
    const canonical = canonicalRoot(rootDir),
      cellInput = {
        repoId: workspaceId(repoId),
        rootDir: canonical,
        ownerId: `daemon-${repoId}`,
      };
    let cell = await openRepoCell(cellInput);
    const binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" }, "admin");
    try {
      const created = await cell.run(
          { kind: "task-create", taskId: "task-policy-reopen", title: "Policy changes between nodes" },
          binding,
        ),
        packagePath = String((created as Record<string, unknown>).packagePath);
      assert.equal(created.outcome, "applied", JSON.stringify(created));
      await waitForFixturePublication(cell, created.opId, binding);
      assert.equal(existsSync(path.join(canonical, "harness", packagePath)), true);

      await cell.close();
      cell = await openRepoCell({
        ...cellInput,
        storage: { nodeTaskMaterializationPolicy: "none" },
      });
      const settled = await cell.run(
        {
          kind: "receipt-show",
          opId: created.opId,
          waitFor: ["projection_visible", "worktree_visible"],
          timeoutMs: 5_000,
        },
        binding,
      );
      assert.equal(settled.wait?.state, "satisfied", JSON.stringify(settled));
      // CH2 none is a disk no-op, including an attach to a tree an operator already populated.
      assert.equal(existsSync(path.join(canonical, "harness", packagePath)), true);
      const shown = await cell.run({ kind: "doc-show", path: `${packagePath}/task_plan.md` }, binding);
      assert.equal(shown.outcome, "applied", JSON.stringify(shown));
      assert.equal(shown.materializationState, "skipped_by_node_policy");
      assert.match(String(shown.evidence), /Policy changes between nodes/u);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("node policy none skips Task Markdown locally while task and document reads use the projection", async () => {
    const repoId = "task-doc-policy-none";
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${repoId}-`));
    initRepo(rootDir);
    const canonical = canonicalRoot(rootDir),
      cell = await openRepoCell({
        repoId: workspaceId(repoId),
        rootDir: canonical,
        ownerId: `daemon-${repoId}`,
        storage: { nodeTaskMaterializationPolicy: "none" },
      });
    const binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" }, "admin");
    try {
      const created = (await cell.run(
        { kind: "task-create", taskId: "task-policy-none", title: "Hidden Task documents" },
        binding,
      )) as { readonly outcome: string; readonly packagePath?: string };
      assert.equal(created.outcome, "applied");
      const packagePath = String(created.packagePath),
        planPath = `${packagePath}/task_plan.md`;
      assert.equal(existsSync(path.join(canonical, "harness", packagePath)), false);

      const task = await cell.run({ kind: "task-show", taskId: "task-policy-none" }, binding),
        taskEvidence = JSON.parse(String(task.evidence)) as { readonly materializationState: string };
      assert.equal(taskEvidence.materializationState, "skipped_by_node_policy");

      const document = await cell.run({ kind: "doc-show", path: planPath }, binding);
      assert.equal(document.outcome, "applied", JSON.stringify(document));
      assert.equal(document.materializationState, "skipped_by_node_policy");
      assert.match(String(document.evidence), /Hidden Task documents/u);

      const factId = "F-0000N0NE";
      const fact = await cell.run(
        {
          kind: "fact-record",
          factId,
          statement: "Headless nodes retain canonical Fact content in the object store.",
          evidenceSource: "test:node-policy-none",
          confidence: "high",
          memoryClass: "semantic",
        },
        binding,
      );
      assert.equal(fact.outcome, "applied", JSON.stringify(fact));
      const settled = await cell.run(
        { kind: "receipt-show", opId: fact.opId, waitFor: ["worktree_visible"], timeoutMs: 5000 },
        binding,
      );
      assert.equal(settled.wait?.state, "satisfied", JSON.stringify(settled));
      assert.equal(settled.git?.state, "pending");
      const factPath = `facts/${factId}.md`;
      assert.equal(existsSync(path.join(canonical, "harness", factPath)), false);
      const shownFact = await cell.run({ kind: "fact-show", factId }, binding);
      assert.equal(shownFact.outcome, "applied", JSON.stringify(shownFact));
      assert.equal(JSON.parse(String(shownFact.evidence)).fact.materializationState, "skipped_by_node_policy");
      const shownFactDocument = await cell.run({ kind: "doc-show", path: factPath }, binding);
      assert.equal(shownFactDocument.outcome, "applied", JSON.stringify(shownFactDocument));
      assert.equal(shownFactDocument.materializationState, "skipped_by_node_policy");
      assert.match(String(shownFactDocument.evidence), /Headless nodes retain canonical Fact/u);

      const mixed = await cell.run({ kind: "doc-materialize", taskId: "task-policy-none", paths: [planPath] }, binding);
      assert.equal(mixed.outcome, "op_rejected", JSON.stringify(mixed));
      assert.equal(mixed.code, "invalid_command");
      const restored = await cell.run({ kind: "doc-materialize", taskId: "task-policy-none" }, binding);
      assert.equal(restored.outcome, "applied", JSON.stringify(restored));
      assert.equal(existsSync(path.join(canonical, "harness", planPath)), true);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("work explainer is generated by document reads and cannot be written as an artifact", async () => {
    const repoId = "work-explainer-derived";
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${repoId}-`));
    initRepo(rootDir);
    const cell = await openRepoCell({ repoId: workspaceId(repoId), rootDir: canonicalRoot(rootDir), ownerId: repoId });
    const binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" }, "admin");
    try {
      const decisionRef = await acceptedWorkDecision(cell, binding, "task-documents-list");
      const created = (await cell.run(
        { kind: "task-create", taskId: "task-work", title: "Derived work", taskClass: "work", decisionRef },
        binding,
      )) as Record<string, unknown>;
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, String(created.opId), binding);
      const child = await cell.run(
        { kind: "task-create", taskId: "task-work-child", title: "Visible child", parentTaskId: "task-work" },
        binding,
      );
      assert.equal(child.outcome, "applied", JSON.stringify(child));
      await waitForFixturePublication(cell, child.opId, binding);
      const packagePath = String(created.packagePath),
        explainerPath = path.join(rootDir, "harness", packagePath, "artifacts", "explainer.html");
      assert.equal(existsSync(explainerPath), false);
      const listed = await cell.read("repo.tasks.documents.list", { taskId: "task-work" });
      assert.ok(listed.documents.some(({ path: documentPath }) => documentPath === "artifacts/explainer.html"));
      const read = (await cell.read("repo.tasks.document.read", {
        taskId: "task-work",
        path: "artifacts/explainer.html",
      })) as { body: string; mediaType: string; worktreeBody: string | null; uncommitted: boolean };
      assert.equal(read.mediaType, "text/html");
      assert.match(read.body, /Derived work/u);
      assert.match(read.body, /1 open tasks/u);
      // dec_42EB7B8F636C12381A447E52A3/CH1: taskClass="work" resolves declaratively to the active vertical's work preset (create-work Mission template).
      assert.match(read.body, /who gets which verifiable capability from this work/u);
      assert.match(read.body, /task-work-child/u);
      assert.match(read.body, /Visible child/u);
      assert.equal(read.worktreeBody, read.body);
      assert.equal(read.uncommitted, false);
      mkdirSync(path.dirname(explainerPath), { recursive: true });
      writeFileSync(explainerPath, "<h1>stale</h1>");
      const staleRead = (await cell.read("repo.tasks.document.read", {
        taskId: "task-work",
        path: "artifacts/explainer.html",
      })) as { body: string; worktreeBody: string | null; uncommitted: boolean };
      const guiSelectedBody =
        staleRead.uncommitted && staleRead.worktreeBody !== null ? staleRead.worktreeBody : staleRead.body;
      assert.equal(staleRead.uncommitted, false);
      assert.equal(staleRead.worktreeBody, staleRead.body);
      assert.match(guiSelectedBody, /Visible child/u);
      assert.doesNotMatch(guiSelectedBody, /stale/u);
      const rejected = (await cell.run(
        { kind: "doc-submit", paths: [`${packagePath}/artifacts/explainer.html`] },
        binding,
      )) as { outcome: string; code?: string };
      assert.equal(rejected.outcome, "op_rejected", JSON.stringify(rejected));
      assert.equal(rejected.code, "derived_document_read_only", JSON.stringify(rejected));
      const reread = await cell.read("repo.tasks.document.read", {
        taskId: "task-work",
        path: "artifacts/explainer.html",
      });
      assert.match(reread.body, /Derived work/u, "the rejected stale write cannot replace the rendered projection");
      assert.doesNotMatch(reread.body, /stale/u);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("repo.tasks.documents.list rejects an unknown task with task_not_found", async () => {
    const repoId = "task-doc-list-missing";
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${repoId}-`));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(rootDir),
      ownerId: `daemon-${repoId}`,
    });
    try {
      await assert.rejects(
        () => cell.read("repo.tasks.documents.list", { taskId: "task-missing" }),
        (error: unknown) => (error as { code?: string }).code === "task_not_found",
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  test("repo.tasks.document.read rejects an unknown task with task_not_found", async () => {
    const repoId = "task-doc-read-missing";
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${repoId}-`));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(rootDir),
      ownerId: `daemon-${repoId}`,
    });
    try {
      await assert.rejects(
        () => cell.read("repo.tasks.document.read", { taskId: "task-missing", path: "task_plan.md" }),
        (error: unknown) => (error as { code?: string }).code === "task_not_found",
      );
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  function initRepo(rootDir: string): void {
    cloneGoldenGitRepo(rootDir, { variant: "basic" });
  }

  test("task documents expose the live worktree copy and mark it uncommitted", async () => {
    const repoId = "task-doc-worktree";
    const rootDir = mkdtempSync(path.join(tmpdir(), `ha-${repoId}-`));
    initRepo(rootDir);
    const cell = await openRepoCell({
      repoId: workspaceId(repoId),
      rootDir: canonicalRoot(rootDir),
      ownerId: `daemon-${repoId}`,
    });
    const binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" }, "admin");
    try {
      const created = (await cell.run({ kind: "task-create", taskId: "task-doc", title: "Docs" }, binding)) as {
          readonly outcome: string;
          readonly opId: string;
          readonly packagePath?: string;
        },
        packagePath = String(created.packagePath);
      assert.equal(created.outcome, "applied");
      await waitForFixturePublication(cell, created.opId, binding);
      await realizeTaskPlanFixture(rootDir, packagePath, (planPath) =>
        cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
      );
      assert.equal(
        (await cell.run({ kind: "task-start", taskId: "task-doc", executionId: "execution-doc" }, binding)).outcome,
        "applied",
      );
      const packageDir = path.join(rootDir, "harness", packagePath),
        planPath = path.join(packageDir, "task_plan.md"),
        scaffold = readFileSync(planPath, "utf8"),
        committedBody = `${scaffold}\n## Worker Notes\n\nCanonical body.\n`;
      writeFileSync(planPath, committedBody);
      const submitted = await cell.run({ kind: "doc-submit", paths: [`${packagePath}/task_plan.md`] }, binding);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));

      // 改前:工作树与已提交投影一致,不标未提交。
      const before = (await cell.read("repo.tasks.document.read", { taskId: "task-doc", path: "task_plan.md" })) as {
        readonly uncommitted: boolean;
        readonly worktreeBody: string | null;
      };
      assert.equal(before.uncommitted, false);
      assert.match(before.worktreeBody ?? "", /Canonical body/u);

      // 磁盘上直接改写(未 doc-sync):读面必须给出工作树实时内容并标注未提交。
      writeFileSync(planPath, committedBody.replace("Canonical body.", "Fresh worktree body."));
      const after = (await cell.read("repo.tasks.document.read", { taskId: "task-doc", path: "task_plan.md" })) as {
        readonly uncommitted: boolean;
        readonly worktreeBody: string | null;
        readonly body: string;
      };
      assert.equal(after.uncommitted, true);
      assert.match(after.worktreeBody ?? "", /Fresh worktree body/u);
      assert.match(after.body, /Canonical body/u);

      // 清单同样标注;新建(从未 sync)的文件也出现在清单里。
      mkdirSync(path.join(packageDir, "artifacts"), { recursive: true });
      writeFileSync(path.join(packageDir, "artifacts", "notes.md"), "# Notes\n");
      const listed = (await cell.read("repo.tasks.documents.list", { taskId: "task-doc" })) as {
        readonly documents: readonly { readonly path: string; readonly uncommitted: boolean }[];
      };
      const plan = listed.documents.find((row) => row.path === "task_plan.md");
      assert.equal(plan?.uncommitted, true);
      const fresh = listed.documents.find((row) => row.path === "artifacts/notes.md");
      assert.equal(fresh?.uncommitted, true);
      assert.equal((fresh as { readonly mediaType?: string } | undefined)?.mediaType, "text/markdown");
      const freshRead = (await cell.read("repo.tasks.document.read", {
        taskId: "task-doc",
        path: "artifacts/notes.md",
      })) as {
        readonly source: string;
        readonly syncState: string;
        readonly blobSha256: string | null;
        readonly uncommitted: boolean;
        readonly worktreeBody: string | null;
        readonly canonicalVersion: unknown;
      };
      // A file created but never synced has no accepted cut; the read names the live authored copy and
      // its own digest instead of answering null metadata for content it just returned.
      assert.equal(freshRead.source, "authored-copy");
      assert.equal(freshRead.syncState, "unsynced");
      assert.equal(freshRead.blobSha256, sha256Bytes(Buffer.from("# Notes\n")));
      assert.equal(freshRead.canonicalVersion, null);
      assert.equal(freshRead.uncommitted, true);
      assert.match(freshRead.worktreeBody ?? "", /Notes/u);
    } finally {
      await cell.close();
      removeTempRepository(rootDir);
    }
  });

  describe("task-document-read-sources", () => {
    const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const;

    interface DocumentRead {
      readonly status: string;
      readonly source: string;
      readonly syncState: string;
      readonly body: string;
      readonly blobSha256: string | null;
      readonly contentKind: string;
      readonly mediaType: string | null;
      readonly size: number | null;
      readonly bytes: string | null;
      readonly repositoryPath: string;
      readonly worktreeBody: string | null;
      readonly uncommitted: boolean;
      readonly canonicalVersion: {
        readonly workspaceRevision: number;
        readonly blobSha256: string;
        readonly size: number;
      } | null;
      readonly execution: {
        readonly executionId: string;
        readonly leaseVersion: number;
        readonly leaseExpiresAt: string;
        readonly observedAt: string;
      } | null;
      readonly unobservableReason: string | null;
    }

    const taskId = "task-doc-sources",
      executionId = "execution-doc-sources",
      V1_APPENDIX = "Canonical V1 body.",
      V2_APPENDIX = "Worker V2 body.";

    interface DocSourcesV1Template {
      readonly dir: string;
      readonly packagePath: string;
      readonly v1Body: string;
      readonly v2Body: string;
    }

    let v1Template: DocSourcesV1Template | null = null;

    after(() => {
      if (v1Template !== null) {
        const dir = v1Template.dir;
        v1Template = null;
        removeTempRepository(dir);
      }
    });

    async function ensureV1Template(): Promise<DocSourcesV1Template> {
      if (v1Template !== null && existsSync(v1Template.dir)) return v1Template;
      const tplDir = canonicalRoot(mkdtempSync(path.join(tmpdir(), "ha-doc-sources-tpl-"))),
        repoId = workspaceId("task-doc-sources"),
        binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" }, "admin");
      await cloneGoldenBootstrappedRepo(tplDir, repoId);
      const cell = await openFencedRepoCell({ repoId, rootDir: tplDir, ownerId: repoId });
      try {
        const created = (await cell.run({ kind: "task-create", taskId, title: "Document sources" }, binding)) as {
          readonly outcome: string;
          readonly opId: string;
          readonly packagePath: string;
        };
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        const packagePath = created.packagePath;
        await realizeTaskPlanFixture(tplDir, packagePath, (planPath) =>
          cell.run({ kind: "doc-submit", paths: [planPath] }, binding),
        );
        const planPath = path.join(tplDir, "harness", packagePath, "task_plan.md"),
          canonicalBody = readFileSync(planPath, "utf8"),
          // The fixture submits the scaffold. Append the two distinct cuts so canonical V1 and the live
          // authored V2 cannot be confused by sharing their whole body.
          v1Body = `${canonicalBody}\n## Worker Notes\n\n${V1_APPENDIX}\n`,
          v2Body = `${canonicalBody}\n## Worker Notes\n\n${V2_APPENDIX}\n`;
        writeFileSync(planPath, v1Body);
        const submitted = await cell.run({ kind: "doc-submit", paths: [`${packagePath}/task_plan.md`] }, binding);
        assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
        await waitForFixturePublication(cell, submitted.opId, binding);
        await cell.close();
        resetTemplateWriterEpoch(tplDir);
        checkpointSqliteFilesUnder(path.join(tplDir, ".harness"));
        v1Template = { dir: tplDir, packagePath, v1Body, v2Body };
        return v1Template;
      } catch (error) {
        await cell.close();
        removeTempRepository(tplDir);
        throw error;
      }
    }

    async function startTaskWithTwoCuts(
      options: { readonly startBinding?: RepoCellBinding; readonly beforeOpen?: (root: string) => void } = {},
    ) {
      const tpl = await ensureV1Template(),
        rootDir = canonicalRoot(mkdtempSync(path.join(tmpdir(), "ha-doc-sources-"))),
        repoId = workspaceId("task-doc-sources"),
        binding: RepoCellBinding = withPolicyGroup({ actor, source: "local" }, "admin");
      copyTreeCow(tpl.dir, rootDir);
      options.beforeOpen?.(rootDir);
      const cell = await openFencedRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: repoId }),
        packagePath = tpl.packagePath,
        planPath = path.join(rootDir, "harness", packagePath, "task_plan.md"),
        v1Body = tpl.v1Body,
        v2Body = tpl.v2Body;
      const started = await cell.run({ kind: "task-start", taskId, executionId }, options.startBinding ?? binding);
      assert.equal(started.outcome, "applied", JSON.stringify(started));
      await waitForFixturePublication(cell, started.opId, binding);
      writeFileSync(planPath, v2Body);
      // The execution observes its own materialized worktree when the task has one; write the same V2
      // there so the two cuts differ in the workspace the execution view is allowed to read.
      for (const worktree of worktreeRoots(rootDir)) {
        const workerPlan = path.join(worktree, "harness", packagePath, "task_plan.md");
        if (workerPlan !== planPath && existsSync(workerPlan)) writeFileSync(workerPlan, v2Body);
      }
      return { cell, binding, rootDir, packagePath, planPath, v1Body, v2Body };
    }

    test("canonical V1 and worker V2 reads each label the source that owns their bytes", async () => {
      const fixture = await startTaskWithTwoCuts();
      try {
        const canonical = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
        })) as DocumentRead;
        assert.equal(canonical.source, "canonical");
        assert.equal(canonical.syncState, "unsynced", "the live copy differs from the accepted cut");
        assert.equal(canonical.body, fixture.v1Body, "the default read still returns the accepted cut");
        assert.equal(canonical.blobSha256, sha256Text(fixture.v1Body));
        assert.equal(canonical.size, Buffer.byteLength(fixture.v1Body));
        assert.equal(canonical.bytes, null, "a text document carries no byte channel");
        assert.equal(canonical.worktreeBody, fixture.v2Body, "the live authored copy stays visible");
        assert.equal(canonical.uncommitted, true);
        assert.equal(canonical.canonicalVersion?.blobSha256, sha256Text(fixture.v1Body));
        assert.equal(canonical.canonicalVersion?.size, Buffer.byteLength(fixture.v1Body));

        const strictCanonical = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "canonical",
        })) as DocumentRead;
        assert.equal(strictCanonical.source, "canonical");
        assert.equal(strictCanonical.body, fixture.v1Body);
        assert.equal(strictCanonical.blobSha256, sha256Text(fixture.v1Body));

        const authored = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "authored-copy",
        })) as DocumentRead;
        assert.equal(authored.source, "authored-copy");
        assert.equal(authored.syncState, "unsynced");
        assert.equal(authored.body, fixture.v2Body);
        assert.equal(authored.blobSha256, sha256Text(fixture.v2Body), "the digest is the digest of the returned bytes");
        assert.equal(authored.size, Buffer.byteLength(fixture.v2Body));
        assert.equal(authored.canonicalVersion?.blobSha256, sha256Text(fixture.v1Body));

        const execution = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(execution.source, "execution");
        assert.equal(execution.syncState, "unsynced");
        assert.equal(execution.body, fixture.v2Body);
        assert.equal(execution.blobSha256, sha256Text(fixture.v2Body));
        assert.equal(execution.size, Buffer.byteLength(fixture.v2Body));
        assert.equal(execution.execution?.executionId, executionId);
        assert.ok(Number(execution.execution?.leaseVersion) > 0);
        assert.match(String(execution.execution?.leaseExpiresAt), /^\d{4}-\d{2}-\d{2}T/u);
        assert.match(String(execution.execution?.observedAt), /^\d{4}-\d{2}-\d{2}T/u);

        const reader = makeDaemonProjectionReader({
          repoId: workspaceId("task-doc-sources"),
          rootDir: fixture.rootDir,
        });
        try {
          const pinnedOnly = reader.withSession((projection) =>
            readProjectedDocument(
              {
                rootDir: fixture.rootDir,
                projection: projection as TaskProjection,
                store: { readContentBlob: () => null },
              },
              { taskId, path: "task_plan.md", view: "execution", executionId },
            ),
          );
          assert.equal(
            pinnedOnly.source,
            "unobservable",
            "a context without a fresh-session port cannot prove ownership",
          );
          assert.equal(pinnedOnly.unobservableReason, "execution_workspace_unavailable");
          assert.equal(pinnedOnly.body, "");
          assert.equal(pinnedOnly.execution, null);
        } finally {
          reader.close();
        }
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("an execution observation without an effective lease is unobservable", async () => {
      const fixture = await startTaskWithTwoCuts();
      try {
        const released = await fixture.cell.run({ kind: "task-release", taskId }, fixture.binding);
        assert.equal(released.outcome, "applied", JSON.stringify(released));

        const unobservable = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(unobservable.source, "unobservable");
        assert.equal(unobservable.syncState, "unobservable");
        assert.equal(unobservable.unobservableReason, "execution_not_leased");
        assert.equal(unobservable.blobSha256, null, "no digest may describe content this read did not observe");
        assert.equal(unobservable.size, null);
        assert.equal(unobservable.bytes, null);
        assert.equal(unobservable.body, "");
        assert.equal(unobservable.execution, null);

        const foreign = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId: "execution-somebody-else",
        })) as DocumentRead;
        assert.equal(foreign.source, "unobservable");
        assert.equal(foreign.syncState, "unobservable");
        assert.equal(foreign.unobservableReason, "execution_not_found");
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("a missing authored copy is unobservable, not a clean workspace", async () => {
      const fixture = await startTaskWithTwoCuts();
      try {
        rmSync(fixture.planPath);
        const canonical = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
        })) as DocumentRead;
        assert.equal(canonical.source, "canonical");
        assert.equal(canonical.body, fixture.v1Body);
        assert.equal(canonical.blobSha256, sha256Text(fixture.v1Body));
        assert.equal(canonical.worktreeBody, null);
        // The legacy boolean cannot tell "same bytes" from "no file to compare"; the explicit state can.
        assert.equal(canonical.uncommitted, false);
        assert.equal(canonical.syncState, "unobservable");
        assert.equal(canonical.unobservableReason, "authored_copy_not_observed");

        const authored = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "authored-copy",
        })) as DocumentRead;
        assert.equal(authored.source, "unobservable");
        assert.equal(authored.syncState, "unobservable");
        assert.equal(authored.unobservableReason, "authored_copy_not_observed");
        assert.equal(authored.blobSha256, null);
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("a remote lease never relabels the center's local worktree as its observation", async () => {
      const remoteBinding: RepoCellBinding = withPolicyGroup(
        { actor, source: { kind: "node" as const, nodeId: "edge-remote" } },
        "admin",
      );
      const fixture = await startTaskWithTwoCuts({ startBinding: remoteBinding });
      try {
        // The center still has a materialized worktree with a V2 copy from this fixture; the lease,
        // however, belongs to edge-remote. That local copy cannot be presented as edge-remote's view.
        const observed = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(observed.source, "unobservable");
        assert.equal(observed.syncState, "unobservable");
        assert.equal(observed.unobservableReason, "execution_owner_not_local");
        assert.equal(observed.body, "");
        assert.equal(observed.blobSha256, null);
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("a stale or missing worktree execution marker is unobservable", async () => {
      const fixture = await startTaskWithTwoCuts();
      try {
        const worktree = worktreeRoots(fixture.rootDir).find(
          (root) =>
            root !== fixture.rootDir && existsSync(path.join(root, "harness", fixture.packagePath, "task_plan.md")),
        );
        assert.ok(worktree, "the fixture must have a materialized execution worktree");
        assert.equal(readTaskWorktreeExecutionBinding(worktree, executionId).binding?.executionId, executionId);

        const markerPath = taskWorktreeExecutionBindingPath(worktree, executionId);
        writeFileSync(
          markerPath,
          JSON.stringify({
            schema: "task-worktree-execution-binding/v2",
            taskId,
            executionId,
            acquiredRevision: 0,
            boundAt: new Date().toISOString(),
          }),
        );
        const stale = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(stale.source, "unobservable");
        assert.equal(stale.unobservableReason, "execution_workspace_stale_marker");
        assert.equal(stale.body, "");

        // Old node-local markers cannot be reinterpreted as acquisition proof after an upgrade.
        const lease = (await fixture.cell.read("repo.tasks.list")).rows.find((row) => row.taskId === taskId)?.snapshot
          .lease;
        writeFileSync(
          markerPath,
          JSON.stringify({
            schema: "task-worktree-execution-binding/v1",
            taskId,
            executionId,
            leaseVersion: lease?.version,
            boundAt: new Date().toISOString(),
          }),
        );
        const legacy = await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        });
        assert.equal(legacy.source, "unobservable");
        assert.equal(legacy.unobservableReason, "execution_workspace_marker_invalid");

        writeFileSync(markerPath, '{"schema":"task-worktree-execution-binding/v1","taskId":');
        const corrupt = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(corrupt.source, "unobservable");
        assert.equal(corrupt.unobservableReason, "execution_workspace_marker_invalid");

        rmSync(markerPath);
        const missing = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(missing.source, "unobservable");
        assert.equal(missing.unobservableReason, "execution_workspace_unbound");
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("a rejected competing start cannot overwrite the holder's marker", async () => {
      const fixture = await startTaskWithTwoCuts();
      try {
        const rejected = await fixture.cell
          .run({ kind: "task-start", taskId, executionId: "execution-competing" }, fixture.binding)
          .catch((error: unknown) => ({ outcome: "threw", message: String(error) }) as const);
        assert.notEqual(rejected.outcome, "applied", "the second start must be rejected while A holds the lease");
        const worktree = worktreeRoots(fixture.rootDir).find(
          (root) =>
            root !== fixture.rootDir && existsSync(path.join(root, "harness", fixture.packagePath, "task_plan.md")),
        );
        assert.ok(worktree, "the fixture must have a materialized execution worktree");
        assert.equal(
          existsSync(taskWorktreeExecutionBindingPath(worktree, "execution-competing")),
          false,
          "a rejected start must not publish a marker for its execution id",
        );

        const observed = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(observed.source, "execution", "the rejected competing start must not unbind execution A");
        assert.equal(observed.body, fixture.v2Body);
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    // Close the RepoCell writer before calling the actual lifecycle renewal service, then reopen it.
    // No renewal RPC exists; this exercises canonical lease_renewed acceptance/replay without a second writer.
    async function renewFixtureLease(fixture: Awaited<ReturnType<typeof startTaskWithTwoCuts>>) {
      await fixture.cell.close();
      const repoId = workspaceId("task-doc-sources"),
        fence = fixtureFence(repoId, fixture.rootDir, path.join(fixture.rootDir, ".harness", "fixture-writer-epochs")),
        store = makeTaskEventStore({ repoId, rootDir: fixture.rootDir, writerFence: () => fence }),
        projection = makeTaskProjection({ rootDir: fixture.rootDir, eventStore: store });
      try {
        const service = makeTaskLifecycleService({ eventStore: store, projection }),
          before = projection.currentLease(taskId),
          beforeInterval = projection.readLatestLeaseInterval(taskId);
        assert.ok(before, "renewal requires the started lease");
        const revision = store.read().revision + 1,
          renewed = await service.renewLease({
            taskId,
            executionId,
            actor,
            source: "local",
            expectedVersion: before.version,
            expiresAt: new Date(Date.now() + before.ttlMs).toISOString(),
            opId: "op-document-source-renew",
            eventId: "event-document-source-renew",
            workspaceRevision: revision,
            occurredAt: new Date().toISOString(),
          });
        assert.equal(renewed.version, before.version + 1);
        assert.equal(store.readTaskEvent("op-document-source-renew")?.type, "lease_renewed");
        const interval = projection.readLatestLeaseInterval(taskId);
        assert.ok(interval);
        assert.equal(interval.releasedRevision, null);
        assert.equal(
          interval.acquiredRevision,
          beforeInterval?.acquiredRevision,
          "renewal preserves acquisition identity",
        );
        return { before, renewed, acquiredRevision: interval.acquiredRevision };
      } finally {
        projection.close();
        await store.drain();
        fixture.cell = await openRepoCell({ repoId, rootDir: canonicalRoot(fixture.rootDir), ownerId: repoId });
      }
    }

    test("same-holder renewal preserves execution document observation without republishing its marker", async () => {
      const fixture = await startTaskWithTwoCuts();
      try {
        const markerPath = taskWorktreeExecutionBindingPath(executionWorktree(fixture), executionId),
          marker = readFileSync(markerPath, "utf8"),
          initial = await fixture.cell.read("repo.tasks.document.read", {
            taskId,
            path: "task_plan.md",
            view: "execution",
            executionId,
          });
        assert.equal(initial.source, "execution");
        const { renewed } = await renewFixtureLease(fixture);
        assert.equal(readFileSync(markerPath, "utf8"), marker, "renewal must keep the original workspace proof");
        const observed = await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        });
        assert.equal(observed.source, "execution", "an effective same-holder renewal must remain observable");
        assert.equal(observed.body, fixture.v2Body);
        assert.equal(observed.blobSha256, sha256Text(fixture.v2Body));
        assert.equal(
          observed.execution?.leaseVersion,
          renewed.version,
          "the response still reports current CAS version",
        );
        assert.equal(observed.execution?.leaseExpiresAt, renewed.expiresAt);
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("renewal followed by release and failed same-execution re-entry rejects the old marker", async (t) => {
      const fixture = await startFaultFixture(t);
      try {
        const worktree = executionWorktree(fixture),
          markerPath = taskWorktreeExecutionBindingPath(worktree, executionId),
          marker = readFileSync(markerPath, "utf8");
        await renewFixtureLease(fixture);
        const released = await fixture.cell.run({ kind: "task-release", taskId }, fixture.binding);
        assert.equal(released.outcome, "applied", JSON.stringify(released));
        writeFileSync(fixture.control, JSON.stringify({ kind: "checkout", target: worktree }));
        const restarted = await fixture.cell.run({ kind: "task-start", taskId, executionId }, fixture.binding);
        rmSync(fixture.control);
        assert.equal(restarted.outcome, "applied", JSON.stringify(restarted));
        assert.equal(readFileSync(fixture.hit, "utf8"), "checkout");
        assert.equal(readFileSync(markerPath, "utf8"), marker);
        const observed = await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        });
        assert.equal(observed.source, "unobservable");
        assert.equal(observed.unobservableReason, "execution_workspace_stale_marker");
        assert.equal(observed.body, "");
        assert.equal(observed.execution, null);
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("a same-execution re-entry publishes a marker for the new lease generation", async () => {
      const fixture = await startTaskWithTwoCuts();
      try {
        const before = (await fixture.cell.read("repo.tasks.list")).rows.find(
          (candidate) => candidate.taskId === taskId,
        );
        const firstLease = before?.snapshot.lease,
          firstMarker = readTaskWorktreeExecutionBinding(executionWorktree(fixture), executionId).binding;
        assert.ok(firstLease, "the fixture must hold a lease");
        const released = await fixture.cell.run({ kind: "task-release", taskId }, fixture.binding);
        assert.equal(released.outcome, "applied", JSON.stringify(released));
        const restarted = await fixture.cell.run({ kind: "task-start", taskId, executionId }, fixture.binding);
        assert.equal(restarted.outcome, "applied", JSON.stringify(restarted));
        const after = (await fixture.cell.read("repo.tasks.list")).rows.find(
          (candidate) => candidate.taskId === taskId,
        );
        assert.notEqual(after?.snapshot.lease?.version, firstLease.version, "the new lease must have a new generation");

        const worktree = worktreeRoots(fixture.rootDir).find(
          (root) =>
            root !== fixture.rootDir && existsSync(path.join(root, "harness", fixture.packagePath, "task_plan.md")),
        );
        assert.ok(worktree, "the fixture must have a materialized execution worktree");
        const marker = readTaskWorktreeExecutionBinding(worktree, executionId).binding;
        assert.ok(marker);
        assert.ok(firstMarker);
        assert.ok(marker.acquiredRevision > firstMarker.acquiredRevision, "re-entry changes the acquisition revision");

        const observed = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(observed.source, "execution");
        assert.equal(observed.execution?.leaseVersion, after?.snapshot.lease?.version);
        assert.equal(observed.body, fixture.v2Body);
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("public execution read rejects re-entry after reading A marker and before reading B bytes", async (t) => {
      const barrier = new Int32Array(new SharedArrayBuffer(4));
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      const fixture = await startTaskWithTwoCuts({
        beforeOpen() {
          // Pause only real reader workers, after readFileSync has copied marker A. The SQLite A
          // session stays open while the independent writer releases A and accepts re-entry B.
          const preload = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { workerData } from "node:worker_threads";
    const barrier = new Int32Array(workerData.documentReadBarrier);
    const nativeRead = fs.readFileSync;
    fs.readFileSync = function(...args) {
      const bytes = nativeRead(...args);
      if (String(args[0]).endsWith(${JSON.stringify(`${Buffer.from(executionId).toString("base64url")}.json`)}) &&
          Atomics.compareExchange(barrier, 0, 1, 2) === 1) {
        Atomics.notify(barrier, 0);
        while (Atomics.load(barrier, 0) === 2) Atomics.wait(barrier, 0, 2);
      }
      return bytes;
    };
    syncBuiltinESMExports();
    `;
          const NativeWorker = threads.Worker;
          t.mock.method(
            threads,
            "Worker",
            class extends NativeWorker {
              constructor(filename: string | URL, options: WorkerOptions = {}) {
                const reader =
                  String(filename).includes("repo-reader-worker.") && options.workerData?.role === "reader";
                super(
                  filename,
                  reader
                    ? {
                        ...options,
                        workerData: { ...options.workerData, documentReadBarrier: barrier.buffer },
                        execArgv: [
                          ...(options.execArgv ?? []),
                          "--import",
                          `data:text/javascript,${encodeURIComponent(preload)}`,
                        ],
                      }
                    : options,
                );
              }
            },
          );
          syncBuiltinESMExports();
        },
      });
      let pending: ReturnType<typeof fixture.cell.read> | undefined;
      try {
        const worktree = executionWorktree(fixture),
          markerA = readTaskWorktreeExecutionBinding(worktree, executionId).binding,
          leaseA = (await fixture.cell.read("repo.tasks.list")).rows.find((row) => row.taskId === taskId)?.snapshot
            .lease;
        assert.ok(markerA);
        assert.ok(leaseA);
        Atomics.store(barrier, 0, 1);
        pending = fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        });
        await Promise.race([
          (async () => {
            while (Atomics.load(barrier, 0) === 1) await Atomics.waitAsync(barrier, 0, 1).value;
            assert.equal(Atomics.load(barrier, 0), 2, "public reader must pause with A marker copied");
          })(),
          pending.then(() => assert.fail("public read finished without reaching marker A pause")),
        ]);
        assert.equal((await fixture.cell.run({ kind: "task-release", taskId }, fixture.binding)).outcome, "applied");
        const restarted = await fixture.cell.run({ kind: "task-start", taskId, executionId }, fixture.binding);
        assert.equal(restarted.outcome, "applied", JSON.stringify(restarted));
        const markerB = readTaskWorktreeExecutionBinding(worktree, executionId).binding,
          leaseB = (await fixture.cell.read("repo.tasks.list")).rows.find((row) => row.taskId === taskId)?.snapshot
            .lease,
          bodyB = `${fixture.v2Body}\nNew acquisition B.\n`;
        assert.ok(markerB);
        assert.ok(leaseB);
        assert.notEqual(leaseB.version, leaseA.version);
        assert.ok(markerB.acquiredRevision > markerA.acquiredRevision, "re-entry must advance the acquisition");
        writeFileSync(path.join(worktree, "harness", fixture.packagePath, "task_plan.md"), bodyB);
        Atomics.store(barrier, 0, 3);
        Atomics.notify(barrier, 0);
        const observed = (await pending) as DocumentRead;
        assert.equal(observed.source, "unobservable", "B bytes must never carry A's released lease");
        assert.equal(observed.unobservableReason, "execution_workspace_stale_marker");
        assert.equal(observed.body, "");
        assert.equal(observed.execution, null);
        assert.equal(observed.blobSha256, null);
        assert.equal(observed.bytes, null);
        assert.equal(observed.size, null);

        const fresh = await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        });
        assert.equal(fresh.source, "execution");
        assert.equal(fresh.body, bodyB);
        assert.equal(fresh.blobSha256, sha256Text(bodyB));
        assert.equal(fresh.execution?.executionId, executionId);
        assert.equal(fresh.execution?.leaseVersion, leaseB.version);
        assert.equal(fresh.execution?.leaseExpiresAt, leaseB.expiresAt);
      } finally {
        Atomics.store(barrier, 0, 3);
        Atomics.notify(barrier, 0);
        await pending;
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("a same-execution checkout failure cannot reuse the previous lease's marker", async (t) => {
      const fixture = await startFaultFixture(t);
      try {
        const worktree = executionWorktree(fixture),
          markerPath = taskWorktreeExecutionBindingPath(worktree, executionId),
          previousMarker = readFileSync(markerPath, "utf8");
        const released = await fixture.cell.run({ kind: "task-release", taskId }, fixture.binding);
        assert.equal(released.outcome, "applied", JSON.stringify(released));
        writeFileSync(fixture.control, JSON.stringify({ kind: "checkout", target: worktree }));
        const restarted = await fixture.cell.run({ kind: "task-start", taskId, executionId }, fixture.binding);
        rmSync(fixture.control);
        assert.equal(readFileSync(fixture.hit, "utf8"), "checkout", "the writer must hit the real checkout failure");
        assert.equal(restarted.outcome, "applied", JSON.stringify(restarted));
        assert.match(String(restarted.warnings?.join("\n")), /injected checkout failure/u);
        assert.equal(readFileSync(markerPath, "utf8"), previousMarker, "the old proof is still on disk");
        const observed = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(observed.source, "unobservable");
        assert.equal(observed.unobservableReason, "execution_workspace_stale_marker");
        assert.equal(observed.body, "");
        assert.equal(observed.blobSha256, null);
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    test("a failed marker write cannot publish even complete new bytes over the old proof", async (t) => {
      const fixture = await startFaultFixture(t);
      try {
        const worktree = executionWorktree(fixture),
          markerPath = taskWorktreeExecutionBindingPath(worktree, executionId),
          previousMarker = readFileSync(markerPath, "utf8"),
          markerDirectory = path.dirname(markerPath);
        const released = await fixture.cell.run({ kind: "task-release", taskId }, fixture.binding);
        assert.equal(released.outcome, "applied", JSON.stringify(released));
        // A failed write can have written all bytes. Only a separate successful rename may publish proof.
        writeFileSync(fixture.control, JSON.stringify({ kind: "write", target: markerDirectory }));
        const restarted = await fixture.cell.run({ kind: "task-start", taskId, executionId }, fixture.binding);
        rmSync(fixture.control);
        assert.equal(readFileSync(fixture.hit, "utf8"), "write", "the writer must hit the marker write failure");
        assert.equal(restarted.outcome, "applied", "the committed start must not be reported as rejected");
        assert.match(String(restarted.warnings?.join("\n")), /execution marker was not written/u);
        const observed = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(observed.source, "unobservable", "failed marker publication cannot be trusted");
        assert.equal(observed.unobservableReason, "execution_workspace_stale_marker");
        assert.equal(observed.body, "");
        assert.equal(observed.execution, null);
        assert.equal(readFileSync(markerPath, "utf8"), previousMarker, "the previous generation stays intact");
        assert.deepEqual(readdirSync(markerDirectory), [path.basename(markerPath)], "temporary proof is cleaned up");
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    /** Inject inside the real RepoCell writer, as runtime-observation-fault's worker preload does. */
    async function startFaultFixture(t: TestContext) {
      let control = "",
        hit = "";
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      const fixture = await startTaskWithTwoCuts({
        beforeOpen(root) {
          control = path.join(root, ".harness", "marker-test-fault.json");
          hit = path.join(root, ".harness", "marker-test-fault-hit");
          const preload = `
    import fs from "node:fs";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const nativeExists = fs.existsSync, nativeWrite = fs.writeFileSync;
    function fail(kind, target) {
      if (!nativeExists(${JSON.stringify(control)})) return;
      const fault = JSON.parse(fs.readFileSync(${JSON.stringify(control)}, "utf8"));
      if (fault.kind === kind && String(target) === fault.target) {
        nativeWrite(${JSON.stringify(hit)}, kind);
        throw new Error("injected " + kind + " failure");
      }
    }
    fs.existsSync = function(target) { fail("checkout", target); return nativeExists(target); };
    fs.writeFileSync = function(...args) {
      nativeWrite(...args);
      fail("write", path.dirname(String(args[0])));
    };
    syncBuiltinESMExports();
    `;
          const NativeWorker = threads.Worker;
          t.mock.method(
            threads,
            "Worker",
            class extends NativeWorker {
              constructor(filename: string | URL, options: WorkerOptions = {}) {
                const orchestration = String(filename).includes("repo-orchestration-worker.");
                super(
                  filename,
                  orchestration
                    ? {
                        ...options,
                        execArgv: [
                          ...(options.execArgv ?? []),
                          "--import",
                          `data:text/javascript,${encodeURIComponent(preload)}`,
                        ],
                      }
                    : options,
                );
              }
            },
          );
          syncBuiltinESMExports();
        },
      });
      return { ...fixture, control, hit };
    }

    function executionWorktree(fixture: { readonly rootDir: string; readonly packagePath: string }): string {
      const worktree = worktreeRoots(fixture.rootDir).find(
        (root) =>
          root !== fixture.rootDir && existsSync(path.join(root, "harness", fixture.packagePath, "task_plan.md")),
      );
      assert.ok(worktree, "the fixture must have a materialized execution worktree");
      return worktree;
    }

    test("a marker write failure keeps the applied start and leaves observation unobservable", async () => {
      const fixture = await startTaskWithTwoCuts();
      try {
        const released = await fixture.cell.run({ kind: "task-release", taskId }, fixture.binding);
        assert.equal(released.outcome, "applied", JSON.stringify(released));
        const worktree = worktreeRoots(fixture.rootDir).find(
          (root) =>
            root !== fixture.rootDir && existsSync(path.join(root, "harness", fixture.packagePath, "task_plan.md")),
        );
        assert.ok(worktree, "the fixture must have a materialized execution worktree");
        const markerPath = taskWorktreeExecutionBindingPath(worktree, executionId);
        rmSync(markerPath);
        mkdirSync(markerPath);

        // Rejoin the same execution after release: the lifecycle start applies, but the marker write fails.
        const outcome = (await fixture.cell.run({ kind: "task-start", taskId, executionId }, fixture.binding)) as {
          readonly outcome: string;
          readonly warnings?: readonly string[];
        };
        assert.equal(outcome.outcome, "applied", "the committed start must not be reported as rejected");
        assert.match(
          String(outcome.warnings?.join("\n") ?? ""),
          /execution marker was not written/iu,
          "the receipt must carry the marker failure as a warning",
        );
        const row = (await fixture.cell.read("repo.tasks.list")).rows.find((candidate) => candidate.taskId === taskId);
        assert.notEqual(row?.snapshot.lease, null, "the applied start keeps its lease");

        const observed = (await fixture.cell.read("repo.tasks.document.read", {
          taskId,
          path: "task_plan.md",
          view: "execution",
          executionId,
        })) as DocumentRead;
        assert.equal(observed.source, "unobservable");
        assert.equal(observed.body, "");
      } finally {
        await fixture.cell.close();
        removeTempRepository(fixture.rootDir);
      }
    });

    function worktreeRoots(rootDir: string): readonly string[] {
      return execFileSync("git", ["-C", rootDir, "worktree", "list", "--porcelain"], { encoding: "utf8" })
        .split(/\r?\n/u)
        .filter((line) => line.startsWith("worktree "))
        .map((line) => canonicalRoot(line.slice("worktree ".length).trim()));
    }
  });

  describe("task-raw-artifact-consumer-read", () => {
    const actor = { principal: { personId: "person-owner" }, executor: { kind: "agent", id: "codex" } } as const,
      RAW_MEDIA_TYPE = "application/octet-stream";

    // Byte sequences no UTF-8 decoder accepts, at the real names a task produces them under.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x0a]),
      pdf = Buffer.concat([
        Buffer.from("%PDF-1.7\n"),
        Buffer.from([0xff, 0xd8, 0x00, 0x1a, 0x80]),
        Buffer.from("\n%%EOF"),
      ]),
      log = Buffer.concat([Buffer.from("2026-09-09 dispatch "), Buffer.from([0x80]), Buffer.from(" 报告\n")]),
      json = Buffer.from(JSON.stringify({ verdict: "green", 报告: "ok" }, null, 2), "utf8");

    interface DocumentRead {
      readonly status: string;
      readonly body: string;
      readonly source: string;
      readonly syncState: string;
      readonly blobSha256: string | null;
      readonly contentKind: string;
      readonly mediaType: string | null;
      readonly size: number | null;
      readonly bytes: string | null;
      readonly repositoryPath: string;
      readonly worktreeBody: string | null;
      readonly uncommitted: boolean;
      readonly canonicalVersion: { readonly blobSha256: string } | null;
    }

    interface DocumentRow {
      readonly path: string;
      readonly blobSha256: string;
      readonly size: number;
      readonly mediaType: string;
      readonly uncommitted: boolean;
    }

    test("raw task artifacts read back with true metadata and canonical bytes, never as an empty document", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-raw-consumer-"));
      initRepo(rootDir);
      const repoId = workspaceId("raw-consumer"),
        cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "raw-consumer" }),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const created = (await cell.run(
          { kind: "task-create", taskId: "task-consumer", title: "Consumer" },
          binding,
        )) as Record<string, unknown>;
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        const packagePath = String(created.packagePath),
          cases = [
            { source: "verdict.json", destination: "verdict.json", bytes: json, mediaType: "application/json" },
            { source: "dispatch.log", destination: "logs/dispatch.log", bytes: log, mediaType: RAW_MEDIA_TYPE },
            { source: "logo.png", destination: "screenshots/logo.png", bytes: png, mediaType: RAW_MEDIA_TYPE },
            { source: "dossier.pdf", destination: "reports/dossier.pdf", bytes: pdf, mediaType: RAW_MEDIA_TYPE },
          ];
        for (const { source, destination, bytes } of cases) {
          writeFileSync(path.join(rootDir, source), bytes);
          const added = (await cell.run(
            { kind: "task-artifact-add", taskId: "task-consumer", source, destination },
            binding,
          )) as Record<string, unknown>;
          assert.equal(added.outcome, "applied", `${destination}: ${JSON.stringify(added)}`);
          await waitForFixturePublication(cell, String(added.opId), binding);
        }

        // 1. The list a file tree is built from: every artifact keeps its real name, and its row states
        //    the media type, byte length and digest of the bytes that were accepted.
        const listed = (await cell.read("repo.tasks.documents.list", { taskId: "task-consumer" })) as {
          readonly documents: readonly DocumentRow[];
        };
        for (const { destination, bytes, mediaType } of cases) {
          const row = listed.documents.find((candidate) => candidate.path === `artifacts/${destination}`);
          assert.ok(row, `${destination}: missing from the task document list`);
          assert.deepEqual(
            [row.mediaType, row.size, row.blobSha256, row.uncommitted],
            [mediaType, bytes.byteLength, sha256Bytes(bytes), false],
            `${destination}: the list row must state the real content facts`,
          );
        }

        // 2. The read a document surface calls. A raw artifact answers binary + canonical bytes; the JSON
        //    artifact is untouched text. Every result is checked against the real wire contract.
        for (const { destination, bytes, mediaType } of cases) {
          const raw = mediaType === RAW_MEDIA_TYPE,
            read = (await cell.read("repo.tasks.document.read", {
              taskId: "task-consumer",
              path: `artifacts/${destination}`,
            })) as DocumentRead;
          serializeDaemonDocumentRead(read);
          assert.equal(read.status, "ready", `${destination}: projection not ready`);
          assert.deepEqual(
            [read.contentKind, read.mediaType, read.size, read.blobSha256],
            [
              raw ? "binary" : "text",
              raw
                ? (
                    {
                      "screenshots/logo.png": "image/png",
                      "reports/dossier.pdf": "application/pdf",
                      "logs/dispatch.log": RAW_MEDIA_TYPE,
                    } as Record<string, string>
                  )[destination]
                : mediaType,
              bytes.byteLength,
              sha256Bytes(bytes),
            ],
            `${destination}: content facts`,
          );
          assert.equal(
            read.repositoryPath,
            `harness/${packagePath}/artifacts/${destination}`,
            `${destination}: the read must name where its bytes materialize`,
          );
          if (!raw) {
            // The text reader is unchanged: same body, same live worktree view.
            assert.equal(read.body, bytes.toString("utf8"), `${destination}: text body`);
            assert.equal(read.worktreeBody, bytes.toString("utf8"), `${destination}: text worktree body`);
            assert.equal(read.bytes, null, `${destination}: a text document carries no byte channel`);
            continue;
          }
          // The defect this test exists for: an empty body must never be the whole answer for a binary
          // document. It is empty *and* declared binary *and* accompanied by the canonical bytes.
          assert.equal(read.body, "", `${destination}: a binary document has no text body`);
          assert.notEqual(read.contentKind, "text", `${destination}: an empty body must not read as empty text`);
          assert.equal(read.worktreeBody, null, `${destination}: binary bytes must not be coerced into a string`);
          assert.ok(read.bytes !== null, `${destination}: the canonical bytes must be readable`);
          assert.deepEqual(
            Buffer.from(read.bytes, "base64"),
            bytes,
            `${destination}: the read returns the original bytes, unmodified`,
          );
        }

        // 3. Same bytes in the ledger Git cut, and the same read after the working copy is destroyed and
        //    rebuilt: the read source is the canonical content object, not the file on disk.
        for (const { destination, bytes } of cases)
          assert.deepEqual(
            gitBytes(rootDir, `harness/${packagePath}/artifacts/${destination}`),
            bytes,
            `${destination}: the ledger Git cut holds the same bytes`,
          );
        removeTempRepository(path.join(rootDir, "harness", "tasks"));
        const beforeRestore = (await cell.read("repo.tasks.document.read", {
          taskId: "task-consumer",
          path: "artifacts/reports/dossier.pdf",
        })) as DocumentRead;
        assert.deepEqual(
          Buffer.from(String(beforeRestore.bytes), "base64"),
          pdf,
          "the canonical bytes survive the working copy being deleted",
        );
        assert.equal(beforeRestore.worktreeBody, null);
        assert.equal((await cell.run({ kind: "doc-materialize", paths: [], all: true }, binding)).outcome, "applied");
        for (const { destination, bytes, mediaType } of cases) {
          const read = (await cell.read("repo.tasks.document.read", {
            taskId: "task-consumer",
            path: `artifacts/${destination}`,
          })) as DocumentRead;
          assert.deepEqual(
            [read.contentKind, read.mediaType, read.size, read.uncommitted],
            [
              mediaType === RAW_MEDIA_TYPE ? "binary" : "text",
              mediaType === RAW_MEDIA_TYPE
                ? (
                    {
                      "screenshots/logo.png": "image/png",
                      "reports/dossier.pdf": "application/pdf",
                      "logs/dispatch.log": RAW_MEDIA_TYPE,
                    } as Record<string, string>
                  )[destination]
                : mediaType,
              bytes.byteLength,
              false,
            ],
            `${destination}: rebuild keeps the same content facts`,
          );
          assert.deepEqual(
            readFileSync(path.join(rootDir, "harness", packagePath, "artifacts", ...destination.split("/"))),
            bytes,
            `${destination}: rebuild reproduces the original bytes`,
          );
        }
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("a binary file in a task's artifacts tree is listed and routed, not hidden from the reader", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-raw-consumer-worktree-"));
      initRepo(rootDir);
      const repoId = workspaceId("raw-consumer-wt"),
        cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "raw-consumer-wt" }),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const created = (await cell.run(
          { kind: "task-create", taskId: "task-loose", title: "Loose" },
          binding,
        )) as Record<string, unknown>;
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        await waitForFixturePublication(cell, created.opId, binding);
        const packagePath = String(created.packagePath),
          artifacts = path.join(rootDir, "harness", packagePath, "artifacts");
        mkdirSync(artifacts, { recursive: true });
        writeFileSync(path.join(artifacts, "capture.png"), png);

        const listed = (await cell.read("repo.tasks.documents.list", { taskId: "task-loose" })) as {
          readonly documents: readonly DocumentRow[];
        };
        const row = listed.documents.find((candidate) => candidate.path === "artifacts/capture.png");
        assert.ok(row, "a binary output sitting in artifacts/ must be visible, not silently dropped");
        assert.deepEqual(
          [row.mediaType, row.size, row.blobSha256, row.uncommitted],
          [RAW_MEDIA_TYPE, png.byteLength, sha256Bytes(png), true],
          "the row states what the file is and that it is not committed",
        );

        const read = (await cell.read("repo.tasks.document.read", {
          taskId: "task-loose",
          path: "artifacts/capture.png",
        })) as DocumentRead;
        serializeDaemonDocumentRead(read);
        assert.deepEqual(
          [read.contentKind, read.body, read.worktreeBody, read.bytes === null, read.blobSha256, read.uncommitted],
          ["binary", "", null, false, sha256Bytes(png), true],
          "an unpublished binary is declared binary with its authorized worktree bytes and that copy's digest",
        );
        assert.equal(read.source, "authored-copy");
        assert.equal(read.syncState, "unsynced");
        assert.equal(read.canonicalVersion, null, "there is no accepted cut to compare against");
        assert.deepEqual(
          Buffer.from(String(read.bytes), "base64"),
          png,
          "unpublished worktree bytes remain unmodified",
        );
        assert.deepEqual([read.mediaType, read.size], ["image/png", png.byteLength]);
        assert.equal(read.repositoryPath, `harness/${packagePath}/artifacts/capture.png`);

        const strictCanonical = (await cell.read("repo.tasks.document.read", {
          taskId: "task-loose",
          path: "artifacts/capture.png",
          view: "canonical",
        })) as DocumentRead;
        serializeDaemonDocumentRead(strictCanonical);
        assert.deepEqual(
          [
            strictCanonical.source,
            strictCanonical.syncState,
            strictCanonical.unobservableReason,
            strictCanonical.bytes,
          ],
          ["unobservable", "unobservable", "document_not_observed", null],
          "an explicit canonical read never falls back to the authored binary",
        );
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    test("an edited canonical binary serves the live worktree bytes with that copy's own digest", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-raw-consumer-live-"));
      initRepo(rootDir);
      const repoId = workspaceId("raw-consumer-live"),
        cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "raw-consumer-live" }),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      try {
        const created = (await cell.run(
          { kind: "task-create", taskId: "task-live", title: "Live" },
          binding,
        )) as Record<string, unknown>;
        await waitForFixturePublication(cell, String(created.opId), binding);
        const packagePath = String(created.packagePath),
          source = path.join(rootDir, "live.png");
        writeFileSync(source, png);
        const added = (await cell.run(
          { kind: "task-artifact-add", taskId: "task-live", source: "live.png", destination: "live.png" },
          binding,
        )) as Record<string, unknown>;
        await waitForFixturePublication(cell, String(added.opId), binding);
        const target = path.join(rootDir, "harness", packagePath, "artifacts", "live.png"),
          edited = Buffer.concat([png, Buffer.from([0x01, 0x02])]);
        writeFileSync(target, edited);
        const read = (await cell.read("repo.tasks.document.read", {
          taskId: "task-live",
          path: "artifacts/live.png",
        })) as DocumentRead;
        assert.equal(read.uncommitted, true);
        assert.equal(read.source, "authored-copy", "the returned bytes are the live copy, so the source says so");
        assert.equal(read.syncState, "unsynced");
        assert.deepEqual(Buffer.from(String(read.bytes), "base64"), edited);
        assert.equal(read.blobSha256, sha256Bytes(edited), "the digest belongs to the bytes returned");
        assert.equal(read.size, edited.byteLength);
        assert.equal(
          read.canonicalVersion?.blobSha256,
          sha256Bytes(png),
          "the accepted cut is still reported separately",
        );

        const strictCanonical = (await cell.read("repo.tasks.document.read", {
          taskId: "task-live",
          path: "artifacts/live.png",
          view: "canonical",
        })) as DocumentRead;
        assert.equal(strictCanonical.source, "canonical");
        assert.equal(strictCanonical.syncState, "unsynced");
        assert.deepEqual(
          Buffer.from(String(strictCanonical.bytes), "base64"),
          png,
          "an explicit canonical read returns the accepted V1 bytes, not the live V2 copy",
        );
        assert.equal(strictCanonical.blobSha256, sha256Bytes(png));
        assert.equal(strictCanonical.size, png.byteLength);
        assert.equal(strictCanonical.worktreeBody, null);
      } finally {
        await cell.close();
        removeTempRepository(rootDir);
      }
    });

    function gitBytes(rootDir: string, target: string): Buffer {
      return execFileSync("git", ["-C", rootDir, "show", `HEAD:${target}`], { maxBuffer: 64 * 1024 * 1024 });
    }
    function initRepo(rootDir: string): void {
      cloneGoldenGitRepo(rootDir, { variant: "basic" });
    }
  });
});

describe("task-core-query-pg.integration.test.ts", () => {
  const makeTaskEventStore = __s1_makeTaskEventStore;

  const taskId = "task_stateless_core";

  test("PostgreSQL list and show stay identical when checkout probes are omitted", async () => {
    const fixture = await pgRuntimeFixture();
    const rootDir = join(fixture.root, "workspace");
    mkdirSync(rootDir, { recursive: true });
    initRepo(rootDir);
    const repoId = "stateless-task-core";
    const storage = {
      backend: "postgres" as const,
      connectionString: fixture.connectionString,
      materialize: false,
      scope: { tenantId: "tenant", projectId: "project", readers: [], policyEpoch: 0 },
    };
    const pgStore = makeTaskEventStore({ repoId, rootDir, storage });
    const reader = makeTaskProjectionReader({ repoId, storage });
    try {
      const edge = { kind: "node", nodeId: "node-edge-a" } as const;
      for (const original of lifecycleFixture({ taskId, executionId: "execution-core" }).events) {
        const event = { ...original, source: edge };
        pgStore.append({ event, plan: taskLifecycleWritePlan(event), blobs: [] });
      }
      const show = (ports: TaskCoreQueryPorts) =>
        reader.withSession((projection) =>
          taskShowFromProjection(rootDir, projection, taskId, undefined, undefined, "include_done", ports, {}),
        );
      const absent = show({});
      const explicit = show({
        linkedWorktree: () => false,
        taskPlanPresent: () => false,
        readWorktreeSetupSucceeded: () => null,
      });
      assert.deepEqual(absent, explicit);
      assert.equal(absent.outcome, "applied");
      const evidence = JSON.parse(absent.evidence) as { workspace?: { kind?: string; state?: string } };
      if (evidence.workspace?.kind === "worktree") assert.notEqual(evidence.workspace.state, "materialized");
      const codedError = (code: string, message: string) => Object.assign(new Error(message), { code });
      const [listed, listedAgain] = reader.withSession((projection) => {
        const reads = {
          readTaskIndex: projection.readTaskIndex.bind(projection),
          readTaskChildCounts: projection.readTaskChildCounts.bind(projection),
          rootThreshold: 4,
        };
        return [taskListPayload(reads, {}, {}, codedError), taskListPayload(reads, {}, {}, codedError)] as const;
      });
      assert.deepEqual(listed.payload, listedAgain.payload);
      assert.equal(listed.payload.schema, "task-list/v2");
      assert.equal(
        listed.read.rows.some((row) => row.taskId === taskId),
        true,
      );
    } finally {
      reader.close();
      await pgStore.drain();
      await fixture.pool.end();
      await fixture.close();
    }
  });
});

describe("task-surface-query.integration.test.ts", () => {
  test(
    "wide task reads keep byte-identical unparameterized results and serve narrow pages through the cell",
    taskSurfaceQueryCases.case_01,
  );
  test(
    "fact surface serves controlled types, GUI vocabulary, reclassify, and show without the retired search ingress",
    taskSurfaceQueryCases.case_02,
  );
  test(
    "task read surfaces, dry-runs, idempotency, structured input, and supersede facade stay closed",
    taskSurfaceQueryCases.case_03,
  );
  test(
    "a lapsed lease stays readable through task show and releasable through task release",
    taskSurfaceQueryCases.case_04,
  );
  test(
    "a released round is re-enterable by its own execution and still refuses a second one",
    taskSurfaceQueryCases.case_05,
  );
  test(
    "read commands report projection readiness instead of asserting canonical visibility",
    taskSurfaceQueryCases.case_06,
  );
  describe("task-list-default-page", () => {
    const scope_1 = taskSurfaceQueryCases.createScope_1();
    test("task list defaults to 50 rows and exposes a continuation cursor", scope_1.case_07);
    test("completed work presentation agrees across reads while transitions retain raw planned state", scope_1.case_08);
  });
  describe("task-read-set", () => {
    const scope_2 = taskSurfaceQueryCases.createScope_2();
    test("task read-set derives one ordered projection per cut and never writes back", scope_2.case_09);
    test("generated provenance edges do not trigger counterpart reads", scope_2.case_10);
  });
  describe("task-action-explanation-read", () => {
    const scope_3 = taskSurfaceQueryCases.createScope_3();
    test("typed Entity Action read preserves one cut for 1..500 refs and has no write side effects", scope_3.case_11);
    test("RPC contract rejects actor and cut overrides at the wire shape", scope_3.case_12);
  });
  describe("task-query-revision-facet", () => {
    const scope_4 = taskSurfaceQueryCases.createScope_4();
    test("changedAfterRevision is a non-negative integer facet on task list queries only", scope_4.case_13);
  });
});
