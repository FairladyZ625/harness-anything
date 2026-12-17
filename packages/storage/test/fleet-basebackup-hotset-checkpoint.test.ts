// harness-test-tier: contract
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { serializePersistedCanonicalEvent, type PersistedCanonicalEventV1 } from "@harness-anything/kernel";
import {
  RAW_ARTIFACT_MEDIA_TYPE,
  RAW_ARTIFACT_POLICY_ID,
} from "@harness-anything/kernel/internal/domain/artifact-text-classification.ts";
import { DOC_CODEC_ID, DOC_POLICY_ID } from "@harness-anything/kernel/internal/domain/doc-sync.contract.ts";
import { REPLAY_TASK_GRAPH } from "@harness-anything/kernel/internal/domain/task-graph.ts";
import { createHotSetTrackerFromSnapshot } from "../src/fleet-basebackup-hotset.ts";
import {
  BASE_BACKUP_ARCHIVE_ROOT,
  COLD_BLOB_SIZE_THRESHOLD_BYTES,
  FLEET_BASEBACKUP_V4_HOTSET_VERSION,
  createHotSetTracker,
} from "../src/index.ts";
import { prepareSqlBaseBackup, publishSqliteBaseBackupCache } from "../src/postgres/pg-basebackup.ts";
import { HOTSET_STATE_FILENAME, preparePriorSqliteBaseBackup } from "../src/postgres/pg-basebackup-sqlite.ts";
import { removeTempRepository } from "../../../tools/fixtures/remove-temp-repository.ts";

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const actor = {
  principal: { personId: "owner" },
  executor: { kind: "agent" as const, id: "codex" },
};

function makeTaskRecord(taskId: string, status: "planned" | "active" | "done" | "cancelled") {
  return {
    schema: "task/v2" as const,
    taskId,
    title: `Task ${taskId}`,
    taskClass: "standard" as const,
    status,
    graph: REPLAY_TASK_GRAPH,
    currentNode: "implementation",
    iteration: 0,
    createdBy: actor,
    completionGateIds: [],
    presetSnapshotDigest: null,
    pinned: false,
  };
}

function makeTaskCreatedEvent(
  revision: number,
  taskId: string,
  opId = `op_create_${revision}`,
): PersistedCanonicalEventV1 {
  return {
    schema: "task-event/v1",
    eventId: `ev_${opId}`,
    workspaceRevision: revision,
    opId,
    taskId,
    type: "task_created",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:00.000Z",
    payload: {
      task: makeTaskRecord(taskId, "planned"),
    },
  } as unknown as PersistedCanonicalEventV1;
}

function makeTaskCompletedEvent(
  revision: number,
  taskId: string,
  opId = `op_done_${revision}`,
): PersistedCanonicalEventV1 {
  return {
    schema: "task-event/v1",
    eventId: `ev_${opId}`,
    workspaceRevision: revision,
    opId,
    taskId,
    type: "task_archived",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:02.000Z",
    payload: {
      task: makeTaskRecord(taskId, "done"),
      mutation: { command: "archive", reason: "historical archive", fields: ["status"] },
      documentClaims: [],
    },
  } as unknown as PersistedCanonicalEventV1;
}

function makeDocEvent(input: {
  readonly repoId: string;
  readonly revision: number;
  readonly opId?: string;
  readonly changes: readonly {
    readonly path: string;
    readonly sha256?: string;
    readonly size?: number;
    readonly baseBlobSha256?: string | null;
    readonly retire?: boolean;
    readonly mediaType?: string;
    readonly policyId?: string;
  }[];
}): PersistedCanonicalEventV1 {
  const opId = input.opId ?? `op_doc_${input.revision}`;
  const isRetirement = input.changes.length > 0 && input.changes.every((c) => c.retire === true);
  return {
    schema: "doc-event/v1",
    eventId: `ev_${opId}`,
    workspaceRevision: input.revision,
    opId,
    type: "documents_written",
    actor,
    source: "local",
    occurredAt: "2026-11-28T00:00:01.000Z",
    payload: {
      executionId: isRetirement ? null : "exe_1",
      ...(isRetirement ? { retirementReason: "historical archive" } : {}),
      baseLedgerSha: {
        repoId: input.repoId,
        revision: Math.max(0, input.revision - 1),
        headDigest: `sha256:${"0".repeat(64)}`,
      },
      changes: input.changes.map((c) => {
        const policyId = c.policyId ?? DOC_POLICY_ID;
        if (c.retire) {
          return {
            path: c.path,
            baseBlobSha256: c.baseBlobSha256 ?? null,
            policyId,
            candidate: null,
            regionProofs: [],
          };
        }
        return {
          path: c.path,
          baseBlobSha256: c.baseBlobSha256 ?? null,
          policyId,
          candidate: {
            sha256: c.sha256!,
            size: c.size!,
            mediaType: c.mediaType ?? (policyId === RAW_ARTIFACT_POLICY_ID ? RAW_ARTIFACT_MEDIA_TYPE : "text/markdown"),
          },
          regionProofs:
            policyId === DOC_POLICY_ID
              ? [
                  {
                    regionId: "heading/shared",
                    policyId: DOC_POLICY_ID,
                    codecId: DOC_CODEC_ID,
                    baseSha256: sha256(""),
                    candidateSha256: c.sha256!,
                    insertBytes: c.size!,
                  },
                ]
              : [],
        };
      }),
    },
  } as unknown as PersistedCanonicalEventV1;
}

test("HotSetTracker exportSnapshot + createHotSetTrackerFromSnapshot + delta events matches full replay across all shapes and options", () => {
  const smallRetired = sha256("snap-small-retired");
  const largeRetired = sha256("snap-large-retired");
  const singleTaskCold = sha256("snap-single-task-cold");
  const multiTaskShared = sha256("snap-multi-task-shared");
  const multiTaskTriple = sha256("snap-multi-task-triple");
  const pinnedHotPre = sha256("snap-pinned-hot-pre");
  const pinnedHotPost = sha256("snap-pinned-hot-post");
  const liveThenRetired = sha256("snap-live-then-retired");
  const liveStillHot = sha256("snap-live-still-hot");
  const sessionOutcomeBlob = sha256("snap-session-outcome");
  const activeTaskBlob = sha256("snap-active-task-blob");
  const sharedDocNullCold = sha256("snap-shared-doc-null-cold");

  const prefixEvents: PersistedCanonicalEventV1[] = [
    makeTaskCreatedEvent(1, "task_snap_a"),
    makeTaskCreatedEvent(2, "task_snap_b"),
    makeTaskCreatedEvent(3, "task_snap_c"),
    makeTaskCreatedEvent(4, "task_snap_active"),
    {
      schema: "task-event/v1",
      eventId: "ev_snap_exec_5",
      workspaceRevision: 5,
      opId: "op_snap_exec_5",
      taskId: "task_snap_a",
      type: "execution_started",
      actor,
      source: "local",
      occurredAt: "2026-11-28T00:00:00.500Z",
      payload: { runtimeSessionId: "rt_snap_session_1" },
    } as unknown as PersistedCanonicalEventV1,
    makeDocEvent({
      repoId: "repo-snap",
      revision: 6,
      changes: [
        {
          path: "tasks/task_snap_a-slug/artifacts/small.log",
          sha256: smallRetired,
          size: 512,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        {
          path: "tasks/task_snap_a-slug/artifacts/large.bin",
          sha256: largeRetired,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 4096,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        { path: "tasks/task_snap_a-slug/task_plan.md", sha256: singleTaskCold, size: 1024 },
        // First claim by task_snap_a (second event by task_snap_b below promotes coldTaskId to Set<string>).
        {
          path: "tasks/task_snap_a-slug/artifacts/shared2.bin",
          sha256: multiTaskShared,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 128,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        // First claim by task_snap_a (task_snap_b in rev 7 creates Set<string>, task_snap_c in delta adds 3rd task).
        {
          path: "tasks/task_snap_a-slug/artifacts/shared3.bin",
          sha256: multiTaskTriple,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 256,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        // Pinned hot via shared ledger path before snapshot (pinnedHot=true, coldTaskId=null).
        {
          path: "tasks/task_snap_a-slug/artifacts/pinned-pre.bin",
          sha256: pinnedHotPre,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 512,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        { path: "decisions/dec_snap_1.md", sha256: pinnedHotPre, size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 512 },
        // Shared ledger doc only -> pinnedHot=true, coldTaskId=null.
        { path: "facts/F-SNAP-1.md", sha256: sharedDocNullCold, size: 2048 },
        // Starts cold-eligible before snapshot, will be pinned hot in delta.
        {
          path: "tasks/task_snap_a-slug/artifacts/pinned-post.bin",
          sha256: pinnedHotPost,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 64,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        // Live document head before snapshot, retired in delta.
        {
          path: "tasks/task_snap_a-slug/artifacts/retire-later.bin",
          sha256: liveThenRetired,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 32,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        // Live document head staying live.
        { path: "tasks/task_snap_a-slug/closeout.md", sha256: liveStillHot, size: 1024 },
        // Active task blob.
        {
          path: "tasks/task_snap_active-slug/artifacts/live.bin",
          sha256: activeTaskBlob,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 1024,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
      ],
    }),
    // Second event from task_snap_b promotes multiTaskShared & multiTaskTriple coldTaskId from string to Set<string>.
    makeDocEvent({
      repoId: "repo-snap",
      revision: 7,
      changes: [
        {
          path: "tasks/task_snap_b-slug/artifacts/shared2.bin",
          sha256: multiTaskShared,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 128,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        {
          path: "tasks/task_snap_b-slug/artifacts/shared3.bin",
          sha256: multiTaskTriple,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 256,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
      ],
    }),
    // Retire some docs before snapshot so documentHeads holds explicit `null` entries.
    makeDocEvent({
      repoId: "repo-snap",
      revision: 8,
      changes: [
        { path: "tasks/task_snap_a-slug/artifacts/small.log", baseBlobSha256: smallRetired, retire: true },
        { path: "tasks/task_snap_a-slug/artifacts/large.bin", baseBlobSha256: largeRetired, retire: true },
        { path: "tasks/task_snap_a-slug/task_plan.md", baseBlobSha256: singleTaskCold, retire: true },
        { path: "tasks/task_snap_a-slug/artifacts/shared2.bin", baseBlobSha256: multiTaskShared, retire: true },
        { path: "tasks/task_snap_b-slug/artifacts/shared2.bin", baseBlobSha256: multiTaskShared, retire: true },
        { path: "tasks/task_snap_a-slug/artifacts/shared3.bin", baseBlobSha256: multiTaskTriple, retire: true },
        { path: "tasks/task_snap_b-slug/artifacts/shared3.bin", baseBlobSha256: multiTaskTriple, retire: true },
        { path: "tasks/task_snap_a-slug/artifacts/pinned-pre.bin", baseBlobSha256: pinnedHotPre, retire: true },
        { path: "decisions/dec_snap_1.md", baseBlobSha256: pinnedHotPre, retire: true },
        { path: "tasks/task_snap_active-slug/artifacts/live.bin", baseBlobSha256: activeTaskBlob, retire: true },
      ],
    }),
  ];

  const deltaEvents: PersistedCanonicalEventV1[] = [
    // Add 3rd task to existing Set<string> coldTaskId + pin pinnedHotPost via shared ledger doc + retire liveThenRetired.
    makeDocEvent({
      repoId: "repo-snap",
      revision: 9,
      changes: [
        {
          path: "tasks/task_snap_c-slug/artifacts/shared3.bin",
          sha256: multiTaskTriple,
          size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 256,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        { path: "facts/F-SNAP-PIN.md", sha256: pinnedHotPost, size: COLD_BLOB_SIZE_THRESHOLD_BYTES + 64 },
        { path: "tasks/task_snap_a-slug/artifacts/retire-later.bin", baseBlobSha256: liveThenRetired, retire: true },
        { path: "tasks/task_snap_a-slug/artifacts/pinned-post.bin", baseBlobSha256: pinnedHotPost, retire: true },
      ],
    }),
    makeDocEvent({
      repoId: "repo-snap",
      revision: 10,
      changes: [
        { path: "tasks/task_snap_c-slug/artifacts/shared3.bin", baseBlobSha256: multiTaskTriple, retire: true },
        { path: "facts/F-SNAP-PIN.md", baseBlobSha256: pinnedHotPost, retire: true },
      ],
    }),
    // Runtime outcome referencing only runtimeSessionId (must resolve via sessionTaskIds preserved in snapshot!).
    {
      schema: "agent-runtime-event/v1",
      eventId: "ev_snap_rt_11",
      workspaceRevision: 11,
      opId: "op_snap_rt_11",
      type: "runtime_session_outcome_observed",
      actor,
      source: "local",
      occurredAt: "2026-11-28T00:00:01.900Z",
      payload: {
        runtimeSessionId: "rt_snap_session_1",
        outcome: "succeeded",
        result: { sha256: sessionOutcomeBlob, size: 1024, mediaType: "text/plain" },
      },
    } as unknown as PersistedCanonicalEventV1,
    makeTaskCompletedEvent(12, "task_snap_a"),
    makeTaskCompletedEvent(13, "task_snap_b"),
    makeTaskCompletedEvent(14, "task_snap_c"),
  ];

  const optionVariants = [
    { label: "default (omitted coldThresholdBytes)", options: {} },
    { label: "explicit 64 KiB threshold", options: { coldThresholdBytes: COLD_BLOB_SIZE_THRESHOLD_BYTES } },
    { label: "explicit 0 threshold", options: { coldThresholdBytes: 0 } },
    { label: "requireTextDocumentsHot=true", options: { requireTextDocumentsHot: true } },
    {
      label: "explicit 64 KiB + requireTextDocumentsHot=true",
      options: { coldThresholdBytes: COLD_BLOB_SIZE_THRESHOLD_BYTES, requireTextDocumentsHot: true },
    },
  ] as const;

  for (const variant of optionVariants) {
    const fresh = createHotSetTracker(variant.options);
    for (const event of [...prefixEvents, ...deltaEvents]) fresh.observeEvent(event);

    const prefixTracker = createHotSetTracker(variant.options);
    for (const event of prefixEvents) prefixTracker.observeEvent(event);

    const serialized = JSON.stringify(prefixTracker.exportSnapshot());
    const parsed = JSON.parse(serialized) as unknown;
    const hydrated = createHotSetTrackerFromSnapshot(parsed, variant.options);
    assert.ok(hydrated, `${variant.label}: valid snapshot must hydrate`);

    // Verify coldTaskId shapes in exported JSON cover null, string, and string[] (Set<string>).
    const snap = prefixTracker.exportSnapshot();
    const snapObjBySha = new Map(snap.objects.map((entry) => [entry[0], entry]));
    assert.equal(snapObjBySha.get(pinnedHotPre)?.[2], true);
    assert.equal(snapObjBySha.get(pinnedHotPre)?.[3], null);
    assert.equal(snapObjBySha.get(largeRetired)?.[3], "task_snap_a");
    assert.deepEqual(snapObjBySha.get(multiTaskShared)?.[3], ["task_snap_a", "task_snap_b"]);
    assert.equal(
      snap.documentHeads.some(
        ([docPath, digest]) => docPath === "tasks/task_snap_a-slug/artifacts/small.log" && digest === null,
      ),
      true,
      "retired document head null entry must be captured in snapshot",
    );

    for (const event of deltaEvents) hydrated.observeEvent(event);

    assert.deepEqual(hydrated.claimedSha256s(), fresh.claimedSha256s(), `${variant.label}: claimedSha256s parity`);
    assert.deepEqual(hydrated.finalize(), fresh.finalize(), `${variant.label}: finalize parity`);
  }

  // Verify threshold sensitivity: default (omitted) classifies smallRetired as cold, while 64 KiB keeps it hot.
  const defaultTracker = createHotSetTracker();
  const thresholdTracker = createHotSetTracker({ coldThresholdBytes: COLD_BLOB_SIZE_THRESHOLD_BYTES });
  for (const event of [...prefixEvents, ...deltaEvents]) {
    defaultTracker.observeEvent(event);
    thresholdTracker.observeEvent(event);
  }
  const defaultTiers = new Map(defaultTracker.finalize().entries.map((e) => [e.sha256, e.tier]));
  const thresholdTiers = new Map(thresholdTracker.finalize().entries.map((e) => [e.sha256, e.tier]));
  assert.equal(defaultTiers.get(smallRetired), "cold");
  assert.equal(thresholdTiers.get(smallRetired), "hot");
  assert.equal(defaultTiers.get(sessionOutcomeBlob), "cold", "sessionTaskIds from snapshot must resolve task_snap_a");
  assert.equal(defaultTiers.get(multiTaskTriple), "cold", "Set<string> hydrated from snapshot must accept 3rd task");
  assert.equal(defaultTiers.get(pinnedHotPost), "hot");
  assert.equal(defaultTiers.get(liveThenRetired), "cold");
  assert.equal(defaultTiers.get(liveStillHot), "hot");

  // Negative controls on createHotSetTrackerFromSnapshot: fail closed to null on any mismatch/corruption.
  const validSnap = defaultTracker.exportSnapshot();
  assert.equal(createHotSetTrackerFromSnapshot(null), null);
  assert.equal(createHotSetTrackerFromSnapshot([]), null);
  assert.equal(createHotSetTrackerFromSnapshot({ ...validSnap, schema: "hotset-tracker-snapshot/v99" }), null);
  assert.equal(
    createHotSetTrackerFromSnapshot({ ...validSnap, hotsetVersion: FLEET_BASEBACKUP_V4_HOTSET_VERSION + 1 }),
    null,
  );
  assert.equal(
    createHotSetTrackerFromSnapshot(validSnap, { coldThresholdBytes: COLD_BLOB_SIZE_THRESHOLD_BYTES }),
    null,
    "omitted threshold snapshot must be rejected when explicit threshold is requested",
  );
  assert.equal(
    createHotSetTrackerFromSnapshot(validSnap, { coldThresholdBytes: 0 }),
    null,
    "omitted threshold snapshot must be rejected when explicit 0 threshold is requested",
  );
  assert.equal(
    createHotSetTrackerFromSnapshot(thresholdTracker.exportSnapshot(), {}),
    null,
    "explicit threshold snapshot must be rejected when omitted threshold is requested",
  );
  assert.equal(
    createHotSetTrackerFromSnapshot(validSnap, { requireTextDocumentsHot: true }),
    null,
    "requireTextDocumentsHot mismatch must be rejected",
  );
  assert.equal(createHotSetTrackerFromSnapshot({ ...validSnap, coldThresholdBytes: undefined }), null);
  assert.equal(createHotSetTrackerFromSnapshot({ ...validSnap, taskStatuses: "bad" }), null);
  assert.equal(
    createHotSetTrackerFromSnapshot({
      ...validSnap,
      taskStatuses: [
        ["task_1", "done"],
        ["task_1", "active"],
      ],
    }),
    null,
  );
  assert.equal(createHotSetTrackerFromSnapshot({ ...validSnap, sessionTaskIds: [["only_one"]] }), null);
  assert.equal(createHotSetTrackerFromSnapshot({ ...validSnap, documentHeads: [["", null]] }), null);
  assert.equal(createHotSetTrackerFromSnapshot({ ...validSnap, objects: [[smallRetired, -1, false, "task_1"]] }), null);
  assert.equal(createHotSetTrackerFromSnapshot({ ...validSnap, objects: [[smallRetired, 10, false, []]] }), null);
  assert.equal(createHotSetTrackerFromSnapshot({ ...validSnap, objects: [[smallRetired, 10, true, "task_1"]] }), null);
});

test("preparePriorSqliteBaseBackup hydrates hotset-state.json with 0 prior SQLite event reads, fails closed on any mismatch/corruption, and publishSqliteBaseBackupCache manages stale checkpoints", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ha-hotset-checkpoint-"));
  t.after(() => removeTempRepository(root));

  const repoId = "repo-hotset-cache";
  const history = "hotset-cache-hist-1";
  const smallBody = Buffer.from("small retired payload\n", "utf8");
  const largeBody = Buffer.from(
    `large retired payload\n${"z".repeat(COLD_BLOB_SIZE_THRESHOLD_BYTES + 2048)}\n`,
    "utf8",
  );
  const liveBody = Buffer.from("# Live Task Plan\n", "utf8");
  const smallSha = sha256(smallBody);
  const largeSha = sha256(largeBody);
  const liveSha = sha256(liveBody);

  const events: PersistedCanonicalEventV1[] = [
    makeTaskCreatedEvent(1, "task_ckpt_1", "op_ckpt_1"),
    makeDocEvent({
      repoId,
      revision: 2,
      opId: "op_ckpt_2",
      changes: [
        { path: "tasks/task_ckpt_1-slug/task_plan.md", sha256: liveSha, size: liveBody.length },
        {
          path: "tasks/task_ckpt_1-slug/artifacts/small.log",
          sha256: smallSha,
          size: smallBody.length,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
        {
          path: "tasks/task_ckpt_1-slug/artifacts/large.bin",
          sha256: largeSha,
          size: largeBody.length,
          policyId: RAW_ARTIFACT_POLICY_ID,
        },
      ],
    }),
    makeDocEvent({
      repoId,
      revision: 3,
      opId: "op_ckpt_3",
      changes: [
        { path: "tasks/task_ckpt_1-slug/artifacts/small.log", baseBlobSha256: smallSha, retire: true },
        { path: "tasks/task_ckpt_1-slug/artifacts/large.bin", baseBlobSha256: largeSha, retire: true },
      ],
    }),
    makeTaskCompletedEvent(4, "task_ckpt_1", "op_ckpt_4"),
  ];

  const eventRows = events.map((event) => {
    const eventJson = serializePersistedCanonicalEvent(event);
    return {
      revision: String(event.workspaceRevision),
      op_id: event.opId,
      event_json: eventJson,
      occurred_at: "2026-11-28T00:00:00.000Z",
      recorded_at: "2026-11-28T00:00:00.000Z",
      event_digest: `sha256:${sha256(eventJson)}`,
    };
  });
  const outcomeRows = events.map((event) => ({
    op_id: event.opId,
    replication_sequence: String(event.workspaceRevision),
    status: "accepted_durable" as const,
    first_revision: String(event.workspaceRevision),
    last_revision: String(event.workspaceRevision),
    intent_digest: `sha256:${sha256(event.opId)}`,
    intent_summary: `summary ${event.workspaceRevision}`,
    rejection_code: null,
    recorded_at: "2026-11-28T00:00:00.000Z",
    member_op_ids: [event.opId],
  }));

  const mockClient = {
    on: () => undefined,
    off: () => undefined,
    removeListener: () => undefined,
    query: async (sql: string, params: unknown[] = []) => {
      if (
        sql.startsWith("BEGIN") ||
        sql.startsWith("COMMIT") ||
        sql.startsWith("ROLLBACK") ||
        sql.includes("set_config")
      ) {
        return { rows: [] };
      }
      if (sql.includes("FROM ha_repo_heads") && sql.includes("ha_repo_sync_watermarks")) {
        return {
          rows: [
            {
              revision: String(events.length),
              replication_history: history,
              readers: [],
              policy_epoch: "0",
              max_seq: String(events.length),
              wm_history: history,
              wm_rev: String(events.length),
              wm_seq: String(events.length),
              can_write: false,
            },
          ],
        };
      }
      if (sql.includes("SELECT writer_holder_id,writer_epoch FROM ha_repo_heads")) {
        return { rows: [{ writer_holder_id: "pg-primary", writer_epoch: "3" }] };
      }
      if (sql.includes("FROM ha_events")) {
        const after = Number(params[3]);
        const through = Number(params[4]);
        const limit = Number(params[5]);
        return {
          rows: eventRows.filter((r) => Number(r.revision) > after && Number(r.revision) <= through).slice(0, limit),
        };
      }
      if (sql.includes("FROM ha_command_outcomes")) {
        const afterSeq = Number(params[3]);
        const throughSeq = Number(params[4]);
        const limit = Number(params[5]);
        return {
          rows: outcomeRows
            .filter((r) => Number(r.replication_sequence) > afterSeq && Number(r.replication_sequence) <= throughSeq)
            .slice(0, limit),
        };
      }
      if (sql.includes("FROM ha_content_blobs")) {
        const wanted = new Set(params[2] as string[]);
        const all = [
          { sha256: liveSha, size: liveBody.length, body: liveBody, storage_backend: "pg" },
          { sha256: smallSha, size: smallBody.length, body: smallBody, storage_backend: "pg" },
          { sha256: largeSha, size: largeBody.length, body: largeBody, storage_backend: "pg" },
        ];
        return { rows: all.filter((r) => wanted.has(r.sha256)) };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  const mockPool = { connect: async () => mockClient } as unknown as import("pg").Pool;

  // Build initial cached backup -> publishes ledger.sqlite, task.sqlite, hotset-state.json, current.json.
  const cacheDir = path.join(root, "rolling-cache");
  const buildDir = path.join(root, "build-1");
  await prepareSqlBaseBackup(
    {
      repoId,
      directory: buildDir,
      mode: "split",
      format: "v4",
      storage: {
        backend: "postgres",
        connectionString: "postgres://unused",
        authorityConnectionString: "postgres://unused",
        scope: { tenantId: "tenant-ckpt", projectId: "project-ckpt", policyEpoch: 0 },
      },
      sqliteBaseBackupCacheDirectory: cacheDir,
    },
    () => undefined,
    mockPool,
  );

  const payloadHotSetPath = path.join(buildDir, "payload", HOTSET_STATE_FILENAME);
  const cacheHotSetPath = path.join(cacheDir, HOTSET_STATE_FILENAME);
  assert.equal(existsSync(payloadHotSetPath), true, "payloadRoot must emit hotset-state.json outside archive root");
  assert.equal(
    existsSync(cacheHotSetPath),
    true,
    "publishSqliteBaseBackupCache must link hotset-state.json into cacheDir",
  );
  assert.equal(existsSync(path.join(cacheDir, "current.json")), true);
  assert.equal(
    statSync(payloadHotSetPath).ino,
    statSync(cacheHotSetPath).ino,
    "cache hotset-state.json must be hardlinked from payloadRoot",
  );
  assert.equal(
    existsSync(path.join(buildDir, "payload", BASE_BACKUP_ARCHIVE_ROOT, HOTSET_STATE_FILENAME)),
    false,
    "hotset-state.json must never be placed under BASE_BACKUP_ARCHIVE_ROOT",
  );

  const expectedDefaultTracker = createHotSetTracker();
  const expectedThresholdTracker = createHotSetTracker({ coldThresholdBytes: COLD_BLOB_SIZE_THRESHOLD_BYTES });
  for (const event of events) {
    expectedDefaultTracker.observeEvent(event);
    expectedThresholdTracker.observeEvent(event);
  }

  const runPrepareCountingEventReads = async (priorDir: string, payloadRoot: string, hotSetThresholdBytes?: number) => {
    let eventReadCount = 0;
    const origPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function prepare(this: DatabaseSync, sql: string) {
      const stmt = origPrepare.call(this, sql);
      if (/FROM\s+event\b/iu.test(sql) && sql.includes("event_json")) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...args: Parameters<typeof origAll>) => {
          const rows = origAll(...args) as unknown[];
          eventReadCount += rows.length;
          return rows;
        }) as typeof stmt.all;
        const origIterate = stmt.iterate.bind(stmt);
        stmt.iterate = ((...args: Parameters<typeof origIterate>) => {
          const iter = origIterate(...args);
          return {
            [Symbol.iterator]() {
              return this;
            },
            next() {
              const step = iter.next();
              if (!step.done) eventReadCount += 1;
              return step;
            },
            return(value?: unknown) {
              return iter.return ? iter.return(value) : { done: true, value };
            },
          } as ReturnType<typeof origIterate>;
        }) as typeof stmt.iterate;
      }
      return stmt;
    };
    try {
      const prepared = await preparePriorSqliteBaseBackup({
        repoId,
        payloadRoot,
        priorSqliteBaseBackupDirectory: priorDir,
        hotSetThresholdBytes,
      });
      return { prepared, eventReadCount };
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }
  };

  // 1. Cache hit: valid matching hotset-state.json skips scanStagedPriorEvents completely (0 SQLite event reads).
  const hitResult = await runPrepareCountingEventReads(cacheDir, path.join(root, "stage-hit"));
  assert.ok(hitResult.prepared, "cache-hit preparePriorSqliteBaseBackup must succeed");
  assert.equal(hitResult.eventReadCount, 0, "cache hit must perform 0 prior SQLite event reads");
  assert.deepEqual(hitResult.prepared.tracker.finalize(), expectedDefaultTracker.finalize());
  assert.deepEqual(hitResult.prepared.tracker.claimedSha256s(), expectedDefaultTracker.claimedSha256s());

  // 2. Negative controls: every invalid/mismatched checkpoint falls back cleanly to scanStagedPriorEvents.
  const baseCheckpoint = JSON.parse(readFileSync(cacheHotSetPath, "utf8")) as Record<string, unknown>;
  const negativeCases: Array<{
    readonly name: string;
    readonly mutate: (dir: string) => void;
    readonly hotSetThresholdBytes?: number;
    readonly expectedFinalize: ReturnType<typeof expectedDefaultTracker.finalize>;
  }> = [
    {
      name: "missing hotset-state.json",
      mutate: (dir) => rmSync(path.join(dir, HOTSET_STATE_FILENAME), { force: true }),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
    {
      name: "corrupt JSON syntax",
      mutate: (dir) => writeFileSync(path.join(dir, HOTSET_STATE_FILENAME), "{corrupt-json"),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
    {
      name: "wrong revision",
      mutate: (dir) =>
        writeFileSync(path.join(dir, HOTSET_STATE_FILENAME), JSON.stringify({ ...baseCheckpoint, revision: 999 })),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
    {
      name: "wrong sequence",
      mutate: (dir) =>
        writeFileSync(path.join(dir, HOTSET_STATE_FILENAME), JSON.stringify({ ...baseCheckpoint, sequence: 999 })),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
    {
      name: "wrong history",
      mutate: (dir) =>
        writeFileSync(
          path.join(dir, HOTSET_STATE_FILENAME),
          JSON.stringify({ ...baseCheckpoint, history: "other-history" }),
        ),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
    {
      name: "wrong hotsetVersion",
      mutate: (dir) =>
        writeFileSync(
          path.join(dir, HOTSET_STATE_FILENAME),
          JSON.stringify({ ...baseCheckpoint, hotsetVersion: FLEET_BASEBACKUP_V4_HOTSET_VERSION + 1 }),
        ),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
    {
      name: "mismatched coldThresholdBytes (omitted checkpoint vs explicit 64 KiB caller)",
      mutate: () => undefined,
      hotSetThresholdBytes: COLD_BLOB_SIZE_THRESHOLD_BYTES,
      expectedFinalize: expectedThresholdTracker.finalize(),
    },
    {
      name: "mismatched coldThresholdBytes (explicit 64 KiB checkpoint vs omitted caller)",
      mutate: (dir) =>
        writeFileSync(
          path.join(dir, HOTSET_STATE_FILENAME),
          JSON.stringify({ ...baseCheckpoint, coldThresholdBytes: COLD_BLOB_SIZE_THRESHOLD_BYTES }),
        ),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
    {
      name: "mismatched requireTextDocumentsHot=true",
      mutate: (dir) =>
        writeFileSync(
          path.join(dir, HOTSET_STATE_FILENAME),
          JSON.stringify({ ...baseCheckpoint, requireTextDocumentsHot: true }),
        ),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
    {
      name: "malformed objects array",
      mutate: (dir) =>
        writeFileSync(
          path.join(dir, HOTSET_STATE_FILENAME),
          JSON.stringify({ ...baseCheckpoint, objects: [["only-two", 123]] }),
        ),
      expectedFinalize: expectedDefaultTracker.finalize(),
    },
  ];

  for (const [index, negative] of negativeCases.entries()) {
    const priorCopy = path.join(root, `neg-prior-${index}`);
    cpSync(cacheDir, priorCopy, { recursive: true });
    negative.mutate(priorCopy);
    const result = await runPrepareCountingEventReads(
      priorCopy,
      path.join(root, `neg-stage-${index}`),
      negative.hotSetThresholdBytes,
    );
    assert.ok(result.prepared, `${negative.name}: must fail closed to scanStagedPriorEvents instead of returning null`);
    assert.equal(
      result.eventReadCount,
      events.length,
      `${negative.name}: must scan all ${events.length} prior SQLite events on fallback`,
    );
    assert.deepEqual(
      result.prepared.tracker.finalize(),
      negative.expectedFinalize,
      `${negative.name}: fallback finalize output must match full replay`,
    );
  }

  // 3. publishSqliteBaseBackupCache removes stale hotset-state.json when absent from payloadRoot.
  const payloadWithoutHotSet = path.join(root, "payload-no-hotset");
  cpSync(path.join(buildDir, "payload"), payloadWithoutHotSet, { recursive: true });
  rmSync(path.join(payloadWithoutHotSet, HOTSET_STATE_FILENAME));
  assert.equal(existsSync(cacheHotSetPath), true, "precondition: stale hotset-state.json exists in cacheDir");
  publishSqliteBaseBackupCache(cacheDir, payloadWithoutHotSet, {
    history,
    sequence: events.length,
    revision: events.length,
  });
  assert.equal(
    existsSync(cacheHotSetPath),
    false,
    "publishSqliteBaseBackupCache must remove stale hotset-state.json when payloadRoot did not emit one",
  );
  assert.equal(existsSync(path.join(cacheDir, "current.json")), true);
});
