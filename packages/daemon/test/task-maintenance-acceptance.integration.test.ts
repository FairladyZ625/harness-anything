// harness-test-tier: integration
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { withPolicyGroup } from "./keycloak-policy.fixtures.ts";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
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
      keepClaim = (claim: { readonly path: string }) => !strippedSuffixes.some((suffix) => claim.path.endsWith(suffix)),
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
      assert.equal(projection.readPresetSnapshot(event.payload.previousDigest).snapshot?.identity.id, "standard-task");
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
