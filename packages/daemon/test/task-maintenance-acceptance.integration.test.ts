// harness-test-tier: integration
import * as taskCompletionReviewCases from "./task-completion-review.cases.ts";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeTaskEventReader, makeTaskEventStore, makeTaskProjection } from "@harness-anything/storage";
import { canonicalRoot, workspaceId } from "../src/daemon-host/protocol/daemon-protocol.contract.ts";
import { actor, initRepo } from "./migration-import.fixtures.ts";
import {
  openBootstrappedRepoCell as openRepoCell,
  seedSettingsEvent,
  waitForFixturePublication,
} from "./repo-settings.fixture.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";
import { createHash } from "node:crypto";
import { readSettingsFacet, sha256Text, taskBootstrapWritePlan, canStartExecution } from "@harness-anything/kernel";
import { compileRepoTaskBootstrap } from "@harness-anything/preset";
import { locateTaskTransitionDocument } from "../src/daemon-host/transition-document-access.ts";
import { realizeTaskPlanFixture } from "../../../tools/fixtures/task-plan.mjs";
import { executionId, fixture, owner, taskId } from "./task-completion-review.fixture.ts";
import { execFileSync } from "node:child_process";

describe("task-maintenance-acceptance.integration.test.ts", () => {
  test("task archive accepts two members atomically and retries after pre-outcome failure", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-maintenance-batch-")),
      repoId = workspaceId("maintenance-batch"),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
      action = {
        kind: "task-archive" as const,
        taskIds: ["task_batch_one", "task_batch_two"],
        reason: "Atomic maintenance batch",
      };
    let armed = false,
      crashed: Awaited<ReturnType<typeof openRepoCell>> | undefined,
      recovered: Awaited<ReturnType<typeof openRepoCell>> | undefined;
    try {
      initRepo(rootDir);
      crashed = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "maintenance-batch-one",
        killpoint: (point) => {
          if (armed && point === "after_event_write") throw new Error("stop before command outcome");
        },
      });
      for (const [taskId, title] of [
        ["task_batch_one", "Batch one"],
        ["task_batch_two", "Batch two"],
      ] as const) {
        const created = await crashed.run({ kind: "task-create", taskId, title }, binding);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
      }
      const before = makeTaskEventReader({ repoId, rootDir }),
        beforeEvents = before.read().events,
        beforeRevision = before.read().revision,
        beforeOutcomes = beforeEvents.filter(({ opId }) => before.readCommandOutcome(opId) !== null).length;
      await before.drain();
      armed = true;
      const failed = await crashed.run(action, binding);
      armed = false;
      assert.equal(failed.outcome, "op_rejected", JSON.stringify(failed));
      const rolledBack = makeTaskEventReader({ repoId, rootDir });
      assert.equal(rolledBack.read().revision, beforeRevision);
      assert.deepEqual(rolledBack.read().events, beforeEvents);
      assert.equal(rolledBack.readCommandOutcome(failed.opId), null);
      assert.equal(
        rolledBack.read().events.filter(({ opId }) => rolledBack.readCommandOutcome(opId) !== null).length,
        beforeOutcomes,
      );
      await rolledBack.drain();
      for (const taskId of action.taskIds)
        assert.match(
          String((await crashed.run({ kind: "task-show", taskId }, binding)).evidence),
          /"packageDisposition":"active"/u,
        );

      await crashed.close();
      crashed = undefined;
      recovered = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "maintenance-batch-two",
      });
      const accepted = await recovered.run(action, binding);
      assert.equal(accepted.status, "accepted_durable", JSON.stringify(accepted));
      const committed = makeTaskEventReader({ repoId, rootDir }),
        outcome = committed.readCommandOutcome(accepted.opId)!;
      assert.equal(committed.read().revision, beforeRevision + 2);
      assert.equal(outcome.status, "accepted_durable");
      assert.equal(outcome.firstRevision, beforeRevision + 1);
      assert.equal(outcome.lastRevision, beforeRevision + 2);
      assert.equal(outcome.memberOpIds.length, 2);
      assert.equal(committed.read().events.filter((event) => outcome.memberOpIds.includes(event.opId)).length, 2);
      await committed.drain();
      for (const taskId of action.taskIds)
        assert.match(
          String((await recovered.run({ kind: "task-show", taskId }, binding)).evidence),
          /"packageDisposition":"archived"/u,
        );
    } finally {
      await crashed?.close();
      await recovered?.close();
      removeTempRepository(rootDir);
    }
  });

  test("queued command retains acceptance when receipt assembly fails after the store returns", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "ha-post-accept-receipt-")),
      repoId = workspaceId("post-accept-receipt"),
      binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
    let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined,
      armed = false,
      commitCallbacks = 0;
    try {
      initRepo(rootDir);
      cell = await openRepoCell({
        repoId,
        rootDir: canonicalRoot(rootDir),
        ownerId: "post-accept-receipt",
        killpoint: (point) => {
          if (armed && point === "after_store_commit" && ++commitCallbacks === 2)
            throw new Error("receipt assembly failed after store acceptance");
        },
      });
      const beforeReader = makeTaskEventReader({ repoId, rootDir }),
        beforeRevision = beforeReader.read().revision;
      await beforeReader.drain();
      armed = true;
      const receipt = await cell.run(
        { kind: "task-create", taskId: "task_after_accept", title: "Accepted before receipt failure" },
        binding,
      );
      armed = false;
      assert.equal(commitCallbacks, 2, "failure must occur after the adapter returned");
      assert.equal(receipt.status, "accepted_durable", JSON.stringify(receipt));
      assert.equal(receipt.outcome, "applied", JSON.stringify(receipt));
      assert.equal(receipt.acceptance?.revisionFrom, beforeRevision + 1);
      assert.equal(receipt.acceptance?.revisionTo, beforeRevision + 1);
      const reader = makeTaskEventReader({ repoId, rootDir });
      assert.equal(reader.read().revision, beforeRevision + 1);
      assert.equal(reader.readCommandOutcome(receipt.opId)?.status, "accepted_durable");
      assert.equal(reader.readEvent(receipt.opId)?.schema, "task-bootstrap-event/v1");
      await reader.drain();
    } finally {
      await cell?.close();
      removeTempRepository(rootDir);
    }
  });

  describe("task-contract-slot-backfill", () => {
    /** Compiles today's bootstrap for the task, then freezes it into the shape an early-October
     * contract had: the compiler-added explainer document never materialized. */
    function seedLegacySlotTask(rootDir: string, repoId: string, taskId: string): string {
      const opId = "op-legacy-slot-bootstrap",
        compiled = compileRepoTaskBootstrap({
          rootDir,
          settings: readSettingsFacet(readFileSync(path.join(rootDir, "harness", "harness.yaml"), "utf8")),
          action: { kind: "task-create", title: "Legacy slots" },
          taskId,
          actor,
          source: "local",
          workspaceRevision: makeTaskEventReader({ repoId, rootDir }).read().revision + 1,
          eventId: `event-${createHash("sha256").update(opId).digest("hex")}`,
          opId,
          occurredAt: "2026-10-01T00:00:00.000Z",
        }),
        claimByPath = new Map(compiled.event.payload.initialDocumentClaims.map((claim) => [claim.path, claim])),
        contractClaim = claimByPath.get(`${compiled.packagePath}/task-contract.json`)!,
        contractBlob = compiled.blobs.find((blob) => blob.sha256 === contractClaim.sha256)!,
        contractValue = JSON.parse(contractBlob.body) as { readonly documents: readonly unknown[] },
        legacyDocuments = contractValue.documents.filter(
          (document) => (document as { readonly slot?: unknown })?.slot !== "task.explainer",
        ),
        contractBody = `${JSON.stringify({ ...contractValue, documents: legacyDocuments }, null, 2)}\n`,
        strippedSuffixes = ["/artifacts/explainer.html"],
        keepClaim = (claim: { readonly path: string }) =>
          !strippedSuffixes.some((suffix) => claim.path.endsWith(suffix)),
        removedShas = new Set(
          compiled.event.payload.initialDocumentClaims.filter((claim) => !keepClaim(claim)).map(({ sha256 }) => sha256),
        ),
        initialDocumentClaims = compiled.event.payload.initialDocumentClaims
          .filter(keepClaim)
          .map((claim) =>
            claim === contractClaim
              ? { ...claim, sha256: sha256Text(contractBody), size: Buffer.byteLength(contractBody) }
              : claim,
          ),
        event = {
          ...compiled.event,
          payload: { ...compiled.event.payload, initialDocumentClaims },
        };
      assert.equal(
        legacyDocuments.length,
        contractValue.documents.length - 1,
        "fixture strips the compiler explainer slot",
      );
      const store = makeTaskEventStore({ repoId, rootDir });
      store.append({
        event,
        plan: taskBootstrapWritePlan(event),
        blobs: [
          ...compiled.blobs.filter((blob) => blob.sha256 !== contractClaim.sha256 && !removedShas.has(blob.sha256)),
          {
            ...contractBlob,
            sha256: sha256Text(contractBody),
            size: Buffer.byteLength(contractBody),
            body: contractBody,
          },
        ],
      });
      void store.drain();
      return compiled.packagePath;
    }

    test("contract migrate backfills the compiler explainer slot a legacy contract predates", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-legacy-slot-migrate-")),
        repoId = workspaceId("legacy-slot-migrate"),
        taskId = "task_legacy_slots",
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin");
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        mkdirSync(path.join(rootDir, "harness"), { recursive: true });
        seedSettingsEvent({ repoId: "legacy-slot-migrate", rootDir });
        const packagePath = seedLegacySlotTask(rootDir, repoId, taskId);
        cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "legacy-slot-migrate" });
        const reader = makeTaskEventReader({ repoId, rootDir }),
          projection = makeTaskProjection({ rootDir, eventStore: reader }),
          revisionBefore = reader.read().revision;
        assert.equal(
          locateTaskTransitionDocument({ projection, taskId, slot: "task.plan" }).path,
          `${packagePath}/task_plan.md`,
          "the base scaffold slot the legacy contract does declare stays locatable",
        );
        const dryRun = await cell.run({ kind: "task-contract-migrate", taskId, mode: "dry-run" }, binding);
        assert.equal(dryRun.outcome, "pending", JSON.stringify(dryRun));
        const dryRunReport = JSON.parse(String(dryRun.evidence!)) as {
          readonly report: readonly {
            readonly status: string;
            readonly disposition?: string;
            readonly addedSlots?: readonly string[];
          }[];
        };
        assert.deepEqual(
          dryRunReport.report.map(({ status, disposition, addedSlots }) => ({ status, disposition, addedSlots })),
          [{ status: "repair", disposition: "document-slots-backfilled", addedSlots: ["task.explainer"] }],
        );
        assert.equal(reader.read().revision, revisionBefore, "dry-run must not append an event");
        const applied = await cell.run({ kind: "task-contract-migrate", taskId, mode: "apply" }, binding);
        assert.equal(applied.outcome, "applied", JSON.stringify(applied));
        await waitForFixturePublication(cell, applied.opId, binding);
        const contract = JSON.parse(projection.readDocument(`${packagePath}/task-contract.json`).document!.body) as {
          readonly documents: readonly { readonly slot: string; readonly path: string }[];
        };
        assert.deepEqual(
          contract.documents.filter(({ slot }) => slot === "task.explainer").map(({ slot }) => slot),
          ["task.explainer"],
          "the applied repair registers the compiler slot on the contract",
        );
        const migrated = await cell.run({ kind: "task-contract-migrate", taskId, mode: "dry-run" }, binding);
        const migratedReport = JSON.parse(String(migrated.evidence!)) as {
          readonly report: readonly { readonly status: string }[];
        };
        assert.equal(migratedReport.report[0]!.status, "current", "a second run finds nothing left to backfill");
        await reader.drain();
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  });

  describe("task-preset-migration", () => {
    test("explicit preset migration atomically freezes contract, gates and auditable snapshots", async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "ha-preset-migration-")),
        repoId = workspaceId("preset-migration"),
        binding = withPolicyGroup({ actor, source: "local" as const }, "admin"),
        taskId = "task_preset_migration",
        action = { kind: "task-contract-migrate" as const, taskId, toPresetId: "docs-task", mode: "apply" },
        now = "2026-09-12T01:00:00.000Z";
      let cell: Awaited<ReturnType<typeof openRepoCell>> | undefined;
      try {
        initRepo(rootDir);
        cell = await openRepoCell({ repoId, rootDir: canonicalRoot(rootDir), ownerId: "migration", now: () => now });
        const created = await cell.run({ kind: "task-create", taskId, title: "Preset migration" }, binding);
        assert.equal(created.outcome, "applied", JSON.stringify(created));
        const reader = makeTaskEventReader({ repoId, rootDir }),
          before = reader.read(),
          original = before.events.find((event) => event.schema === "task-bootstrap-event/v1")!;
        assert.equal(original.schema, "task-bootstrap-event/v1");
        if (original.schema !== "task-bootstrap-event/v1") throw new Error("missing bootstrap");
        assert.deepEqual(original.payload.task.completionGateIds, []);
        const preview = await cell.run({ ...action, mode: "dry-run" }, binding);
        assert.equal(preview.outcome, "pending", JSON.stringify(preview));
        assert.equal(reader.read().revision, before.revision);
        assert.match(preview.evidence!, /"applied":false/u);
        const unknown = await cell.run({ ...action, toPresetId: "not-installed" }, binding);
        assert.equal(unknown.outcome, "op_rejected", JSON.stringify(unknown));
        assert.equal(reader.read().revision, before.revision);
        const applied = await cell.run(action, binding);
        assert.equal(applied.status, "accepted_durable", JSON.stringify(applied));
        const event = reader.readEvent(applied.opId)!;
        assert.equal(event.schema, "preset-snapshot-upgrade-event/v1");
        if (event.schema !== "preset-snapshot-upgrade-event/v1") throw new Error("missing migration event");
        assert.deepEqual(event.actor, actor);
        assert.equal(event.occurredAt, now);
        assert.equal(event.payload.previousDigest, original.payload.task.presetSnapshotDigest);
        assert.equal(event.payload.task.metadata?.presetId, "docs-task");
        assert.deepEqual(event.payload.task.completionGateIds, []);
        assert.equal(event.payload.task.iteration, original.payload.task.iteration + 1);
        assert.equal(reader.read().revision, before.revision + 1);
        const projection = makeTaskProjection({ rootDir, eventStore: reader });
        const projected = projection.read(taskId),
          contract = JSON.parse(projection.readDocument(`${projected.packagePath}/task-contract.json`).document!.body);
        assert.equal(
          projection.readPresetSnapshot(event.payload.previousDigest).snapshot?.identity.id,
          "standard-task",
        );
        assert.equal(
          projection.readPresetSnapshot(event.payload.presetSnapshotClaim.digest).snapshot?.identity.id,
          "docs-task",
        );
        assert.equal(contract.presetId, "docs-task");
        assert.equal(contract.metadata.presetId, "docs-task");
        assert.deepEqual(contract.completionGates, []);
        assert.equal(contract.presetSnapshotDigest, event.payload.presetSnapshotClaim.digest);
        assert.equal(contract.packagePath, projected.packagePath);
        assert.equal(
          canStartExecution(
            {
              ...projected.snapshot,
              task: { ...event.payload.task, status: "in_review", currentNode: "review" },
            },
            "execution_after_migration",
          ),
          true,
        );
        const rebuilt = makeTaskProjection({
          rootDir,
          eventStore: reader,
          projectionPath: path.join(rootDir, ".harness/migration-replay.sqlite"),
        });
        rebuilt.rebuild();
        assert.deepEqual(rebuilt.read(taskId).snapshot.task, projected.snapshot.task);
        assert.deepEqual(
          rebuilt.readPresetSnapshot(event.payload.presetSnapshotClaim.digest).snapshot,
          projection.readPresetSnapshot(event.payload.presetSnapshotClaim.digest).snapshot,
        );
        rebuilt.close();
        projection.close();
        const wait = await cell.run(
          {
            kind: "receipt-show",
            opId: applied.opId,
            waitFor: ["accepted_durable", "projection_visible", "git_verified", "worktree_visible"],
            timeoutMs: 5000,
          },
          binding,
        );
        assert.equal(wait.wait?.state, "satisfied", JSON.stringify(wait));
        await realizeTaskPlanFixture(rootDir, String(created.packagePath), (planPath) =>
          cell!.run({ kind: "doc-submit", paths: [planPath] }, binding),
        );
        const started = await cell.run({ kind: "task-start", taskId, executionId: "execution_migrated" }, binding);
        assert.equal(started.outcome, "applied", JSON.stringify(started));
        const leasedRevision = reader.read().revision;
        const leased = await cell.run({ ...action, toPresetId: "standard-task" }, binding);
        assert.equal(leased.code, "active_lease", JSON.stringify(leased));
        assert.equal(reader.read().revision, leasedRevision, "lease rejection must not append an event");
        const released = await cell.run({ kind: "task-release", taskId }, binding);
        assert.equal(released.outcome, "applied", JSON.stringify(released));
        const cancelled = await cell.run(
          {
            kind: "task-transition",
            taskId,
            status: "cancelled",
            force: true,
            reason: "Migration terminal guard",
          },
          binding,
        );
        assert.equal(cancelled.outcome, "applied", JSON.stringify(cancelled));
        const terminal = await cell.run({ ...action, toPresetId: "standard-task" }, binding);
        assert.equal(terminal.code, "terminal_task", JSON.stringify(terminal));
        await reader.drain();
      } finally {
        await cell?.close();
        removeTempRepository(rootDir);
      }
    });
  });
});

describe("task-completion-review-lowrisk.integration.test.ts", () => {
  type Receipt = Record<string, unknown>;

  async function taskStatus(f: Awaited<ReturnType<typeof fixture>>): Promise<{ status: string; iteration: number }> {
    const shown = (await f.run({ kind: "task-show", taskId })) as Receipt;
    const evidence = JSON.parse(String(shown.evidence)) as { task: { status: string; iteration: number } };
    return { status: evidence.task.status, iteration: evidence.task.iteration };
  }

  // A real low-risk cut is submitted by an implementation worker; the owner's semantic return must
  // continue that worker, not require the owner to start one. The fixture's fake provider starts the
  // source worker, and the rework continuation resumes or falls back with the same identity.
  test("a review-exempt low-risk cut returns to rework and resumes its worker", () => verifyRework(false));
  test("one rejected worker resume falls back to exactly one fresh dispatch", () => verifyRework(true));
  async function verifyRework(rejectResume: boolean) {
    const f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      guiDelivery: true,
      submitCommit: true,
      create: { riskTier: "low", presetId: "standard-task" },
    });
    try {
      await f.install();
      const worker = await f.cell().spawnRuntime(
        {
          agentId: "closeout-reviewer",
          role: "worker",
          taskId,
          runtimeInstanceId: "review-second",
          dispatchKey: "task-rework-lowrisk-worker",
          prompt: "Implement the low-risk first cut.",
        },
        owner,
      );
      assert.equal(worker.outcome, "applied", JSON.stringify(worker));
      const source = f
        .events()
        .find(
          (event) =>
            event.type === "runtime_dispatch_requested" && event.payload.dispatchKey === "task-rework-lowrisk-worker",
        );
      assert.ok(source?.type === "runtime_dispatch_requested");
      f.bindPending();
      await f.waitForProviderBinding(source.payload.dispatchId, "review-provider-session");
      const workerBinding = withPolicyGroup(
        withPolicyGroup(
          {
            actor: {
              principal: owner.actor.principal,
              executor: { kind: "agent" as const, id: `runtime-session:${source.payload.runtimeSessionId}` },
            },
            source: "local" as const,
          },
          "contributor",
        ),
        "maintainer",
      );
      const submitted = await f.submit(executionId, workerBinding);
      assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
      assert.deepEqual(await taskStatus(f), { status: "submitted", iteration: 0 });
      assert.equal(f.launches.length, 1, "a review-exempt cut dispatches no reviewer");

      // Retire the source worker before the return, so the continuation proves a stopped writer
      // instead of racing a live checkout.
      assert.equal((await f.cancel(source.payload.runtimeSessionId)).outcome, "applied");
      await f.reopen();

      const returning = f.run({
        kind: "task-rework",
        taskId,
        reason: "CEO semantic acceptance: narrow the assertion.",
      });
      await Promise.race([f.waitForLaunches(2), returning.then(() => assert.fail("expected a pending resume"))]);
      assert.ok(f.launches[1]!.args.includes("review-provider-session"));
      try {
        const independent = await f
          .cell()
          .run({ kind: "task-create", taskId: "task-independent", title: "During rework" }, owner);
        assert.equal(independent.status, "accepted_durable");
        assert.equal(independent.outcome, "applied");
      } finally {
        if (rejectResume) f.endPending();
        else f.bindPending();
      }
      const returned = (await returning) as Receipt;
      assert.equal(
        (returned.continuation as Receipt)?.mode,
        rejectResume ? "fresh" : "resume",
        JSON.stringify(returned),
      );
      if (rejectResume) assert.ok(!f.launches.at(-1)!.args.includes("review-provider-session"));
      assert.equal(returned.outcome, "applied", JSON.stringify(returned));
      assert.equal(f.launches.length, rejectResume ? 3 : 2, JSON.stringify(returned));
      assert.deepEqual(await taskStatus(f), { status: "active", iteration: 1 });
      assert.match(f.launches.at(-1)!.prompt, /# Owner return/u);
      assert.match(f.launches.at(-1)!.prompt, /CEO semantic acceptance: narrow the assertion\./u);

      const returnEvent = f
        .events()
        .filter((event) => event.type === "submission_returned")
        .at(-1);
      assert.ok(returnEvent?.type === "submission_returned");
      assert.equal(returnEvent.payload.reviewId, undefined);
      assert.equal(returnEvent.payload.reason, "CEO semantic acceptance: narrow the assertion.");
    } finally {
      await f.close();
    }
  }

  type ChildFixture = Awaited<ReturnType<typeof fixture>>;

  async function runChildSlice(
    f: ChildFixture,
    childTaskId: string,
    childExecutionId: string,
    create: Readonly<Record<string, unknown>>,
    options: { readonly factless?: boolean } = {},
  ) {
    const created = (await f.run({
      kind: "task-create",
      taskId: childTaskId,
      title: `Subtask ${childTaskId}`,
      parentTaskId: taskId,
      ...create,
    })) as Record<string, unknown>;
    assert.equal(created.outcome, "applied", JSON.stringify(created));
    await waitForFixturePublication(f.cell(), String(created.opId), owner);
    const packagePath = String(created.packagePath);
    await realizeTaskPlanFixture(f.root, packagePath, (planPath) => f.run({ kind: "doc-submit", paths: [planPath] }));
    assert.equal(
      (await f.run({ kind: "task-start", taskId: childTaskId, executionId: childExecutionId })).outcome,
      "applied",
    );
    if (!options.factless)
      assert.equal(
        (
          await f.run({
            kind: "fact-record",
            taskId: childTaskId,
            statement: "README contains the reviewed delivery.",
            evidenceSource: "README.md",
            confidence: "high",
            memoryClass: "episodic",
            memoryTags: [],
          })
        ).outcome,
        "applied",
      );
    const deliveryRoot =
        created.outputShape === "repository-diff" ? path.join(f.root, ".worktrees", childTaskId) : f.root,
      delivery =
        created.outputShape === "repository-diff"
          ? (() => {
              writeFileSync(path.join(deliveryRoot, "README.md"), `# ${childTaskId} delivery\n`);
              execFileSync("git", ["-C", deliveryRoot, "add", "README.md"]);
              execFileSync("git", ["-C", deliveryRoot, "commit", "-qm", "test: child task delivery"]);
              return execFileSync("git", ["-C", deliveryRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
            })()
          : execFileSync("git", ["-C", deliveryRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      closeoutBody = options.factless
        ? `# Closeout\n\n## Summary\n\nReviewed delivery ${delivery}\n\n## Verification\n\nnode tools/x.test.mjs — exit 0.\n\n`
        : `# Closeout\n\n## Summary\n\nReviewed delivery ${delivery}\n\n## Verification\n\nREADME bytes checked.\n\n` +
          "## Residual Risk\n\nNone.\n\n## Same Mechanism Elsewhere\n\nReview dispatch retry.\n";
    if (created.outputShape !== "repository-diff") {
      // A documentation slice delivers authored evidence, not the bootstrap directory placeholder.
      const report = path.join(f.root, "harness", packagePath, "artifacts", "delivery.md");
      mkdirSync(path.dirname(report), { recursive: true });
      writeFileSync(report, `# ${childTaskId} delivery\nREADME bytes checked.\n`);
    }
    writeFileSync(path.join(f.root, "harness", packagePath, "closeout.md"), closeoutBody);
    const submitted = (await f.run({
      kind: "task-submit",
      taskId: childTaskId,
      executionId: childExecutionId,
    })) as Record<string, unknown>;
    assert.equal(submitted.outcome, "applied", JSON.stringify(submitted));
    execFileSync("git", ["-C", f.root, "update-ref", "refs/remotes/origin/main", delivery]);
    const annotated = (await f.run({
      kind: "task-annotate",
      taskId: childTaskId,
      executionId: childExecutionId,
      note: `merge_commit_sha:${delivery}`,
    })) as Record<string, unknown>;
    assert.equal(annotated.outcome, "applied", JSON.stringify(annotated));
    return { created, packagePath };
  }

  function childContract(root: string, packagePath: string) {
    return JSON.parse(readFileSync(path.join(root, "harness", packagePath, "task-contract.json"), "utf8")) as Record<
      string,
      unknown
    >;
  }

  function createdTask(events: ReturnType<ChildFixture["events"]>, childTaskId: string) {
    const event = events.find(
      (entry) => entry.type === "task_bootstrapped" && entry.payload.task.taskId === childTaskId,
    );
    assert.ok(event?.type === "task_bootstrapped", `task_bootstrapped event for ${childTaskId}`);
    return event.payload.task;
  }

  test(
    "a low-risk subtask under a work parent resolves the repository default preset, inherits vertical and locale, and completes with zero review or consent work",
    { timeout: 30_000 },
    async () => {
      const f = await fixture(false, true, false, false, false, {
        autoSubmit: false,
        closeoutProfile: "strict",
        create: { presetId: "create-work", taskClass: "work", locale: "zh-CN" },
      });
      try {
        await f.install();
        const selectableLightweight = (await f.run({
          kind: "task-create",
          taskId: "task-user-selected-lightweight",
          title: "Reject a profile flow selector",
          riskTier: "low",
          profileId: "lightweight",
        })) as Record<string, unknown>;
        assert.equal(selectableLightweight.outcome, "op_rejected", JSON.stringify(selectableLightweight));
        assert.equal(selectableLightweight.code, "invalid_field", JSON.stringify(selectableLightweight));
        const { created, packagePath } = await runChildSlice(
          f,
          "task-lightweight-child",
          "execution-lightweight-child",
          { riskTier: "low" },
          { factless: true },
        );
        const child = createdTask(f.events(), "task-lightweight-child");
        assert.equal(child.metadata?.parentTaskId, taskId, "the child keeps its canonical parent reference");
        assert.equal(
          child.metadata?.presetId,
          "standard-task",
          "the child resolves the repository default preset, not the work parent's preset",
        );
        assert.equal(child.metadata?.verticalId, "software/coding", "the child inherits the parent vertical");
        assert.equal(child.metadata?.profileId, "lightweight");
        assert.equal(child.taskClass, "standard", "the child is a plain executable slice, not a work");
        assert.equal(
          childContract(f.root, packagePath).locale,
          "zh-CN",
          "the child inherits the parent locale, not the repository default",
        );
        assert.deepEqual(
          child.closeoutOverrides,
          { review: false, consent: false },
          "the profile's closeout overrides freeze into the task",
        );
        const closeoutDescriptor = childContract(f.root, packagePath).documents.find(
          (document: { readonly slot?: string }) => document.slot === "task.closeout",
        );
        assert.equal(
          closeoutDescriptor?.templateRef,
          "template://planning/closeout-lightweight@1",
          "the lightweight closeout scaffold is frozen into the contract",
        );
        assert.equal(
          f
            .events()
            .filter((event) => event.type === "fact_recorded" && event.payload?.taskId === "task-lightweight-child")
            .length,
          0,
          "the lightweight child recorded no Fact; the closeout verification is its evidence",
        );
        assert.equal(f.launches.length, 0, "a lightweight submit must not launch a reviewer");
        assert.equal(
          f.events().filter((event) => event.type === "runtime_dispatch_requested").length,
          0,
          "a lightweight submit must not record a reviewer dispatch",
        );
        assert.equal(
          typeof created.packagePath === "string" && created.packagePath.length > 0,
          true,
          "the child owns its own package path",
        );
        const completed = (await f.run({
          kind: "task-complete",
          taskId: "task-lightweight-child",
          executionId: "execution-lightweight-child",
        })) as Record<string, unknown>;
        assert.equal(
          completed.outcome,
          "applied",
          `a lightweight child completes without review, consent, or a fact: ${JSON.stringify(completed)}`,
        );
        assert.equal(f.launches.length, 0, "completion must not dispatch a reviewer either");
        // The frozen task cannot be silently re-bound: a preset upgrade with an unchanged snapshot
        // refuses outright, and any real upgrade re-validates immutable fields in the projection.
        const upgrade = (await f.run({
          kind: "preset-upgrade",
          taskId: "task-lightweight-child",
        })) as Record<string, unknown>;
        assert.equal(upgrade.outcome, "op_rejected", JSON.stringify(upgrade));
        assert.equal(upgrade.code, "snapshot_current", JSON.stringify(upgrade));
      } finally {
        await f.close();
      }
    },
  );

  test(
    "a low-risk subtask under a docs-task parent also resolves the repository default preset, and explicit flags still win",
    { timeout: 30_000 },
    async () => {
      const f = await fixture(false, true, false, false, false, {
        autoSubmit: false,
        closeoutProfile: "strict",
        create: { presetId: "docs-task" },
      });
      try {
        await f.install();
        await runChildSlice(f, "task-docs-child", "execution-docs-child", { riskTier: "low" });
        const docsChild = createdTask(f.events(), "task-docs-child");
        assert.equal(docsChild.metadata?.presetId, "standard-task", "a docs parent does not push its preset down");
        assert.equal(docsChild.metadata?.profileId, "lightweight");
        const explicit = (await f.run({
          kind: "task-create",
          taskId: "task-explicit-child",
          title: "Explicit preset subtask",
          parentTaskId: taskId,
          presetId: "worker-dispatch",
          riskTier: "low",
        })) as Record<string, unknown>;
        assert.equal(explicit.outcome, "applied", JSON.stringify(explicit));
        const explicitChild = createdTask(f.events(), "task-explicit-child");
        assert.equal(
          explicitChild.metadata?.presetId,
          "worker-dispatch",
          "an explicit --preset still wins over the repository default",
        );
        // A preset without a lightweight profile still accepts low risk and materializes its normal
        // default package; low is a flow choice, not a requirement that every preset carry a short profile.
        const missing = (await f.run({
          kind: "task-create",
          taskId: "task-missing-profile-child",
          title: "Missing profile subtask",
          parentTaskId: taskId,
          presetId: "decision-conformance",
          riskTier: "low",
        })) as Record<string, unknown>;
        assert.equal(missing.outcome, "applied", JSON.stringify(missing));
        const missingChild = createdTask(f.events(), "task-missing-profile-child");
        assert.equal(missingChild.metadata?.profileId, "baseline");
        // docs-task declares lightweight too: a declaration or document fix completes under strict settings
        // with no Fact, no reviewer launch, and no consent.
        const launchesBefore = f.launches.length;
        await runChildSlice(
          f,
          "task-docs-lightweight-child",
          "execution-docs-lightweight-child",
          { presetId: "docs-task", riskTier: "low" },
          { factless: true },
        );
        const docsLightweight = createdTask(f.events(), "task-docs-lightweight-child");
        assert.deepEqual(docsLightweight.closeoutOverrides, { review: false, consent: false });
        const docsCompleted = (await f.run({
          kind: "task-complete",
          taskId: "task-docs-lightweight-child",
          executionId: "execution-docs-lightweight-child",
        })) as Record<string, unknown>;
        assert.equal(docsCompleted.outcome, "applied", JSON.stringify(docsCompleted));
        assert.equal(f.launches.length, launchesBefore, "a lightweight docs-task never launches a reviewer");
      } finally {
        await f.close();
      }
    },
  );

  test("a baseline-profile sibling under strict settings dispatches at submit", { timeout: 30_000 }, async () => {
    const f = await fixture(false, true, false, false, false, {
      autoSubmit: false,
      closeoutProfile: "strict",
      create: { presetId: "standard-task" },
    });
    try {
      await f.install();
      await runChildSlice(f, "task-standard-child", "execution-standard-child", {});
      const child = createdTask(f.events(), "task-standard-child");
      assert.equal(child.closeoutOverrides, undefined, "the baseline child freezes no closeout override");
      assert.equal(
        child.completionGateIds.includes("code-doc-reconciliation"),
        false,
        "the standard preset no longer freezes the retired gate",
      );
      assert.equal(
        f.events().filter((event) => event.type === "runtime_dispatch_requested").length,
        1,
        "the standard sibling dispatches automatically",
      );
      assert.equal(f.launches.length, 1, "submit launches the standard sibling reviewer");
    } finally {
      await f.close();
    }
  });
});

describe("task-completion-review.integration.test.ts", () => {
  test(
    "submit enters independent review automatically and completion still requires owner consent",
    taskCompletionReviewCases.case_01,
  );
  test(
    "complete starts submission, reports its reviewer dispatch, and accepts consent on the same entry",
    taskCompletionReviewCases.case_02,
  );
  test(
    "a low declaration raised to high freezes the assessed tier and consent without GUI acceptance",
    taskCompletionReviewCases.case_03,
  );
  test("a low-tier packages/gui delivery freezes no GUI acceptance gate", taskCompletionReviewCases.case_04);
  test("medium tier preserves the repository's resolved consent gate", taskCompletionReviewCases.case_05);
  test("complete keeps the lightweight path free of review and consent", taskCompletionReviewCases.case_06);
  test(
    "a changes_requested verdict below the budget reopens rework in the same write",
    taskCompletionReviewCases.case_07,
  );
  test(
    "automatic rework settles the submitting worker before launching its continuation",
    taskCompletionReviewCases.case_08,
  );
  test("the rework budget stops the loop and leaves the cut to the owner", taskCompletionReviewCases.case_09);
  test("concurrent review verdicts have one state-transition winner", taskCompletionReviewCases.case_10);
  test.skip(
    "sibling complete refuses unfinished sources and missing facts, then closes B without execution or duplicate review",
    taskCompletionReviewCases.case_11,
  );
  test(
    "a done lightweight source without independent review cannot resolve a sibling",
    taskCompletionReviewCases.case_12,
  );
  test(
    "consent refuses an approved review while another review dispatch on the cut is still running",
    taskCompletionReviewCases.case_13,
  );
  test(
    "consent ignores a failed reviewer dispatch only after its pending retry group is cancelled",
    taskCompletionReviewCases.case_14,
  );
  test("a cancel receipt is returned only after the canonical outcome is readable", taskCompletionReviewCases.case_15);
  test(
    "consent applies once every review dispatch on the cut reached its terminal verdict",
    taskCompletionReviewCases.case_16,
  );
  test("an owner returns an unreviewed cut to implementation", taskCompletionReviewCases.case_17);
  test(
    "an owner rework with no provider session falls back to a fresh worker dispatch",
    taskCompletionReviewCases.case_18,
  );
  test("an owner can override the worker identity for a rework continuation", taskCompletionReviewCases.case_19);
  test(
    "an agent override resolves the rework continuation model from the declaration",
    taskCompletionReviewCases.case_20,
  );
  test("a failed rework continuation names the single resume command", taskCompletionReviewCases.case_21);
  test(
    "a worker resubmission after consented CI rework dispatches the next reviewer",
    taskCompletionReviewCases.case_22,
  );
});
