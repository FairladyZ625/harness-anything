// harness-test-tier: integration
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { makeTaskEventStore, makeTaskProjection } from "../../src/index.ts";
import {
  applyTransition,
  compileTaskProgress,
  normalizeTaskLifecycleCommand,
  REPLAY_TASK_GRAPH,
  taskBootstrapWritePlan,
  taskLifecycleWritePlan,
  type TaskBootstrapBlob,
  type TaskBootstrapEventV1,
  type TaskEventV1,
} from "@harness-anything/kernel";
import { sha256Text, stableStringify } from "@harness-anything/kernel/internal/integrity/stable-hash.ts";
import { emptyTaskLifecycleSnapshot } from "@harness-anything/kernel/internal/domain/task-lifecycle.contract.ts";
import { validateTaskProgressEvent } from "@harness-anything/kernel/internal/domain/task-progress-event.ts";
import type { CanonicalWriteBundle } from "../../src/store/task-event-store.ts";
import { removeTempRepository } from "../../../../tools/fixtures/remove-temp-repository.ts";

const actor = {
    principal: { personId: "person-progress" },
    executor: { kind: "agent", id: "codex" },
  } as const,
  source = "local" as const,
  packagePath = "tasks/task-progress-progress",
  progressPath = `${packagePath}/progress.md`;

test("progress compiler rejects invalid evidence, lease mismatches, and stale bases before publication", () => {
  const fixture = domainFixture(),
    before = stableStringify(fixture);
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        evidence: [{ type: "test", path: "../escape", summary: "bad" }],
      }),
    (error: unknown) => code(error) === "invalid_progress",
  );
  assert.throws(
    () => compileTaskProgress({ ...fixture, activeLease: null }),
    (error: unknown) =>
      code(error) === "progress_lease_required" &&
      (error as Error).message === "progress append requires an active lease; run ha task start task-progress",
  );
  assert.throws(
    () => compileTaskProgress({ ...fixture, executionId: "other" }),
    (error: unknown) => code(error) === "progress_lease_mismatch",
  );
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        actor: { principal: { personId: "other" }, executor: null },
      }),
    (error: unknown) => code(error) === "progress_lease_mismatch",
  );
  const runtimeActor = {
      principal: fixture.actor.principal,
      executor: { kind: "agent", id: "runtime-session:runtime-progress" },
    } as const,
    runtimeBinding = {
      runtimeSessionId: "runtime-progress",
      taskId: fixture.taskId,
      executionId: fixture.executionId,
    },
    runtime = compileTaskProgress({
      ...fixture,
      activeLease: { ...fixture.activeLease, actor: runtimeActor },
      actor: runtimeActor,
      runtimeBinding,
    });
  assert.equal(runtime.event.payload.runtimeSessionId, "runtime-progress");
  assert.deepEqual(runtime.event.actor, runtimeActor);
  assert.deepEqual(validateTaskProgressEvent(runtime.event), []);
  assert.throws(
    () => compileTaskProgress({ ...fixture, actor: runtimeActor, runtimeBinding }),
    (error: unknown) => code(error) === "progress_lease_mismatch",
    "same-person runtime membership cannot borrow another executor's lease",
  );
  assert.throws(
    () => compileTaskProgress({ ...fixture, actor: runtimeActor }),
    (error: unknown) => code(error) === "progress_lease_mismatch",
  );
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        actor: runtimeActor,
        runtimeBinding: {
          ...runtimeBinding,
          runtimeSessionId: "other-runtime",
        },
      }),
    (error: unknown) => code(error) === "progress_lease_mismatch",
  );
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        actor: {
          principal: { personId: "other" },
          executor: runtimeActor.executor,
        },
        runtimeBinding,
      }),
    (error: unknown) => code(error) === "progress_lease_mismatch",
  );
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        currentDocument: {
          path: progressPath,
          blobSha256: "a".repeat(64),
          body: "# old\n",
        },
        expectedBaseSha256: "b".repeat(64),
      }),
    (error: unknown) => code(error) === "stale_progress_base",
  );
  assert.equal(stableStringify(fixture), before);
  const compiled = compileTaskProgress(fixture);
  assert.equal(compiled.event.payload.backfilled, undefined);
  assert.deepEqual(validateTaskProgressEvent(compiled.event), []);
  assert.notDeepEqual(
    validateTaskProgressEvent({
      ...compiled.event,
      payload: {
        ...compiled.event.payload,
        resultDocumentClaim: {
          ...compiled.event.payload.resultDocumentClaim,
          path: `${packagePath}/facts.md`,
        },
      },
    }),
    [],
  );
});

test("progress compiler lets only the task creator backfill after lease release and marks the entry", () => {
  const fixture = domainFixture(),
    released = { ...fixture.activeLease, phase: "released" as const },
    stranger = { principal: { personId: "other" }, executor: null } as const,
    backfilled = compileTaskProgress({
      ...fixture,
      activeLease: released,
      startRecoveryAvailable: false,
      asOwner: true,
      taskCreatedBy: actor,
    });
  assert.equal(backfilled.event.payload.backfilled, true);
  assert.match(backfilled.body, /\(owner backfill\)/u);
  assert.deepEqual(validateTaskProgressEvent(backfilled.event), []);
  assert.notDeepEqual(
    validateTaskProgressEvent({
      ...backfilled.event,
      payload: { ...backfilled.event.payload, backfilled: false },
    }),
    [],
  );
  // Without --as-owner the same post-release state still rejects and names the recovery path.
  assert.throws(
    () => compileTaskProgress({ ...fixture, activeLease: released, startRecoveryAvailable: false }),
    (error: unknown) =>
      code(error) === "progress_lease_required" &&
      /ha task progress append task-progress --text <text> --as-owner/u.test((error as Error).message),
  );
  // A non-creator caller stays rejected even with --as-owner.
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        activeLease: released,
        startRecoveryAvailable: false,
        asOwner: true,
        taskCreatedBy: actor,
        actor: stranger,
      }),
    (error: unknown) => code(error) === "progress_lease_required",
  );
  // A live reservation is not post-release, so the creator's flag cannot bypass it.
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        activeLease: { ...released, phase: "reserving" },
        startRecoveryAvailable: false,
        asOwner: true,
        taskCreatedBy: actor,
      }),
    (error: unknown) => code(error) === "progress_lease_required",
  );
  // A held lease keeps holder rules: the creator's flag cannot override a foreign holder.
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        activeLease: { ...fixture.activeLease, actor: stranger },
        asOwner: true,
        taskCreatedBy: actor,
      }),
    (error: unknown) => code(error) === "progress_lease_mismatch",
  );
  // The flag alone is no authority: without the creator identity it still rejects.
  assert.throws(
    () =>
      compileTaskProgress({
        ...fixture,
        activeLease: released,
        startRecoveryAvailable: false,
        asOwner: true,
      }),
    (error: unknown) => code(error) === "progress_lease_required",
  );
});

test("three progress bundles preserve every old byte and ordered duplicate evidence across initial materialization, local deletion, and L2 rebuild", async () => {
  const rootDir = workspace();
  try {
    const { store, projection, start } = bootstrapAndStart(rootDir),
      texts = ["First exact entry.", "Second exact entry.\nwith another line", "Third exact entry."],
      evidence = [
        { type: "test", path: "reports/check.txt", summary: "same evidence" },
        { type: "test", path: "reports/check.txt", summary: "same evidence" },
      ];
    let previous: string | null = null;
    for (const [index, text] of texts.entries()) {
      const current = projection.readDocument(progressPath).document,
        compiled = compileTaskProgress({
          ...domainFixture(),
          text,
          evidence: index === 1 ? evidence : [],
          eventId: `event-progress-${index + 1}`,
          opId: `op-progress-${index + 1}`,
          workspaceRevision: index + 3,
          occurredAt: `2026-08-13T00:0${index + 2}:00.000Z`,
          expectedBaseSha256: current?.blobSha256 ?? null,
          currentDocument: current
            ? {
                path: progressPath,
                blobSha256: current.blobSha256,
                body: current.body,
              }
            : null,
          activeLease: start.payload.lease,
        });
      assert.equal(compiled.body.startsWith(previous ?? "# Progress\n\n## Entries\n\n"), true);
      store.append(compiled);
      projection.apply(compiled.event, compiled.plan);
      previous = compiled.body;
    }
    await store.settlePendingMaterialization();
    const body = readFileSync(path.join(rootDir, "harness", progressPath), "utf8");
    assert.equal(body, previous);
    assert.equal(
      texts.every((text, index) => body.indexOf(text) >= (index ? body.indexOf(texts[index - 1]!) : 0)),
      true,
    );
    assert.equal(body.match(/Evidence: test:reports\/check\.txt:same evidence/gu)?.length, 2);
    assert.deepEqual(
      projection.readProgress("task-progress").rows.map((event) => event.payload.text),
      texts,
    );
    unlinkSync(path.join(rootDir, "harness", progressPath));
    const accepted = store.read();
    assert.deepEqual(store.materialize().settlements, [{ path: progressPath, action: "restore", copy: null }]);
    assert.equal(readFileSync(path.join(rootDir, "harness", progressPath), "utf8"), body);
    assert.deepEqual(store.read(), accepted);
    assert.equal(Buffer.from(store.readContentBlob(sha256Text(body))!).toString("utf8"), body);
    projection.close();
    rmSync(projection.path, { force: true });
    assert.equal(projection.rebuild().watermark, 5);
    assert.equal(projection.readDocument(progressPath).document?.body, body);
    assert.deepEqual(
      projection.readProgress("task-progress").rows.map((event) => event.payload.evidence),
      [[], evidence, []],
    );
    projection.close();
  } finally {
    removeTempRepository(rootDir);
  }
});

test("progress publication survives an interruption after SQLite commit and retry does not duplicate the event or file entry", async () => {
  const rootDir = workspace();
  let initialProjection: ReturnType<typeof makeTaskProjection> | undefined,
    replay: ReturnType<typeof makeTaskProjection> | undefined,
    store: ReturnType<typeof makeTaskEventStore> | undefined;
  try {
    const initial = bootstrapAndStart(rootDir);
    initialProjection = initial.projection;
    await initial.store.drain();
    let interruptOnce = true;
    const { start } = initial,
      compiled = compileTaskProgress({
        ...domainFixture(),
        activeLease: start.payload.lease,
      }),
      interrupted = makeTaskEventStore({
        repoId: "progress",
        rootDir,
        killpoint: (point) => {
          if (point === "after_store_commit" && interruptOnce) {
            interruptOnce = false;
            throw new Error("kill");
          }
        },
      });
    store = interrupted;
    assert.throws(() => interrupted.append(compiled), /kill/u);
    assert.deepEqual(interrupted.readEvent(compiled.event.opId), compiled.event);
    const before = interrupted.currentCommit();
    assert.deepEqual(interrupted.append(compiled).metrics.changedPaths, []);
    assert.deepEqual(interrupted.currentCommit(), before);
    await interrupted.settlePendingMaterialization();
    replay = makeTaskProjection({ rootDir, eventStore: interrupted });
    replay.rebuild();
    assert.equal(replay.readProgress("task-progress").rows.length, 1);
    assert.equal(
      (readFileSync(path.join(rootDir, "harness", progressPath), "utf8").match(/Exact progress text/gu) ?? []).length,
      1,
    );
  } finally {
    replay?.close();
    initialProjection?.close();
    await store?.drain();
    removeTempRepository(rootDir);
  }
});

test("owner-backfilled progress on an archived task replays cleanly across both legacy null base and historical base", async () => {
  const rootDir = workspace();
  let projection: ReturnType<typeof makeTaskProjection> | undefined,
    store: ReturnType<typeof makeTaskEventStore> | undefined;
  try {
    const initial = bootstrapAndStart(rootDir);
    store = initial.store;
    projection = initial.projection;
    const first = compileTaskProgress({
      ...domainFixture(),
      text: "Initial active progress entry.",
      eventId: "event-progress-active-1",
      opId: "op-progress-active-1",
      workspaceRevision: 3,
      occurredAt: "2026-08-13T00:02:00.000Z",
      expectedBaseSha256: null,
      currentDocument: null,
      activeLease: initial.start.payload.lease,
    });
    store.append(first);
    projection.apply(first.event, first.plan);

    // Release the active lease and cancel/archive the task so progress.md moves to document_history.
    const beforeRelease = projection.read("task-progress").snapshot,
      releaseCommand = {
        ...normalizeTaskLifecycleCommand(
          { workspaceId: "progress", actor, source, expectedRevision: beforeRelease.revision },
          {
            type: "ReleaseRuntimeLease",
            taskId: "task-progress",
            executionId: "execution-progress",
            leaseVersion: 0,
            reason: "release before archive",
          },
        ),
        eventId: "event-release",
        workspaceRevision: 4,
        occurredAt: "2026-08-13T00:03:00.000Z",
      },
      released = applyTransition(beforeRelease, releaseCommand, {
        actorBinding: actor,
      }).event;
    store.append(taskBundle(released));
    projection.apply(released);

    const beforeCancel = projection.read("task-progress").snapshot,
      cancelCommand = {
        ...normalizeTaskLifecycleCommand(
          { workspaceId: "progress", actor, source, expectedRevision: beforeCancel.revision },
          {
            type: "TransitionTask",
            taskId: "task-progress",
            status: "cancelled",
            reason: "archived for backfill replay test",
            force: true,
          },
        ),
        eventId: "event-cancel",
        workspaceRevision: 5,
        occurredAt: "2026-08-13T00:03:30.000Z",
      },
      cancelled = applyTransition(beforeCancel, cancelCommand, {
        actorBinding: actor,
      }).event;
    store.append(taskBundle(cancelled));
    projection.apply(cancelled);
    assert.equal(projection.readDocument(progressPath).document, null);
    assert.ok(projection.readDocumentHistory(progressPath).document);

    // Legacy owner backfill recorded baseDocumentSha256: null when active progress.md was archived.
    const releasedLease = { ...initial.start.payload.lease, phase: "released" as const },
      legacyBackfill = compileTaskProgress({
        ...domainFixture(),
        text: "Legacy post-archive owner backfill.",
        eventId: "event-progress-backfill-legacy",
        opId: "op-progress-backfill-legacy",
        workspaceRevision: 6,
        occurredAt: "2026-08-13T00:04:00.000Z",
        expectedBaseSha256: null,
        currentDocument: null,
        activeLease: releasedLease,
        startRecoveryAvailable: false,
        asOwner: true,
        taskCreatedBy: actor,
      });
    store.append(legacyBackfill);
    projection.apply(legacyBackfill.event, legacyBackfill.plan);
    assert.equal(projection.readDocument(progressPath).document, null);
    assert.match(
      projection.readDocumentHistory(progressPath).document?.body ?? "",
      /Legacy post-archive owner backfill/u,
    );

    // Subsequent owner backfill reads document_history and preserves prior bytes with matching base sha.
    const archivedDoc = projection.readDocumentHistory(progressPath).document!;
    const chainedBackfill = compileTaskProgress({
      ...domainFixture(),
      text: "Chained post-archive owner backfill.",
      eventId: "event-progress-backfill-chained",
      opId: "op-progress-backfill-chained",
      workspaceRevision: 7,
      occurredAt: "2026-08-13T00:05:00.000Z",
      expectedBaseSha256: archivedDoc.blobSha256,
      currentDocument: {
        path: progressPath,
        blobSha256: archivedDoc.blobSha256,
        body: archivedDoc.body,
      },
      activeLease: releasedLease,
      startRecoveryAvailable: false,
      asOwner: true,
      taskCreatedBy: actor,
    });
    store.append(chainedBackfill);
    projection.apply(chainedBackfill.event, chainedBackfill.plan);
    await store.settlePendingMaterialization();

    projection.close();
    rmSync(projection.path, { force: true });
    assert.equal(projection.rebuild().watermark, 7);
    assert.equal(projection.readDocument(progressPath).document, null);
    const rebuiltBody = projection.readDocumentHistory(progressPath).document?.body ?? "";
    assert.match(rebuiltBody, /Legacy post-archive owner backfill/u);
    assert.match(rebuiltBody, /Chained post-archive owner backfill/u);
    assert.deepEqual(
      projection.readProgress("task-progress").rows.map((row) => row.payload.text),
      ["Initial active progress entry.", "Legacy post-archive owner backfill.", "Chained post-archive owner backfill."],
    );
  } finally {
    projection?.close();
    await store?.drain();
    removeTempRepository(rootDir);
  }
});

function bootstrapAndStart(rootDir: string) {
  const store = makeTaskEventStore({ repoId: "progress", rootDir }),
    projection = makeTaskProjection({ rootDir, eventStore: store }),
    { event, blobs } = bootstrap();
  store.append({ event, plan: taskBootstrapWritePlan(event), blobs });
  projection.apply(event, taskBootstrapWritePlan(event));
  const snapshot = {
      ...emptyTaskLifecycleSnapshot(1),
      task: event.payload.task,
    },
    command = {
      ...normalizeTaskLifecycleCommand(
        { workspaceId: "progress", actor, source, expectedRevision: 1 },
        {
          type: "StartExecution",
          taskId: event.taskId,
          executionId: "execution-progress",
        },
      ),
      eventId: "event-start",
      workspaceRevision: 2,
      occurredAt: "2026-08-13T00:01:00.000Z",
    },
    start = applyTransition(snapshot, command, {
      actorBinding: actor,
      deliveryBaseline: { kind: "commit", commitSha: "0".repeat(40) },
      reservation: {
        taskId: event.taskId,
        executionId: "execution-progress",
        expiresAt: "2026-08-13T01:00:00.000Z",
        ttlMs: 1_800_000,
        previousHolder: null,
        reason: "initial_claim",
        version: 0,
      },
    }).event;
  store.append(taskBundle(start));
  projection.apply(start);
  return {
    store,
    projection,
    start: start as Extract<TaskEventV1, { readonly type: "execution_started" }>,
  };
}
function bootstrap(): {
  readonly event: TaskBootstrapEventV1;
  readonly blobs: readonly TaskBootstrapBlob[];
} {
  const snapshot = { schema: "preset-snapshot/v1", id: "progress" },
    digest = `sha256:${sha256Text(stableStringify(snapshot))}` as const,
    snapshotBody = `${stableStringify({ ...snapshot, digest })}\n`,
    snapshotSha = sha256Text(snapshotBody),
    planBody = "# Plan\n",
    planSha = sha256Text(planBody),
    event: TaskBootstrapEventV1 = {
      schema: "task-bootstrap-event/v1",
      eventId: "event-bootstrap",
      workspaceRevision: 1,
      opId: "op-bootstrap",
      taskId: "task-progress",
      type: "task_bootstrapped",
      actor,
      source,
      occurredAt: "2026-08-13T00:00:00.000Z",
      payload: {
        task: {
          schema: "task/v2",
          taskId: "task-progress",
          title: "Progress",
          taskClass: "standard",
          status: "planned",
          graph: REPLAY_TASK_GRAPH,
          currentNode: "implementation",
          iteration: 0,
          createdBy: actor,
          completionGateIds: [],
          presetSnapshotDigest: digest,
          pinned: false,
        },
        presetSnapshotClaim: {
          digest,
          sha256: snapshotSha,
          size: Buffer.byteLength(snapshotBody),
          mediaType: "application/json",
        },
        initialDocumentClaims: [
          {
            path: `${packagePath}/task_plan.md`,
            sha256: planSha,
            size: Buffer.byteLength(planBody),
            mediaType: "text/markdown",
            owner: "doc-sync",
            policyId: "markdown-body-replaceable/v1",
          },
        ],
      },
    };
  return {
    event,
    blobs: [
      { ...event.payload.presetSnapshotClaim, body: snapshotBody },
      { ...event.payload.initialDocumentClaims[0]!, body: planBody },
    ],
  };
}
function domainFixture() {
  return {
    taskId: "task-progress",
    executionId: "execution-progress",
    packagePath,
    text: "Exact progress text.",
    evidence: [{ type: "commit", path: "reports/result.txt", summary: "verified" }],
    expectedBaseSha256: null,
    currentDocument: null,
    activeLease: {
      schema: "lease/v1",
      taskId: "task-progress",
      executionId: "execution-progress",
      actor,
      source,
      phase: "held",
      expiresAt: "2026-08-13T01:00:00.000Z",
      ttlMs: 1_800_000,
      version: 0,
    } as const,
    startRecoveryAvailable: true,
    actor,
    source,
    eventId: "event-progress",
    opId: "op-progress",
    workspaceRevision: 3,
    occurredAt: "2026-08-13T00:02:00.000Z",
  };
}
function taskBundle(event: TaskEventV1): CanonicalWriteBundle {
  return { event, plan: taskLifecycleWritePlan(event), blobs: [] };
}
function workspace(): string {
  const rootDir = mkdtempSync(path.join(tmpdir(), "ha-progress-"));
  git(rootDir, "init", "-q");
  git(rootDir, "config", "user.name", "Progress Test");
  git(rootDir, "config", "user.email", "progress@example.invalid");
  git(rootDir, "commit", "--allow-empty", "-qm", "base");
  return rootDir;
}
function git(rootDir: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-C", rootDir, ...args], {
    encoding: "utf8",
  }).trim();
}
function code(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}
